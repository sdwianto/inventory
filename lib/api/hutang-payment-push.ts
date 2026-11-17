/**
 * Sinkron pembayaran hutang ke vendor terintegrasi (Sales): saat customer melunasi hutang vendor-invoice di sini
 * ("Lunas (luar sistem)" / "Bayar"), piutang vendor di Sales ikut berkurang. Tanpa ini piutang vendor tetap
 * OUTSTANDING dan memblokir SO/DO customer lewat blokir overdue (insiden 17 Nov 2026).
 *
 * Intent dicatat di integration_outbox DALAM TX pembayaran; job HUTANG_PAYMENT_PUSH mengirim STATE hutang terkini
 * (kas terbayar kumulatif, bukan delta) — Sales menghitung selisihnya sendiri, jadi pesan ganda/tertukar urutan aman.
 * Sapuan berkala (a) mengulang push yang tertahan, (b) menyusulkan hutang yang kas terbayarnya belum tersinkron
 * (jaring pengaman bila ada jalur pelunasan baru yang lupa menulis outbox).
 */

import type { ClientSession, Db } from 'mongodb';
import { randomUUID } from 'node:crypto';
import { txOpts } from '@/lib/api/transaction';
import {
  INTEGRATION_OUTBOX_COLLECTION,
  INTEGRATION_OUTBOX_TYPES,
  markOutboxDone,
  markOutboxFailed,
  type IntegrationOutboxDoc,
} from '@/lib/api/integration-outbox';
import { getIntegrationConfig } from '@/lib/api/integration-config';
import { getSalesApiKeyForVendor } from '@/lib/api/integration-links';
import { createIntegrationClient } from '@/lib/integration/client';
import { logger } from '@/lib/api/logger';

const TYPE = INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_HUTANG_PAYMENT;
const STALE_PROCESSING_MS = 2 * 60 * 1000;
/** Sweep otomatis berhenti setelah batas ini — kegagalan permanen tidak diulang selamanya (retry manual tetap bisa). */
export const MAX_HUTANG_PAYMENT_PUSH_ATTEMPTS = 8;

export type HutangPaymentEvent = 'PAID_EXTERNAL' | 'BAYAR' | 'RESYNC';

export type HutangPaymentPushPayload = {
  hutangId: string;
  noHutang: string;
  vendorTenantId: string;
  vendorInvoiceId: string;
  noInvoice?: string | null;
  event: HutangPaymentEvent;
};

type HutangLike = {
  id?: unknown;
  noHutang?: unknown;
  noInvoice?: unknown;
  vendorTenantId?: unknown;
  vendorInvoiceId?: unknown;
  status?: unknown;
  approvalStatus?: unknown;
  total?: unknown;
  terbayar?: unknown;
  sisa?: unknown;
  paidExternalAt?: unknown;
  updatedAt?: unknown;
  creditNotes?: unknown;
  paymentSync?: { cashPaid?: unknown; terbayar?: unknown } | null;
};

/** Hutang dari invoice vendor terintegrasi (punya pasangan piutang di Sales). */
export function isIntegratedVendorHutang(h: HutangLike | null | undefined): boolean {
  return Boolean(h && String(h.vendorTenantId || '').trim() && String(h.vendorInvoiceId || '').trim() && String(h.noHutang || h.id || '').trim());
}

/**
 * Kas yang benar-benar dibayar customer = terbayar − pengurangan credit note. Credit note ikut menambah `terbayar`
 * di sini, tetapi di Sales CN mengurangi piutang lewat dokumen CN sendiri — jangan dihitung sebagai penerimaan kas.
 */
export function hutangCashPaid(h: HutangLike): number {
  const cn = (Array.isArray(h.creditNotes) ? h.creditNotes : []) as Array<{ amount?: unknown }>;
  const cnSum = cn.reduce((s, n) => s + Math.max(0, Number(n?.amount) || 0), 0);
  return Math.max(0, Math.round((Number(h.terbayar) || 0) - cnSum));
}

