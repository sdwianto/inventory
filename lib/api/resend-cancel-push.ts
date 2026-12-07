/**
 * Short-close PO customer yang menutup sisa KIRIM ULANG barang tolakan GRN (baris dengan qtyRejected) →
 * Sales menutup hak kirim ulang (qtyResendPending) di SO vendor, supaya vendor tidak lagi melihat "perlu
 * kirim ulang" dan SO bisa selesai. Barang tolakan di vendor tetap menunggu keputusan vendor.
 *
 * Intent dicatat di integration_outbox DALAM TX short-close (aggregateId = `poId:eventId`); push langsung
 * setelah commit; job RESEND_CANCEL_PUSH + sapuan berkala mengulang yang tertahan (Sales offline).
 * Sales idempoten (hak yang sudah tertutup dilewati), jadi pengiriman ulang aman.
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
import { logger } from '@/lib/api/logger';
import type { ResendCancelLine } from '@/lib/api/customer-po-resend-cancel-sales';

const TYPE = INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_RESEND_CANCEL;
const STALE_PROCESSING_MS = 2 * 60 * 1000;
/** Sapuan otomatis berhenti setelah batas ini — kegagalan permanen tidak diulang selamanya. */
export const MAX_RESEND_CANCEL_PUSH_ATTEMPTS = 8;

export type ResendCancelPushPayload = {
  poId: string;
  noPO?: string | null;
  eventId: string;
  reason: string;
  lines: ResendCancelLine[];
};

/** Catat intent dalam TX short-close. Tanpa baris tolakan → tidak ada yang dicatat. */
export async function insertResendCancelOutbox(
  db: Db,
  tenantId: string,
  payload: ResendCancelPushPayload,
  session?: ClientSession,
): Promise<boolean> {
  const lines = payload.lines.filter((l) => l.vendorTenantId && l.qty > 0);
  if (!lines.length) return false;
  const now = new Date();
  const doc: IntegrationOutboxDoc = {
    id: randomUUID(),
    type: TYPE,
    aggregateId: `${payload.poId}:${payload.eventId}`,
    tenantId,
    payload: { ...payload, lines } as unknown as Record<string, unknown>,
    status: 'PENDING',
    attempts: 0,
    lastError: null,
    correlationId: payload.noPO ? `cpo-resend-cancel:${payload.noPO}` : null,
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

/** Kirim semua intent batal kirim ulang yang belum terkirim untuk satu PO. */
export async function drainResendCancelForPo(
  db: Db,
  tenantId: string,
  poId: string,
): Promise<{ pushed: number; failed: Array<{ id: string; error: string }> }> {
  const rows = await db.collection(INTEGRATION_OUTBOX_COLLECTION).find({
    type: TYPE,
    tenantId,
    'payload.poId': poId,
    status: { $in: ['PENDING', 'FAILED', 'PROCESSING'] },
  }).sort({ createdAt: 1 }).project({ id: 1 }).limit(50).toArray();
  let pushed = 0;
  const failed: Array<{ id: string; error: string }> = [];
  for (const r of rows) {
    const row = await claim(db, String(r.id));
    if (!row) continue;
    try {
      const p = row.payload as unknown as ResendCancelPushPayload;
      const po = await db.collection('customer_purchase_orders').findOne({ id: p.poId, tenantId: row.tenantId });
      if (!po) throw new Error('PO tidak ditemukan');
      const { notifySalesResendCancelled } = await import('@/lib/api/customer-po-resend-cancel-sales');
      const out = await notifySalesResendCancelled(db, po as Record<string, unknown>, p.lines, p.reason, p.eventId);
      if (out.errors.length) {
        throw new Error(out.errors.map((e) => `${String(e.vendorTenantId || '')}: ${String(e.error || 'gagal')}`).join('; '));
      }
      await markOutboxDone(db, row.id);
      pushed += 1;
      logger.info('resend_cancel_push_done', { tenantId, poId, eventId: p.eventId, vendors: out.done.length });
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 2000);
      await markOutboxFailed(db, row.id, error);
      failed.push({ id: row.id, error });
      logger.warn('resend_cancel_push_failed', { tenantId, poId, attempts: row.attempts, error });
    }
  }
  return { pushed, failed };
}

export async function enqueueResendCancelPush(db: Db, tenantId: string, poId: string, dedupeKey: string): Promise<void> {
  try {
    const { enqueueJob, JOB_TYPES, scheduleJobProcessing } = await import('@/lib/api/bg-jobs');
    await enqueueJob(db, { type: JOB_TYPES.RESEND_CANCEL_PUSH, tenantId, payload: { poId, dedupeKey } });
    scheduleJobProcessing(db, { limit: 2 });
  } catch (e) {
    logger.warn('resend_cancel_push_enqueue_failed', { tenantId, poId, error: e instanceof Error ? e.message : String(e) });
  }
}

/** Setelah commit short-close: push langsung; gagal → antre job pemulihan. */
export async function pushResendCancelAfterCommit(db: Db, tenantId: string, poId: string): Promise<{ pushed: number; failed: number }> {
  const out = await drainResendCancelForPo(db, tenantId, poId);
  if (out.failed.length) await enqueueResendCancelPush(db, tenantId, poId, `resend-cancel:${poId}`);
  return { pushed: out.pushed, failed: out.failed.length };
}

export async function runResendCancelPushJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const poId = String(payload.poId || '').trim();
  if (!poId) return { error: 'poId wajib di payload RESEND_CANCEL_PUSH' };
  const out = await drainResendCancelForPo(db, tenantId, poId);
  if (out.failed.length) return { error: out.failed.map((f) => f.error).join('; ').slice(0, 2000), pushed: out.pushed };
  return { ok: true, pushed: out.pushed };
}

/** Sapuan berkala (rekonsiliasi): push yang tertahan dijadwalkan ulang. */
export async function sweepResendCancelPush(
  db: Db,
  opts: { tenantId?: string; olderThanMs?: number; now?: Date } = {},
): Promise<{ stale: number; requeued: number; exhausted: number }> {
  const now = opts.now || new Date();
  const before = new Date(now.getTime() - (opts.olderThanMs ?? 10 * 60 * 1000));
  const rows = await db.collection(INTEGRATION_OUTBOX_COLLECTION).find({
    type: TYPE,
    ...(opts.tenantId ? { tenantId: opts.tenantId } : {}),
    status: { $in: ['PENDING', 'FAILED', 'PROCESSING'] },
    updatedAt: { $lt: before },
  }).project({ tenantId: 1, payload: 1, attempts: 1 }).limit(500).toArray();
  const targets = new Map<string, string>();
  let exhausted = 0;
  for (const r of rows) {
    if (Number(r.attempts || 0) >= MAX_RESEND_CANCEL_PUSH_ATTEMPTS) {
      exhausted += 1;
      continue;
    }
    const poId = String((r.payload as Record<string, unknown>)?.poId || '');
    if (poId) targets.set(poId, String(r.tenantId || 'default'));
  }
  const hour = Math.floor(now.getTime() / 3_600_000);
  for (const [poId, tenantId] of targets) {
    await enqueueResendCancelPush(db, tenantId, poId, `resend-cancel-sweep:${poId}:${hour}`);
  }
  return { stale: rows.length, requeued: targets.size, exhausted };
}
