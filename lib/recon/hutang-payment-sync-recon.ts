/**
 * Rekonsiliasi sinkron pembayaran hutang → piutang vendor (Sales).
 * Push yang tertahan > 30 menit (termasuk yang sudah berhenti otomatis setelah batas percobaan) tampil di worklist —
 * tanpa ini piutang vendor diam-diam tetap terbuka dan vendor memblokir SO/DO customer (insiden 17 Nov 2026).
 */

import type { Db } from 'mongodb';
import { INTEGRATION_OUTBOX_COLLECTION, INTEGRATION_OUTBOX_TYPES } from '@/lib/api/integration-outbox';
import { MAX_HUTANG_PAYMENT_PUSH_ATTEMPTS } from '@/lib/api/hutang-payment-push';
import type { JsonObject } from '@/types/json';
import type { ReconDetectResult, ReconFinding } from '@/lib/recon/types';

export const HUTANG_PAYMENT_PUSH_STUCK_MS = 30 * 60 * 1000;

export async function detectHutangPaymentSyncRecon(
  db: Db,
  tenantId: string,
  opts: { now?: Date } = {},
): Promise<ReconDetectResult> {
  const now = opts.now || new Date();
  const rows = await db.collection(INTEGRATION_OUTBOX_COLLECTION)
    .find({
      tenantId,
      type: INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_HUTANG_PAYMENT,
      status: { $in: ['PENDING', 'FAILED', 'PROCESSING'] },
      updatedAt: { $lt: new Date(now.getTime() - HUTANG_PAYMENT_PUSH_STUCK_MS) },
    })
    .project({ payload: 1, attempts: 1, lastError: 1 })
    .limit(200)
    .toArray();
  const findings: ReconFinding[] = rows.map((row) => {
    const p = (row.payload || {}) as JsonObject;
    const attempts = Number(row.attempts || 0);
    return {
      kind: 'HUTANG_PAYMENT_PUSH_STUCK',
      refType: 'HUTANG',
      refId: String(p.hutangId || ''),
      refNo: String(p.noHutang || ''),
      detail: `Pembayaran ${String(p.noHutang || '')} (${String(p.noInvoice || '-')}) belum tersinkron ke piutang vendor `
        + `${String(p.vendorTenantId || '-')} (percobaan ${attempts}${attempts >= MAX_HUTANG_PAYMENT_PUSH_ATTEMPTS ? ', berhenti otomatis' : ''})`
        + `${row.lastError ? `: ${String(row.lastError).slice(0, 300)}` : ''}`,
    };
  });
  return { findings, meta: { hutangPaymentPushStuck: rows.length } };
}