/** Catat intent push dalam TX pembayaran. aggregateId unik per peristiwa — duplikat diabaikan. */
export async function insertHutangPaymentOutbox(
  db: Db,
  tenantId: string,
  hutang: HutangLike,
  event: HutangPaymentEvent,
  eventKey: string,
  session?: ClientSession,
): Promise<boolean> {
  if (!isIntegratedVendorHutang(hutang)) return false;
  const now = new Date();
  const payload: HutangPaymentPushPayload = {
    hutangId: String(hutang.id),
    noHutang: String(hutang.noHutang || hutang.id),
    vendorTenantId: String(hutang.vendorTenantId),
    vendorInvoiceId: String(hutang.vendorInvoiceId),
    noInvoice: hutang.noInvoice ? String(hutang.noInvoice) : null,
    event,
  };
  const doc: IntegrationOutboxDoc = {
    id: randomUUID(),
    type: TYPE,
    aggregateId: `${payload.hutangId}:${eventKey}`,
    tenantId,
    payload: payload as unknown as Record<string, unknown>,
    status: 'PENDING',
    attempts: 0,
    lastError: null,
    correlationId: payload.noInvoice ? `hutang-payment:${payload.noInvoice}` : null,
    createdAt: now,
    updatedAt: now,
    processedAt: null,
  };
  try {
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).insertOne(doc, txOpts(session));
    return true;
  } catch (e) {
    const code = e && typeof e === 'object' && 'code' in e ? Number((e as { code: number }).code) : 0;
    if (code !== 11000) throw e;
    return false;
  }
}

async function claim(db: Db, id: string): Promise<IntegrationOutboxDoc | null> {
  const now = new Date();
  return await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOneAndUpdate(
    {
      id,
      type: TYPE,
      $or: [
        { status: { $in: ['PENDING', 'FAILED'] } },
        { status: 'PROCESSING', updatedAt: { $lt: new Date(now.getTime() - STALE_PROCESSING_MS) } },
      ],
    },
    { $set: { status: 'PROCESSING', updatedAt: now }, $inc: { attempts: 1 } },
    { returnDocument: 'after' },
  ) as IntegrationOutboxDoc | null;
}

/** Tanggal & metode pembayaran terakhir (Lunas luar sistem → paidExternalAt; Bayar → baris hutang_pembayaran terbaru). */
async function lastPayment(db: Db, h: HutangLike): Promise<{ paidAt: Date; metode: string }> {
  const approval = String(h.approvalStatus || h.status || '');
  const last = await db.collection('hutang_pembayaran')
    .find({ hutangId: String(h.id) })
    .sort({ tanggal: -1 })
    .limit(1)
    .project({ tanggal: 1, metode: 1 })
    .toArray();
  const ext = h.paidExternalAt ? new Date(h.paidExternalAt as string) : null;
  const bayar = last[0]?.tanggal ? new Date(last[0].tanggal as string) : null;
  if (approval === 'PAID_EXTERNAL' && ext && (!bayar || ext >= bayar)) return { paidAt: ext, metode: 'TRANSFER' };
  if (bayar) return { paidAt: bayar, metode: String(last[0].metode || 'TRANSFER').toUpperCase() };
  return { paidAt: ext || (h.updatedAt ? new Date(h.updatedAt as string) : new Date()), metode: 'TRANSFER' };
}

