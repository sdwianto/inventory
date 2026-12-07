/**
 * Short-close PO yang menutup sisa kirim ulang tolakan GRN → hak kirim ulang di SO vendor ditutup lewat Sales
 * (Des 2026). Intent outbox dicatat atomik bersama short-close; hanya porsi yang berasal dari tolakan
 * (bukan sisa yang belum pernah dikirim) yang dikirim; baris dipetakan ke lineId SO vendor; push gagal
 * → job pemulihan, sapuan mengulang; push sukses → outbox DONE.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoClient, type Db } from 'mongodb';

const cancelResendFromCustomerPo = vi.fn(async (_input: { body: Record<string, unknown>; idempotencyKey: string }) => (
  { action: 'applied', noSO: 'SO-V1', lines: [], raw: {} }
));
vi.mock('@/lib/integration/client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/integration/client')>('@/lib/integration/client');
  return { ...actual, createIntegrationClient: () => ({ cancelResendFromCustomerPo }) };
});
vi.mock('@/lib/api/integration-links', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/integration-links')>('@/lib/api/integration-links');
  return { ...actual, getSalesApiKeyForVendor: vi.fn(async () => 'test-key') };
});
vi.mock('@/lib/api/integration-config', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/integration-config')>('@/lib/api/integration-config');
  return { ...actual, getIntegrationConfig: vi.fn(async () => ({ salesAppUrl: 'http://sales.test' })) };
});
const enqueueJobSpy = vi.fn(async () => ({ jobId: 'job', reused: false }));
vi.mock('@/lib/api/bg-jobs', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/bg-jobs')>('@/lib/api/bg-jobs');
  return { ...actual, enqueueJob: enqueueJobSpy, scheduleJobProcessing: vi.fn() };
});

const { shortClosePoRemaining } = await import('@/lib/api/cpo-short-close');
const { handleCustomerPo } = await import('@/lib/api/handlers/customer-po');
const { pushResendCancelAfterCommit, sweepResendCancelPush } = await import('@/lib/api/resend-cancel-push');

type ReplSet = { getUri(): string; stop(): Promise<boolean> };
let MongoMemoryReplSet: { create(opts: unknown): Promise<ReplSet> } | null = null;
try {
  ({ MongoMemoryReplSet } = await import('mongodb-memory-server'));
} catch {
  MongoMemoryReplSet = null;
}

const TID = 'sppg';
const OUTBOX = 'integration_outbox';
const actor = { userId: 'u1', userName: 'Master Operator', role: 'MASTER' };

describe.skipIf(!MongoMemoryReplSet)('Short-close → batal kirim ulang di vendor (Mongo replica set)', { timeout: 90_000 }, () => {
  let rs: ReplSet;
  let client: MongoClient;
  let db: Db;

  /** PO 2 baris: Anggur 6 dikirim, 6 ditolak (sisa = tolakan); Apel 10, 4 diterima, 0 ditolak (sisa 6 belum dikirim). */
  const seedPo = () => db.collection('customer_purchase_orders').insertOne({
    id: 'po1', tenantId: TID, noPO: 'CPO-1', status: 'PARTIAL_RECEIVED', qtySyncVersion: 3,
    vendorSubmissions: [{
      vendorTenantId: 'puspita-buah',
      vendorSo: { items: [{ lineId: 'v-anggur', customerPoLineId: 'c-anggur' }, { lineId: 'v-apel', customerPoLineId: 'c-apel' }] },
    }],
    items: [
      { lineId: 'c-anggur', vendorTenantId: 'puspita-buah', vendorKode: 'B710597', nama: 'Anggur', qty: 6, qtyShipped: 6, qtyReceived: 0, qtyRejected: 6, qtyBackorder: 6 },
      { lineId: 'c-apel', vendorTenantId: 'puspita-buah', vendorKode: 'B1', nama: 'Apel', qty: 10, qtyShipped: 4, qtyReceived: 4, qtyRejected: 0, qtyBackorder: 0 },
    ],
  });

  beforeAll(async () => {
    rs = await MongoMemoryReplSet!.create({ replSet: { count: 1, storageEngine: 'wiredTiger' }, binary: { version: '7.0.14' } });
    client = await MongoClient.connect(rs.getUri());
    db = client.db('resend_cancel_push_it');
    await db.collection(OUTBOX).createIndex({ type: 1, aggregateId: 1 }, { unique: true });
  });

  afterAll(async () => {
    await client?.close();
    await rs?.stop();
  });

  beforeEach(async () => {
    for (const c of ['customer_purchase_orders', OUTBOX, 'audit_log', 'audit_logs', 'bg_jobs']) await db.collection(c).deleteMany({});
    cancelResendFromCustomerPo.mockReset();
    cancelResendFromCustomerPo.mockImplementation(async () => ({ action: 'applied', noSO: 'SO-V1', lines: [], raw: {} }));
    enqueueJobSpy.mockClear();
    await seedPo();
  });

  const shortClose = () => {
    const session = client.startSession();
    return session.withTransaction(() => shortClosePoRemaining(db, session, {
      tenantId: TID, poId: 'po1', reason: 'tidak jadi memesan', actor,
    })).finally(() => session.endSession());
  };

  it('hanya porsi tolakan yang dicatat; outbox atomik bersama short-close; push memetakan ke lineId SO vendor', async () => {
    let result: Awaited<ReturnType<typeof shortClosePoRemaining>> | undefined;
    const session = client.startSession();
    await session.withTransaction(async () => {
      result = await shortClosePoRemaining(db, session, { tenantId: TID, poId: 'po1', reason: 'tidak jadi memesan', actor });
    });
    await session.endSession();
    expect(result).toMatchObject({ ok: true });
    expect(result && 'resendCancel' in result && result.resendCancel).toEqual([
      { lineId: 'c-anggur', vendorTenantId: 'puspita-buah', vendorKode: 'B710597', qty: 6 },
    ]);
    const rows = await db.collection(OUTBOX).find({ type: 'ENSURE_PUSH_RESEND_CANCEL' }).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'PENDING', tenantId: TID, payload: { poId: 'po1', reason: 'tidak jadi memesan' } });

    const out = await pushResendCancelAfterCommit(db, TID, 'po1');
    expect(out).toEqual({ pushed: 1, failed: 0 });
    expect(cancelResendFromCustomerPo).toHaveBeenCalledTimes(1);
    const call = cancelResendFromCustomerPo.mock.calls[0][0];
    expect(call.body).toMatchObject({
      customerTenantId: TID, vendorTenantId: 'puspita-buah', customerPoId: 'po1', noPO: 'CPO-1',
      lines: [{ customerPoLineId: 'c-anggur', vendorLineId: 'v-anggur', kode: 'B710597', qty: 6 }],
    });
    expect(call.idempotencyKey).toMatch(/^cpo-resend-cancel:po1:.+:puspita-buah$/);
    expect((await db.collection(OUTBOX).findOne({ type: 'ENSURE_PUSH_RESEND_CANCEL' }))?.status).toBe('DONE');
  });

  it('Sales gagal → outbox FAILED + job pemulihan; sapuan mengulang; berhasil → DONE', async () => {
    await shortClose();
    cancelResendFromCustomerPo.mockRejectedValueOnce(new Error('sales offline'));
    const out = await pushResendCancelAfterCommit(db, TID, 'po1');
    expect(out).toEqual({ pushed: 0, failed: 1 });
    const failed = await db.collection(OUTBOX).findOne({ type: 'ENSURE_PUSH_RESEND_CANCEL' });
    expect(failed).toMatchObject({ status: 'FAILED', attempts: 1 });
    expect(enqueueJobSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'RESEND_CANCEL_PUSH', payload: expect.objectContaining({ poId: 'po1' }) }));

    enqueueJobSpy.mockClear();
    await db.collection(OUTBOX).updateOne({ id: failed!.id }, { $set: { updatedAt: new Date(Date.now() - 60 * 60 * 1000) } });
    const sweep = await sweepResendCancelPush(db, {});
    expect(sweep).toMatchObject({ requeued: 1, exhausted: 0 });
    expect(enqueueJobSpy).toHaveBeenCalledTimes(1);

    const retry = await pushResendCancelAfterCommit(db, TID, 'po1');
    expect(retry).toEqual({ pushed: 1, failed: 0 });
    expect((await db.collection(OUTBOX).findOne({ id: failed!.id }))?.status).toBe('DONE');
  });

  it('PO yang semua barangnya ditolak (belum ada penerimaan): short-close diizinkan & vendor diberi tahu', async () => {
    await db.collection('customer_purchase_orders').updateOne(
      { id: 'po1' },
      { $set: { 'items.1.qtyShipped': 0, 'items.1.qtyReceived': 0 } },
    );
    const r = await (async () => {
      const session = client.startSession();
      try {
        return await session.withTransaction(() => shortClosePoRemaining(db, session, {
          tenantId: TID, poId: 'po1', reason: 'tidak jadi memesan', actor,
        }));
      } finally {
        await session.endSession();
      }
    })();
    expect(r).toMatchObject({ ok: true });
    expect(await db.collection(OUTBOX).countDocuments({ type: 'ENSURE_PUSH_RESEND_CANCEL' })).toBe(1);
  });

  it('batal PO ditolak bila vendor sudah mengirim — arahkan ke tutup sisa PO', async () => {
    // Belum ada penerimaan sama sekali, tapi Anggur sudah dikirim vendor (lalu ditolak).
    await db.collection('customer_purchase_orders').updateOne({ id: 'po1' }, { $set: { 'items.1.qtyShipped': 0, 'items.1.qtyReceived': 0 } });
    const route = '/customer-purchase-orders/po1/cancel';
    const res = await handleCustomerPo({
      db, route, method: 'POST', path: route.split('/').filter(Boolean), body: { reason: 'batal' },
      url: new URL(`http://x/api${route}`),
      auth: { userId: 'u1', role: 'ADMIN', tenantId: TID, name: 'Admin', email: 'a@x', isMaster: false, tenantName: TID },
      request: undefined,
    } as never);
    expect(res!.status).toBe(400);
    expect((await res!.json()).error).toMatch(/Tutup sisa PO/);
    expect((await db.collection('customer_purchase_orders').findOne({ id: 'po1' }))?.status).toBe('PARTIAL_RECEIVED');
  });

  it('PO tanpa tolakan → tidak ada outbox, Sales tidak dipanggil', async () => {
    await db.collection('customer_purchase_orders').updateOne(
      { id: 'po1' },
      { $set: { 'items.0.qtyRejected': 0, 'items.0.qtyBackorder': 0, 'items.0.qtyReceived': 2 } },
    );
    await shortClose();
    expect(await db.collection(OUTBOX).countDocuments({ type: 'ENSURE_PUSH_RESEND_CANCEL' })).toBe(0);
    expect(await pushResendCancelAfterCommit(db, TID, 'po1')).toEqual({ pushed: 0, failed: 0 });
    expect(cancelResendFromCustomerPo).not.toHaveBeenCalled();
  });
});
