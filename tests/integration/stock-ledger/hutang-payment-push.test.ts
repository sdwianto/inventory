/**
 * Sinkron pembayaran hutang → piutang vendor (Sales), Mongo replica set.
 * Insiden 17 Nov 2026: SPPG menandai hutang "Lunas (luar sistem)" tetapi piutang vendor tetap OUTSTANDING
 * → vendor memblokir SO/DO (overdue). Harus: intent outbox tercatat atomik bersama pelunasan (Lunas luar sistem
 * & Bayar), push mengirim kas terbayar tanpa credit note, penanda paymentSync ditulis, sapuan menyusulkan hutang
 * yang terlewat, hutang non-integrasi diabaikan.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoClient, type Db } from 'mongodb';

vi.mock('@/lib/api/transaction', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/transaction')>('@/lib/api/transaction');
  const testDb = () => (globalThis as { __hpDb?: Db }).__hpDb!;
  return {
    ...actual,
    runInTransactionOrFallback: (fn: Parameters<typeof actual.runInTransactionOrFallback>[0]) => (
      actual.runInTransactionOnDb(testDb(), fn)
    ),
  };
});

const pushCustomerPayment = vi.fn(async (_input: { body: Record<string, unknown> }) => ({ action: 'applied', noReceipt: 'PN-1', raw: {} }));
vi.mock('@/lib/integration/client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/integration/client')>('@/lib/integration/client');
  return { ...actual, createIntegrationClient: () => ({ pushCustomerPayment }) };
});
vi.mock('@/lib/api/integration-links', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/integration-links')>('@/lib/api/integration-links');
  return { ...actual, getSalesApiKeyForVendor: vi.fn(async () => 'test-key') };
});
vi.mock('@/lib/api/integration-config', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/integration-config')>('@/lib/api/integration-config');
  return { ...actual, getIntegrationConfig: vi.fn(async () => ({ salesAppUrl: 'http://sales.test' })) };
});
const enqueueSpy = vi.fn(async () => {});
const enqueueJobSpy = vi.fn(async () => ({ id: 'job' }));
vi.mock('@/lib/api/bg-jobs', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/bg-jobs')>('@/lib/api/bg-jobs');
  return { ...actual, enqueueJob: enqueueJobSpy, scheduleJobProcessing: vi.fn() };
});
vi.mock('@/lib/api/hutang-payment-push', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/hutang-payment-push')>('@/lib/api/hutang-payment-push');
  return { ...actual, enqueueHutangPaymentPush: enqueueSpy };
});

const { handleVendorHutang } = await import('@/lib/api/handlers/vendor-hutang');
const { drainHutangPaymentsForHutang, sweepHutangPaymentSync, hutangCashPaid } = await import('@/lib/api/hutang-payment-push');
const { detectHutangPaymentSyncRecon } = await import('@/lib/recon/hutang-payment-sync-recon');

type ReplSet = { getUri(): string; stop(): Promise<boolean> };
let MongoMemoryReplSet: { create(opts: unknown): Promise<ReplSet> } | null = null;
try {
  ({ MongoMemoryReplSet } = await import('mongodb-memory-server'));
} catch {
  MongoMemoryReplSet = null;
}

const TID = 'sppg';
const admin = { userId: 'u1', role: 'ADMIN', tenantId: TID, name: 'Aulia - Keuangan', email: 'a@x' };
const OUTBOX = 'integration_outbox';

describe.skipIf(!MongoMemoryReplSet)('Sinkron pembayaran hutang → piutang vendor (Mongo replica set)', { timeout: 90_000 }, () => {
  let rs: ReplSet;
  let client: MongoClient;
  let db: Db;

  const call = async (route: string, body: Record<string, unknown> = {}) => {
    const path = route.split('/').filter(Boolean);
    const res = await handleVendorHutang({
      db, route, method: 'POST', path, body, url: new URL(`http://x/api${route}`), auth: admin, request: undefined,
    } as never);
    return { status: res!.status, data: await res!.json() };
  };
  const hutang = (over: Record<string, unknown> = {}) => ({
    id: 'h1', tenantId: TID, noHutang: 'HT1', noInvoice: 'INV1', vendorInvoiceId: 'vinv-1', vendorTenantId: 'toko-palapa',
    referenceType: 'VENDOR_INVOICE', status: 'APPROVED', approvalStatus: 'APPROVED', total: 1_975_000, terbayar: 0, sisa: 1_975_000,
    createdAt: new Date('2026-09-14'), updatedAt: new Date('2026-09-14'), ...over,
  });

  beforeAll(async () => {
    rs = await MongoMemoryReplSet!.create({ replSet: { count: 1, storageEngine: 'wiredTiger' }, binary: { version: '7.0.14' } });
    client = await MongoClient.connect(rs.getUri());
    db = client.db('hutang_payment_push_it');
    (globalThis as { __hpDb?: Db }).__hpDb = db;
    await db.collection(OUTBOX).createIndex({ type: 1, aggregateId: 1 }, { unique: true });
  });

  afterAll(async () => {
    await client?.close();
    await rs?.stop();
  });

  beforeEach(async () => {
    for (const c of ['hutang', 'hutang_pembayaran', OUTBOX, 'jurnal', 'bg_jobs']) await db.collection(c).deleteMany({});
    pushCustomerPayment.mockClear();
    enqueueSpy.mockClear();
    enqueueJobSpy.mockClear();
  });

  it('Lunas (luar sistem) → intent outbox atomik + push state kas terbayar', async () => {
    await db.collection('hutang').insertOne(hutang());
    const r = await call('/hutang/h1/mark-paid-external', { note: 'transfer' });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const ob = await db.collection(OUTBOX).findOne({ type: 'ENSURE_PUSH_HUTANG_PAYMENT' });
    expect(ob).toMatchObject({ aggregateId: 'h1:paid-external', status: 'PENDING', tenantId: TID, payload: expect.objectContaining({ event: 'PAID_EXTERNAL', vendorTenantId: 'toko-palapa' }) });
    expect(enqueueSpy).toHaveBeenCalledWith(db, TID, 'h1', expect.stringContaining('paid-external'));

    const out = await drainHutangPaymentsForHutang(db, TID, 'h1');
    expect(out).toMatchObject({ pushed: 1, failed: [] });
    expect(pushCustomerPayment).toHaveBeenCalledTimes(1);
    expect(pushCustomerPayment.mock.calls[0][0].body).toMatchObject({
      customerTenantId: TID, vendorTenantId: 'toko-palapa', vendorInvoiceId: 'vinv-1', noHutang: 'HT1', terbayar: 1_975_000, sisa: 0, metode: 'TRANSFER',
    });
    expect(await db.collection(OUTBOX).findOne({ id: ob!.id })).toMatchObject({ status: 'DONE' });
    expect(await db.collection('hutang').findOne({ id: 'h1' })).toMatchObject({ paymentSync: expect.objectContaining({ cashPaid: 1_975_000, noReceipt: 'PN-1' }) });
  });

  it('Bayar sebagian → satu intent per pembayaran; push gagal → FAILED lalu sukses saat diulang', async () => {
    await db.collection('hutang').insertOne(hutang());
    expect((await call('/hutang/h1/bayar', { amount: 1_000_000, metode: 'TRANSFER' })).status).toBe(200);
    expect((await call('/hutang/h1/bayar', { amount: 975_000, metode: 'TUNAI' })).status).toBe(200);
    expect(await db.collection(OUTBOX).countDocuments({ type: 'ENSURE_PUSH_HUTANG_PAYMENT', 'payload.event': 'BAYAR' })).toBe(2);

    pushCustomerPayment.mockRejectedValueOnce(new Error('sales down'));
    const first = await drainHutangPaymentsForHutang(db, TID, 'h1');
    expect(first.failed.length).toBe(1);
    const second = await drainHutangPaymentsForHutang(db, TID, 'h1');
    expect(second.failed).toEqual([]);
    expect(await db.collection(OUTBOX).countDocuments({ type: 'ENSURE_PUSH_HUTANG_PAYMENT', status: { $ne: 'DONE' } })).toBe(0);
    const last = pushCustomerPayment.mock.calls.at(-1)![0].body;
    expect(last).toMatchObject({ terbayar: 1_975_000, sisa: 0 });
  });

  it('kas terbayar tidak menghitung credit note', () => {
    expect(hutangCashPaid({ terbayar: 1_975_000, creditNotes: [{ amount: 100_000 }, { amount: 0, vendorCredit: 5_000 }] })).toBe(1_875_000);
  });

  it('hutang non-integrasi (tanpa vendorInvoiceId) tidak membuat intent', async () => {
    await db.collection('hutang').insertOne(hutang({ vendorInvoiceId: null, vendorTenantId: null }));
    expect((await call('/hutang/h1/mark-paid-external', {})).status).toBe(200);
    expect(await db.collection(OUTBOX).countDocuments({})).toBe(0);
  });

  it('sapuan menyusulkan hutang lunas yang belum tersinkron (jalur tanpa outbox), sekali saja', async () => {
    const old = new Date(Date.now() - 3_600_000);
    await db.collection('hutang').insertMany([
      hutang({ id: 'h-miss', noHutang: 'HT-MISS', status: 'PAID_EXTERNAL', approvalStatus: 'PAID_EXTERNAL', terbayar: 1_975_000, sisa: 0, paidExternalAt: old, updatedAt: old }),
      hutang({ id: 'h-ok', noHutang: 'HT-OK', vendorInvoiceId: 'vinv-2', status: 'PAID_EXTERNAL', approvalStatus: 'PAID_EXTERNAL', terbayar: 500_000, sisa: 0, updatedAt: old, paymentSync: { cashPaid: 500_000 } }),
      hutang({ id: 'h-cn', noHutang: 'HT-CN', vendorInvoiceId: 'vinv-3', terbayar: 100_000, sisa: 1_875_000, updatedAt: old, creditNotes: [{ amount: 100_000 }] }),
    ]);
    const res = await sweepHutangPaymentSync(db, { now: new Date() });
    expect(res.resynced).toBe(1);
    expect(await db.collection(OUTBOX).findOne({})).toMatchObject({ aggregateId: 'h-miss:resync:1975000', payload: expect.objectContaining({ event: 'RESYNC' }) });
    // Sapuan memakai enqueue internal modul → job HUTANG_PAYMENT_PUSH masuk antrean.
    expect(enqueueJobSpy).toHaveBeenCalledWith(db, expect.objectContaining({ type: 'HUTANG_PAYMENT_PUSH', tenantId: TID, payload: expect.objectContaining({ hutangId: 'h-miss' }) }));
    // Tertunda → tidak dibuat ganda; setelah terkirim & ditandai → tidak disusulkan lagi.
    expect((await sweepHutangPaymentSync(db, { now: new Date() })).resynced).toBe(0);
    await drainHutangPaymentsForHutang(db, TID, 'h-miss');
    expect((await sweepHutangPaymentSync(db, { now: new Date() })).resynced).toBe(0);
  });

  it('Idempotency-Key berbeda per baris & state (hindari 409 IDEMPOTENCY_CONFLICT saat body berubah)', async () => {
    await db.collection('hutang').insertOne(hutang());
    await call('/hutang/h1/bayar', { amount: 1_000_000, metode: 'TRANSFER' });
    await drainHutangPaymentsForHutang(db, TID, 'h1');
    await call('/hutang/h1/bayar', { amount: 975_000, metode: 'TRANSFER' });
    await drainHutangPaymentsForHutang(db, TID, 'h1');
    const keys = pushCustomerPayment.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[0]).toMatch(/:1000000:975000$/);
    expect(keys[1]).toMatch(/:1975000:0$/);
  });

  it('kenaikan terbayar hanya dari credit note → tidak dikirim, ditandai, tidak dipindai ulang', async () => {
    const old = new Date(Date.now() - 3_600_000);
    await db.collection('hutang').insertOne(hutang({
      id: 'h-cn2', noHutang: 'HT-CN2', terbayar: 100_000, sisa: 1_875_000, updatedAt: old, creditNotes: [{ amount: 100_000 }],
    }));
    expect((await sweepHutangPaymentSync(db, { now: new Date() })).resynced).toBe(0);
    expect(await db.collection('hutang').findOne({ id: 'h-cn2' })).toMatchObject({ paymentSync: { terbayar: 100_000, cashPaid: 0 } });
    expect(await db.collection(OUTBOX).countDocuments({})).toBe(0);
    const scanned = await db.collection('hutang').countDocuments({
      $expr: { $gt: ['$terbayar', { $ifNull: ['$paymentSync.terbayar', { $ifNull: ['$paymentSync.cashPaid', 0] }] }] },
    });
    expect(scanned).toBe(0);
  });

  it('push gagal > 30 menit / berhenti otomatis → temuan rekonsiliasi HUTANG_PAYMENT_PUSH_STUCK', async () => {
    const old = new Date(Date.now() - 3_600_000);
    await db.collection(OUTBOX).insertOne({
      id: 'ob-x', type: 'ENSURE_PUSH_HUTANG_PAYMENT', aggregateId: 'h9:paid-external', tenantId: TID, status: 'FAILED', attempts: 8,
      lastError: 'Invoice INV9 tidak ditemukan', payload: { hutangId: 'h9', noHutang: 'HT9', noInvoice: 'INV9', vendorTenantId: 'abahf' },
      createdAt: old, updatedAt: old,
    });
    const r = await detectHutangPaymentSyncRecon(db, TID, { now: new Date() });
    expect(r.findings).toEqual([expect.objectContaining({
      kind: 'HUTANG_PAYMENT_PUSH_STUCK', refType: 'HUTANG', refNo: 'HT9', detail: expect.stringContaining('berhenti otomatis'),
    })]);
  });
});