async function pushOne(db: Db, row: IntegrationOutboxDoc): Promise<Record<string, unknown>> {
  const p = row.payload as unknown as HutangPaymentPushPayload;
  const hutang = await db.collection('hutang').findOne({ id: p.hutangId, tenantId: row.tenantId }) as HutangLike | null;
  if (!hutang) return { action: 'hutang_not_found' };
  const cashPaid = hutangCashPaid(hutang);
  const { paidAt, metode } = await lastPayment(db, hutang);
  const apiKey = await getSalesApiKeyForVendor(db, row.tenantId, p.vendorTenantId);
  if (!apiKey) throw new Error('API key vendor tidak tersedia');
  const config = await getIntegrationConfig(db, row.tenantId, p.vendorTenantId);
  const res = await createIntegrationClient(db).pushCustomerPayment({
    salesAppUrl: config.salesAppUrl,
    apiKey,
    correlationId: row.correlationId || undefined,
    // Per baris outbox + state: retry baris yang sama di-replay Sales; body berbeda (sisa/status berubah karena
    // CN/DN) memakai key baru — key yang sama dengan body berbeda ditolak 409 IDEMPOTENCY_CONFLICT oleh Sales.
    idempotencyKey: `hutang-payment:${row.id}:${cashPaid}:${Math.max(0, Number(hutang.sisa) || 0)}`,
    body: {
      customerTenantId: row.tenantId,
      vendorTenantId: p.vendorTenantId,
      vendorInvoiceId: p.vendorInvoiceId,
      noInvoice: p.noInvoice || undefined,
      hutangId: p.hutangId,
      noHutang: p.noHutang,
      terbayar: cashPaid,
      sisa: Math.max(0, Number(hutang.sisa) || 0),
      total: Number(hutang.total) || 0,
      status: String(hutang.approvalStatus || hutang.status || ''),
      paidAt: paidAt.toISOString(),
      metode,
    },
  });
  // Penanda sinkron — dibaca sapuan penyusul. Tidak menyentuh updatedAt/status (filter CAS hutang tidak terganggu).
  await db.collection('hutang').updateOne(
    { id: p.hutangId, tenantId: row.tenantId },
    {
      $set: {
        paymentSync: {
          cashPaid, terbayar: Number(hutang.terbayar) || 0, at: new Date(), action: res.action, noReceipt: res.noReceipt || null,
        },
      },
    },
  );
  return { action: res.action, noReceipt: res.noReceipt || null, cashPaid };
}

/** Kirim semua intent pembayaran yang belum terkirim untuk satu hutang. */
export async function drainHutangPaymentsForHutang(
  db: Db,
  tenantId: string,
  hutangId: string,
): Promise<{ pushed: number; failed: Array<{ id: string; error: string }> }> {
  const rows = await db.collection(INTEGRATION_OUTBOX_COLLECTION).find({
    type: TYPE,
    tenantId,
    'payload.hutangId': hutangId,
    status: { $in: ['PENDING', 'FAILED', 'PROCESSING'] },
  }).sort({ createdAt: 1 }).project({ id: 1 }).limit(50).toArray();
  let pushed = 0;
  const failed: Array<{ id: string; error: string }> = [];
  for (const r of rows) {
    const row = await claim(db, String(r.id));
    if (!row) continue;
    try {
      const out = await pushOne(db, row);
      await markOutboxDone(db, row.id);
      pushed += 1;
      logger.info('hutang_payment_push_done', { tenantId, hutangId, ...out });
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 2000);
      await markOutboxFailed(db, row.id, error);
      failed.push({ id: row.id, error });
      logger.warn('hutang_payment_push_failed', { tenantId, hutangId, attempts: row.attempts, error });
    }
  }
  return { pushed, failed };
}

export async function enqueueHutangPaymentPush(
  db: Db,
  tenantId: string,
  hutangId: string,
  dedupeKey: string,
): Promise<void> {
  try {
    const { enqueueJob, JOB_TYPES, scheduleJobProcessing } = await import('@/lib/api/bg-jobs');
    await enqueueJob(db, {
      type: JOB_TYPES.HUTANG_PAYMENT_PUSH,
      tenantId,
      payload: { hutangId, dedupeKey },
    });
    scheduleJobProcessing(db, { limit: 2 });
  } catch (e) {
    logger.warn('hutang_payment_push_enqueue_failed', { tenantId, hutangId, error: e instanceof Error ? e.message : String(e) });
  }
}

export async function runHutangPaymentPushJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const hutangId = String(payload.hutangId || '').trim();
  if (!hutangId) return { error: 'hutangId wajib di payload HUTANG_PAYMENT_PUSH' };
  const out = await drainHutangPaymentsForHutang(db, tenantId, hutangId);
  if (out.failed.length) {
    return { error: out.failed.map((f) => f.error).join('; ').slice(0, 2000), pushed: out.pushed };
  }
  return { ok: true, pushed: out.pushed };
}

/**
 * Sapuan berkala (dipanggil rekonsiliasi):
 *  1. push yang tertahan (job gagal / worker mati) dijadwalkan ulang;
 *  2. hutang vendor-invoice yang kas terbayarnya > yang sudah tersinkron dan tidak punya intent tertunda
 *     dibuatkan intent RESYNC — jaring pengaman jalur pelunasan yang tidak menulis outbox.
 */
export async function sweepHutangPaymentSync(
  db: Db,
  opts: { tenantId?: string; olderThanMs?: number; now?: Date; limit?: number } = {},
): Promise<{ stale: number; requeued: number; exhausted: number; resynced: number }> {
  const now = opts.now || new Date();
  const before = new Date(now.getTime() - (opts.olderThanMs ?? 10 * 60 * 1000));
  const limit = opts.limit ?? 50;
  const tenantFilter = opts.tenantId ? { tenantId: opts.tenantId } : {};

  const rows = await db.collection(INTEGRATION_OUTBOX_COLLECTION).find({
    type: TYPE,
    ...tenantFilter,
    status: { $in: ['PENDING', 'FAILED', 'PROCESSING'] },
    updatedAt: { $lt: before },
  }).project({ tenantId: 1, payload: 1, attempts: 1 }).limit(500).toArray();
  const targets = new Map<string, string>();
  let exhausted = 0;
  for (const r of rows) {
    if (Number(r.attempts || 0) >= MAX_HUTANG_PAYMENT_PUSH_ATTEMPTS) {
      exhausted += 1;
      continue;
    }
    const hutangId = String((r.payload as Record<string, unknown>)?.hutangId || '');
    if (hutangId) targets.set(hutangId, String(r.tenantId || 'default'));
  }

  // Penyusul: kas terbayar belum tersinkron. Filter kasar di Mongo, hitung kas (tanpa CN) di sini.
  let resynced = 0;
  const candidates = await db.collection('hutang').find({
    ...tenantFilter,
    vendorTenantId: { $type: 'string', $ne: '' },
    vendorInvoiceId: { $type: 'string', $ne: '' },
    terbayar: { $gt: 0 },
    updatedAt: { $lt: before },
    // `paymentSync.terbayar` = terbayar mentah terakhir yang sudah diperiksa — hutang yang terbayarnya naik hanya
    // karena credit note ditandai juga, supaya tidak menyumbat jendela kandidat di setiap sapuan.
    $expr: { $gt: ['$terbayar', { $ifNull: ['$paymentSync.terbayar', { $ifNull: ['$paymentSync.cashPaid', 0] }] }] },
  }).project({
    id: 1, tenantId: 1, noHutang: 1, noInvoice: 1, vendorTenantId: 1, vendorInvoiceId: 1, terbayar: 1, creditNotes: 1, paymentSync: 1,
  }).limit(limit * 4).toArray() as HutangLike[];
  for (const h of candidates) {
    if (resynced >= limit) break;
    const cashPaid = hutangCashPaid(h);
    const tenantId = String((h as { tenantId?: unknown }).tenantId || 'default');
    if (cashPaid <= (Number(h.paymentSync?.cashPaid) || 0)) {
      // Kenaikan terbayar hanya dari credit note — tidak ada kas baru; catat agar tidak dipindai ulang.
      await db.collection('hutang').updateOne(
        { id: String(h.id), tenantId },
        { $set: { 'paymentSync.terbayar': Number(h.terbayar) || 0, 'paymentSync.cashPaid': Number(h.paymentSync?.cashPaid) || 0 } },
      );
      continue;
    }
    const pending = await db.collection(INTEGRATION_OUTBOX_COLLECTION).countDocuments(
      { type: TYPE, tenantId, 'payload.hutangId': String(h.id), status: { $in: ['PENDING', 'FAILED', 'PROCESSING'] } },
      { limit: 1 },
    );
    if (pending) continue;
    if (await insertHutangPaymentOutbox(db, tenantId, h, 'RESYNC', `resync:${cashPaid}`)) {
      resynced += 1;
      targets.set(String(h.id), tenantId);
    }
  }

  const hour = Math.floor(now.getTime() / 3_600_000);
  for (const [hutangId, tenantId] of targets) {
    await enqueueHutangPaymentPush(db, tenantId, hutangId, `hutang-payment-sweep:${hutangId}:${hour}`);
  }
  return { stale: rows.length, requeued: targets.size, exhausted, resynced };
}
