/**
 * H1.1 Business integration outbox (≠ execution_outbox / job-bus).
 * Intent sync persisted atomically with business commit; drain = jalur utama reliability.
 */

import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { txOpts } from '@/lib/api/transaction';
import { logger } from '@/lib/api/logger';

export const INTEGRATION_OUTBOX_COLLECTION = 'integration_outbox';

// Sweep otomatis (grn-invoice-sync-recover.ts) memakai dedupeKey berbasis time-bucket
// (berganti tiap GRN_INVOICE_PENDING_STALE_MS) — artinya dedup job-enqueue TIDAK PERNAH
// menangkap sweep antar-siklus. Tanpa batas ini, baris outbox yang FAILED karena konflik
// bisnis PERMANEN (mis. invoice sudah diretur penuh oleh dokumen lain — retry tidak akan
// pernah berhasil) di-reclaim ulang setiap siklus sweep SELAMANYA (ditemukan: 1 baris RTV
// dengan attempts:15 dan tetap bertambah). Begitu attempts lewat batas ini, sweep OTOMATIS
// berhenti mengambilnya — retry manual (tombol "Retry sync CN"/setara) TETAP jalan kapan
// saja karena lewat claim langsung, bukan lewat fungsi list* di bawah ini.
const MAX_AUTO_RECOVERY_ATTEMPTS = 5;

/** Locked type names — ENSURE_GRN_INVOICE / ENSURE_GOODS_RETURN_CN / ENSURE_CREATE_SO / ENSURE_PUSH_CANCEL_SO / ENSURE_PRODUCT_ENRICHMENT. */
export const INTEGRATION_OUTBOX_TYPES = {
  ENSURE_GRN_INVOICE: 'ENSURE_GRN_INVOICE',
  /** RTV POSTED → CreateCreditNote di Sales app. */
  ENSURE_GOODS_RETURN_CN: 'ENSURE_GOODS_RETURN_CN',
  /** Customer PO APPROVED → Sales Order di Sales app. */
  ENSURE_CREATE_SO: 'ENSURE_CREATE_SO',
  /** Customer PO CANCELLED → push cancel SO ke Sales (W1-2 slice 2). */
  ENSURE_PUSH_CANCEL_SO: 'ENSURE_PUSH_CANCEL_SO',
  /** Detail/Foto produk vendor-synced → Sales enrichment (Category A). */
  ENSURE_PRODUCT_ENRICHMENT: 'ENSURE_PRODUCT_ENRICHMENT',
  /** Keputusan purchasing atas baris tambahan vendor → tanda baris SO di Sales. aggregateId = `poId:lineId`. */
  ENSURE_PUSH_VENDOR_LINE_DECISION: 'ENSURE_PUSH_VENDOR_LINE_DECISION',
  /** Hutang vendor-invoice dibayar (Lunas luar sistem / Bayar) → piutang vendor di Sales ikut berkurang. aggregateId = `hutangId:event`. */
  ENSURE_PUSH_HUTANG_PAYMENT: 'ENSURE_PUSH_HUTANG_PAYMENT',
  /** Short-close PO menutup sisa kirim ulang tolakan GRN → tutup hak kirim ulang SO vendor di Sales. aggregateId = `poId:eventId`. */
  ENSURE_PUSH_RESEND_CANCEL: 'ENSURE_PUSH_RESEND_CANCEL',
} as const;

export type IntegrationOutboxType =
  (typeof INTEGRATION_OUTBOX_TYPES)[keyof typeof INTEGRATION_OUTBOX_TYPES];

export type IntegrationOutboxStatus = 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED';

export type IntegrationOutboxDoc = {
  id: string;
  type: IntegrationOutboxType;
  aggregateId: string;
  tenantId: string;
  payload: Record<string, unknown>;
  status: IntegrationOutboxStatus;
  attempts: number;
  lastError: string | null;
  correlationId: string | null;
  createdAt: Date;
  updatedAt: Date;
  processedAt?: Date | null;
};

const STALE_PROCESSING_MS = 2 * 60 * 1000;

export async function insertEnsureGrnInvoiceOutbox(
  db: Db,
  input: {
    tenantId: string;
    grnId: string;
    noGRN?: string | null;
    noDO?: string | null;
    correlationId?: string | null;
  },
  session?: ClientSession,
): Promise<{ inserted: boolean; id: string }> {
  const now = new Date();
  const id = randomUUID();
  const doc: IntegrationOutboxDoc = {
    id,
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_GRN_INVOICE,
    aggregateId: input.grnId,
    tenantId: input.tenantId,
    payload: {
      grnId: input.grnId,
      noGRN: input.noGRN || null,
      noDO: input.noDO || null,
    },
    status: 'PENDING',
    attempts: 0,
    lastError: null,
    correlationId: input.correlationId || null,
    createdAt: now,
    updatedAt: now,
    processedAt: null,
  };
  try {
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).insertOne(doc, txOpts(session));
    return { inserted: true, id };
  } catch (e) {
    const code = e && typeof e === 'object' && 'code' in e ? Number((e as { code: number }).code) : 0;
    if (code === 11000) {
      const existing = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne(
        { type: INTEGRATION_OUTBOX_TYPES.ENSURE_GRN_INVOICE, aggregateId: input.grnId },
        txOpts(session),
      );
      return { inserted: false, id: String(existing?.id || id) };
    }
    throw e;
  }
}

/** Ensure a PENDING/FAILED row exists for legacy GRNs posted before H1.1. */
export async function ensureGrnInvoiceOutboxPending(
  db: Db,
  input: { tenantId: string; grnId: string; noGRN?: string | null; noDO?: string | null },
): Promise<void> {
  const existing = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne({
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_GRN_INVOICE,
    aggregateId: input.grnId,
  });
  if (!existing) {
    await insertEnsureGrnInvoiceOutbox(db, input);
    return;
  }
  const status = String(existing.status || '');
  if (status === 'DONE' || status === 'PROCESSING') return;
  if (status === 'FAILED' || status === 'PENDING') {
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
      { id: existing.id, status: { $in: ['FAILED', 'PENDING'] } },
      { $set: { status: 'PENDING', lastError: null, updatedAt: new Date() } },
    );
  }
}

/**
 * Claim one ENSURE_GRN_INVOICE row for drain.
 * Also reclaims stale PROCESSING (crash mid-drain).
 */
export async function claimEnsureGrnInvoiceOutbox(
  db: Db,
  grnId: string,
): Promise<IntegrationOutboxDoc | null> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - STALE_PROCESSING_MS);
  const claimed = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOneAndUpdate(
    {
      type: INTEGRATION_OUTBOX_TYPES.ENSURE_GRN_INVOICE,
      aggregateId: grnId,
      $or: [
        { status: 'PENDING' },
        { status: 'FAILED' },
        { status: 'PROCESSING', updatedAt: { $lt: staleBefore } },
      ],
    },
    {
      $set: { status: 'PROCESSING', updatedAt: now },
      $inc: { attempts: 1 },
    },
    { returnDocument: 'after' },
  );
  return (claimed as IntegrationOutboxDoc | null) || null;
}

export async function markOutboxDone(
  db: Db,
  outboxId: string,
  patch: { lastError?: string | null } = {},
): Promise<void> {
  const now = new Date();
  await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
    { id: outboxId },
    {
      $set: {
        status: 'DONE',
        lastError: patch.lastError ?? null,
        updatedAt: now,
        processedAt: now,
      },
    },
  );
}

export async function markOutboxFailed(
  db: Db,
  outboxId: string,
  lastError: string,
): Promise<void> {
  const now = new Date();
  await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
    { id: outboxId },
    {
      $set: {
        status: 'FAILED',
        lastError: lastError.slice(0, 2000),
        updatedAt: now,
        processedAt: now,
      },
    },
  );
}

export async function getEnsureGrnInvoiceOutbox(
  db: Db,
  grnId: string,
): Promise<IntegrationOutboxDoc | null> {
  return (await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne({
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_GRN_INVOICE,
    aggregateId: grnId,
  })) as IntegrationOutboxDoc | null;
}

/**
 * Apply notifyGrnPostedToSales result onto goods_receipts (Category A Success|Failed).
 * Shared by post drain + worker drain.
 */
export async function applyGrnInvoiceNotifyResult(
  db: Db,
  grnId: string,
  invoiceSync: Record<string, unknown>,
): Promise<{
  invoiceSyncStatus: string;
  needsRecovery: boolean;
  hasInvoice: boolean;
  patch: Record<string, unknown>;
}> {
  const patch: Record<string, unknown> = { invoiceSyncAt: new Date() };
  let invoiceSyncStatus = 'FAILED';
  let needsRecovery = false;
  let hasInvoice = false;

  if ('error' in invoiceSync && invoiceSync.error) {
    if (invoiceSync.noInvoice) patch.noInvoice = invoiceSync.noInvoice;
    if (invoiceSync.invoiceId) patch.vendorInvoiceId = invoiceSync.invoiceId;
    hasInvoice = Boolean(invoiceSync.noInvoice || invoiceSync.invoiceId);
    invoiceSyncStatus = hasInvoice ? 'DONE' : 'FAILED';
    patch.invoiceSyncStatus = invoiceSyncStatus;
    patch.invoiceSyncError = hasInvoice
      ? `Faktur ${invoiceSync.noInvoice} ada di Sales; hutang lokal: ${invoiceSync.error}`
      : invoiceSync.error;
    needsRecovery = !hasInvoice || Boolean(invoiceSync.error);
  } else if (invoiceSync.skipped) {
    invoiceSyncStatus = 'SKIPPED';
    patch.invoiceSyncStatus = 'SKIPPED';
    patch.invoiceSyncError = invoiceSync.reason || null;
  } else if (invoiceSync.pending || (invoiceSync.async && invoiceSync.salesJobId)) {
    invoiceSyncStatus = 'FAILED';
    patch.invoiceSyncStatus = 'FAILED';
    patch.invoiceSyncError = `Sales mengantri faktur (async) — tidak diizinkan Category A. Job ${invoiceSync.salesJobId || '—'}`;
    if (invoiceSync.salesJobId) patch.salesJobId = invoiceSync.salesJobId;
    needsRecovery = true;
  } else {
    invoiceSyncStatus = 'DONE';
    patch.invoiceSyncStatus = 'DONE';
    // Semua barang ditolak saat GRN → Sales sengaja tidak membuat faktur; tandai agar UI tidak minta "Buat faktur".
    if (invoiceSync.invoiceNotRequired) patch.invoiceNotRequired = true;
    if (invoiceSync.noInvoice) patch.noInvoice = invoiceSync.noInvoice;
    if (invoiceSync.invoiceId) patch.vendorInvoiceId = invoiceSync.invoiceId;
    const hutang = invoiceSync.hutang as Record<string, unknown> | undefined;
    if (hutang?.hutangId) patch.hutangId = hutang.hutangId;
    hasInvoice = Boolean(invoiceSync.noInvoice || invoiceSync.invoiceId);
    if (invoiceSync.hutangLocalError) {
      patch.invoiceSyncError = `Faktur ${invoiceSync.noInvoice || ''} ada; hutang lokal: ${invoiceSync.hutangLocalError}`;
      needsRecovery = true;
    } else {
      patch.invoiceSyncError = null;
    }
  }

  await db.collection('goods_receipts').updateOne({ id: grnId }, { $set: patch });
  return { invoiceSyncStatus, needsRecovery, hasInvoice, patch };
}

/**
 * Primary reliability path: claim outbox → CreateInvoice → mark DONE|FAILED.
 * Inline post uses this as latency optimization; worker uses same path for recovery.
 */
export async function drainEnsureGrnInvoice(
  db: Db,
  input: { tenantId: string; grnId: string; preferSync?: boolean },
): Promise<{
  invoiceSync: Record<string, unknown>;
  outboxId: string | null;
  claimed: boolean;
  alreadyDone: boolean;
}> {
  const existing = await getEnsureGrnInvoiceOutbox(db, input.grnId);
  if (existing?.status === 'DONE') {
    const grn = await db.collection('goods_receipts').findOne({ id: input.grnId });
    // Self-heal: outbox sudah DONE (invoice sudah terbuat) tapi goods_receipts.invoiceSyncStatus
    // belum konsisten — bisa terjadi kalau replay/drain lain sempat me-reset status ke SYNCING
    // di antara sync inline yang masih jalan dan outbox-nya baru selesai. Outbox DONE tidak akan
    // diproses ulang lagi, jadi tanpa ini GRN macet permanen tampil "Menyinkronkan...".
    let status = grn?.invoiceSyncStatus || 'DONE';
    if (grn && status !== 'DONE' && status !== 'SKIPPED') {
      await db.collection('goods_receipts').updateOne(
        { id: input.grnId },
        { $set: { invoiceSyncStatus: 'DONE', invoiceSyncError: null, invoiceSyncAt: new Date() } },
      );
      status = 'DONE';
    }
    return {
      invoiceSync: {
        alreadyDone: true,
        noInvoice: grn?.noInvoice || null,
        invoiceId: grn?.vendorInvoiceId || null,
        status,
      },
      outboxId: existing.id,
      claimed: false,
      alreadyDone: true,
    };
  }

  await ensureGrnInvoiceOutboxPending(db, {
    tenantId: input.tenantId,
    grnId: input.grnId,
  });

  const claimed = await claimEnsureGrnInvoiceOutbox(db, input.grnId);
  if (!claimed) {
    const again = await getEnsureGrnInvoiceOutbox(db, input.grnId);
    if (again?.status === 'DONE') {
      return {
        invoiceSync: { alreadyDone: true, status: 'DONE' },
        outboxId: again.id,
        claimed: false,
        alreadyDone: true,
      };
    }
    if (again?.status === 'PROCESSING') {
      return {
        invoiceSync: {
          error: 'Outbox sedang diproses worker lain — recovery akan menyelesaikan',
          code: 'OUTBOX_BUSY',
        },
        outboxId: again.id,
        claimed: false,
        alreadyDone: false,
      };
    }
    return {
      invoiceSync: { error: 'Outbox tidak bisa diklaim', code: 'OUTBOX_CLAIM_FAILED' },
      outboxId: again?.id || null,
      claimed: false,
      alreadyDone: false,
    };
  }

  const grn = await db.collection('goods_receipts').findOne({ id: input.grnId });
  if (!grn) {
    await markOutboxFailed(db, claimed.id, 'GRN tidak ditemukan');
    return {
      invoiceSync: { error: 'GRN tidak ditemukan' },
      outboxId: claimed.id,
      claimed: true,
      alreadyDone: false,
    };
  }
  if (grn.status === 'REVERSED') {
    await markOutboxDone(db, claimed.id, { lastError: 'GRN dibalik — faktur tidak dibuat' });
    return {
      invoiceSync: { status: 'SKIPPED', reason: 'grn_reversed' },
      outboxId: claimed.id,
      claimed: true,
      alreadyDone: false,
    };
  }
  if (grn.reversalPendingId) {
    const msg = 'GRN sedang diajukan pembalik — faktur ditunda sampai pengajuan ditolak/dibatalkan';
    // Penundaan bukan kegagalan: jatah auto-recovery (attempts) dikembalikan.
    const now = new Date();
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
      { id: claimed.id },
      { $set: { status: 'FAILED', lastError: msg, updatedAt: now, processedAt: now }, $inc: { attempts: -1 } },
    );
    return {
      invoiceSync: { error: msg, code: 'GRN_REVERSAL_PENDING' },
      outboxId: claimed.id,
      claimed: true,
      alreadyDone: false,
    };
  }

  const { notifyGrnPostedToSales } = await import('@/lib/api/grn-notify-sales');
  let invoiceSync: Record<string, unknown>;
  try {
    invoiceSync = (await notifyGrnPostedToSales(db, input.tenantId, grn as Record<string, unknown>, {
      preferSync: input.preferSync !== false,
    })) as Record<string, unknown>;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.error('integration_outbox_drain_exception', {
      tenantId: input.tenantId,
      grnId: input.grnId,
      outboxId: claimed.id,
      error: msg,
    });
    invoiceSync = { error: msg };
  }

  const applied = await applyGrnInvoiceNotifyResult(db, input.grnId, invoiceSync);
  const errMsg =
    typeof invoiceSync.error === 'string'
      ? invoiceSync.error
      : typeof applied.patch.invoiceSyncError === 'string'
        ? applied.patch.invoiceSyncError
        : null;

  if (applied.invoiceSyncStatus === 'DONE' || applied.invoiceSyncStatus === 'SKIPPED') {
    await markOutboxDone(db, claimed.id, {
      lastError: applied.needsRecovery ? errMsg : null,
    });
  } else {
    await markOutboxFailed(db, claimed.id, errMsg || 'invoice sync failed');
  }

  logger.info('integration_outbox_drained', {
    tenantId: input.tenantId,
    grnId: input.grnId,
    outboxId: claimed.id,
    status: applied.invoiceSyncStatus,
    attempts: claimed.attempts,
  });

  return {
    invoiceSync: {
      ...invoiceSync,
      status: applied.invoiceSyncStatus,
      needsRecovery: applied.needsRecovery,
    },
    outboxId: claimed.id,
    claimed: true,
    alreadyDone: false,
  };
}

/** Sweep PENDING/FAILED outbox rows for scheduler/recover. */
export async function listPendingGrnInvoiceOutbox(
  db: Db,
  opts: { limit?: number } = {},
): Promise<Array<{ aggregateId: string; tenantId: string; status: string }>> {
  const limit = opts.limit ?? 40;
  const rows = await db
    .collection(INTEGRATION_OUTBOX_COLLECTION)
    .find({
      type: INTEGRATION_OUTBOX_TYPES.ENSURE_GRN_INVOICE,
      status: { $in: ['PENDING', 'FAILED'] },
      attempts: { $lt: MAX_AUTO_RECOVERY_ATTEMPTS },
    })
    .sort({ updatedAt: 1 })
    .limit(limit)
    .project({ aggregateId: 1, tenantId: 1, status: 1 })
    .toArray();
  return rows.map((r) => ({
    aggregateId: String(r.aggregateId),
    tenantId: String(r.tenantId),
    status: String(r.status),
  }));
}

// ─── H1.3 ENSURE_CREATE_SO (Customer PO → Sales Order di Sales app) ───────────

export async function insertEnsureCreateSoOutbox(
  db: Db,
  input: {
    tenantId: string;
    poId: string;
    noPO?: string | null;
    correlationId?: string | null;
  },
  session?: ClientSession,
): Promise<{ inserted: boolean; id: string }> {
  const now = new Date();
  const id = randomUUID();
  const doc: IntegrationOutboxDoc = {
    id,
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_CREATE_SO,
    aggregateId: input.poId,
    tenantId: input.tenantId,
    payload: {
      poId: input.poId,
      noPO: input.noPO || null,
    },
    status: 'PENDING',
    attempts: 0,
    lastError: null,
    correlationId: input.correlationId || null,
    createdAt: now,
    updatedAt: now,
    processedAt: null,
  };
  try {
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).insertOne(doc, txOpts(session));
    return { inserted: true, id };
  } catch (e) {
    const code = e && typeof e === 'object' && 'code' in e ? Number((e as { code: number }).code) : 0;
    if (code === 11000) {
      const existing = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne(
        { type: INTEGRATION_OUTBOX_TYPES.ENSURE_CREATE_SO, aggregateId: input.poId },
        txOpts(session),
      );
      return { inserted: false, id: String(existing?.id || id) };
    }
    throw e;
  }
}

export async function ensureCreateSoOutboxPending(
  db: Db,
  input: { tenantId: string; poId: string; noPO?: string | null },
): Promise<void> {
  const existing = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne({
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_CREATE_SO,
    aggregateId: input.poId,
  });
  if (!existing) {
    await insertEnsureCreateSoOutbox(db, input);
    return;
  }
  const status = String(existing.status || '');
  if (status === 'DONE' || status === 'PROCESSING') return;
  await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
    { id: existing.id, status: { $in: ['FAILED', 'PENDING'] } },
    { $set: { status: 'PENDING', lastError: null, updatedAt: new Date() } },
  );
}

/**
 * Setelah edit PO: buka ulang outbox CreateSO yang sudah DONE agar recovery/drain
 * tidak short-circuit tanpa push (SO binding sudah di-clear).
 */
export async function reopenEnsureCreateSoOutboxForEdit(
  db: Db,
  input: { tenantId: string; poId: string; noPO?: string | null },
): Promise<void> {
  const existing = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne({
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_CREATE_SO,
    aggregateId: input.poId,
  });
  if (!existing) {
    await insertEnsureCreateSoOutbox(db, input);
    return;
  }
  await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
    { id: existing.id },
    {
      $set: {
        status: 'PENDING',
        lastError: null,
        updatedAt: new Date(),
        processedAt: null,
        ...(input.noPO != null ? { 'payload.noPO': input.noPO } : {}),
      },
    },
  );
}

async function claimEnsureCreateSoOutbox(
  db: Db,
  poId: string,
): Promise<IntegrationOutboxDoc | null> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - STALE_PROCESSING_MS);
  const claimed = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOneAndUpdate(
    {
      type: INTEGRATION_OUTBOX_TYPES.ENSURE_CREATE_SO,
      aggregateId: poId,
      $or: [
        { status: 'PENDING' },
        { status: 'FAILED' },
        { status: 'PROCESSING', updatedAt: { $lt: staleBefore } },
      ],
    },
    {
      $set: { status: 'PROCESSING', updatedAt: now },
      $inc: { attempts: 1 },
    },
    { returnDocument: 'after' },
  );
  return (claimed as IntegrationOutboxDoc | null) || null;
}

export async function getEnsureCreateSoOutbox(
  db: Db,
  poId: string,
): Promise<IntegrationOutboxDoc | null> {
  return (await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne({
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_CREATE_SO,
    aggregateId: poId,
  })) as IntegrationOutboxDoc | null;
}

/**
 * Drain ENSURE_CREATE_SO → Create Sales Order via pushPoToVendor.
 * SO = Sales Order di Sales app (bukan Supplier Order).
 */
export async function drainEnsureCreateSo(
  db: Db,
  input: { tenantId: string; poId: string; approverSnap?: unknown },
): Promise<{
  ok: boolean;
  error?: string;
  outboxId: string | null;
  alreadyDone: boolean;
  vendorNoSO?: string | null;
  vendorSoId?: string | null;
  partialFailures?: unknown[];
}> {
  const existing = await getEnsureCreateSoOutbox(db, input.poId);
  if (existing?.status === 'DONE') {
    const po = await db.collection('customer_purchase_orders').findOne({ id: input.poId });
    const { poHasVendorSoNumbers } = await import('@/lib/api/customer-po-so-extract');
    // Stale DONE setelah edit (SO di-clear) — jangan short-circuit; buka ulang untuk push.
    if (po && !poHasVendorSoNumbers(po as import('@/types/json').JsonObject)) {
      await reopenEnsureCreateSoOutboxForEdit(db, {
        tenantId: input.tenantId,
        poId: input.poId,
        noPO: po.noPO ? String(po.noPO) : null,
      });
    } else {
      return {
        ok: true,
        outboxId: existing.id,
        alreadyDone: true,
        vendorNoSO: po?.vendorNoSO ? String(po.vendorNoSO) : null,
        vendorSoId: po?.vendorSoId ? String(po.vendorSoId) : null,
      };
    }
  }

  await ensureCreateSoOutboxPending(db, {
    tenantId: input.tenantId,
    poId: input.poId,
  });

  const claimed = await claimEnsureCreateSoOutbox(db, input.poId);
  if (!claimed) {
    const again = await getEnsureCreateSoOutbox(db, input.poId);
    if (again?.status === 'DONE') {
      return { ok: true, outboxId: again.id, alreadyDone: true };
    }
    return {
      ok: false,
      error: again?.status === 'PROCESSING'
        ? 'Outbox sedang diproses worker lain'
        : 'Outbox tidak bisa diklaim',
      outboxId: again?.id || null,
      alreadyDone: false,
    };
  }

  const po = await db.collection('customer_purchase_orders').findOne({ id: input.poId });
  if (!po) {
    await markOutboxFailed(db, claimed.id, 'PO tidak ditemukan');
    return {
      ok: false,
      error: 'PO tidak ditemukan',
      outboxId: claimed.id,
      alreadyDone: false,
    };
  }

  const { pushPoToVendor, finalizePoSubmission } = await import('@/lib/api/customer-po-push');
  const pushed = await pushPoToVendor(db, po as Record<string, unknown>, input.tenantId);

  if ('error' in pushed && pushed.error && !(pushed as { submissions?: unknown[] }).submissions?.length) {
    await db.collection('customer_purchase_orders').updateOne(
      { id: input.poId },
      {
        $set: {
          vendorSyncPending: false,
          vendorSyncError: pushed.error,
          vendorSyncAt: new Date(),
          updatedAt: new Date(),
        },
      },
    );
    await markOutboxFailed(db, claimed.id, String(pushed.error));
    return {
      ok: false,
      error: String(pushed.error),
      outboxId: claimed.id,
      alreadyDone: false,
    };
  }

  const submissions = (pushed as { submissions: unknown[] }).submissions || [];
  const partialFailures = (pushed as { partialFailures?: unknown[] }).partialFailures || [];
  const updated = await finalizePoSubmission(
    db,
    po as Record<string, unknown>,
    submissions as import('@/types/json').JsonObject[],
    (input.approverSnap || po.approvedBy || null) as Record<string, unknown> | null,
    { partialFailures: partialFailures as import('@/types/json').JsonObject[] },
  );

  if (partialFailures.length && submissions.length === 0) {
    await markOutboxFailed(db, claimed.id, 'partial CreateSO failure');
    return {
      ok: false,
      error: 'partial CreateSO failure',
      outboxId: claimed.id,
      alreadyDone: false,
      partialFailures,
    };
  }

  await markOutboxDone(db, claimed.id, {
    lastError: partialFailures.length ? 'partial CreateSO — recovery may retry' : null,
  });
  logger.info('integration_outbox_drained', {
    tenantId: input.tenantId,
    poId: input.poId,
    outboxId: claimed.id,
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_CREATE_SO,
    status: 'DONE',
    attempts: claimed.attempts,
  });

  return {
    ok: true,
    outboxId: claimed.id,
    alreadyDone: false,
    vendorNoSO: updated?.vendorNoSO ? String(updated.vendorNoSO) : null,
    vendorSoId: updated?.vendorSoId ? String(updated.vendorSoId) : null,
    partialFailures: partialFailures.length ? partialFailures : undefined,
  };
}

// ─── W1-2 ENSURE_PUSH_CANCEL_SO (CPO CANCELLED → cancel SO di Sales) ─────────

export async function insertEnsurePushCancelSoOutbox(
  db: Db,
  input: {
    tenantId: string;
    poId: string;
    noPO?: string | null;
    reason?: string | null;
    correlationId?: string | null;
  },
  session?: ClientSession,
): Promise<{ inserted: boolean; id: string }> {
  const now = new Date();
  const id = randomUUID();
  const doc: IntegrationOutboxDoc = {
    id,
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_CANCEL_SO,
    aggregateId: input.poId,
    tenantId: input.tenantId,
    payload: {
      poId: input.poId,
      noPO: input.noPO || null,
      reason: input.reason || null,
    },
    status: 'PENDING',
    attempts: 0,
    lastError: null,
    correlationId: input.correlationId || null,
    createdAt: now,
    updatedAt: now,
    processedAt: null,
  };
  try {
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).insertOne(doc, txOpts(session));
    return { inserted: true, id };
  } catch (e) {
    const code = e && typeof e === 'object' && 'code' in e ? Number((e as { code: number }).code) : 0;
    if (code === 11000) {
      const existing = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne(
        { type: INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_CANCEL_SO, aggregateId: input.poId },
        txOpts(session),
      );
      return { inserted: false, id: String(existing?.id || id) };
    }
    throw e;
  }
}

export async function ensurePushCancelSoOutboxPending(
  db: Db,
  input: { tenantId: string; poId: string; noPO?: string | null; reason?: string | null },
): Promise<void> {
  const existing = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne({
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_CANCEL_SO,
    aggregateId: input.poId,
  });
  if (!existing) {
    await insertEnsurePushCancelSoOutbox(db, input);
    return;
  }
  const status = String(existing.status || '');
  if (status === 'DONE' || status === 'PROCESSING') return;
  await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
    { id: existing.id, status: { $in: ['FAILED', 'PENDING'] } },
    {
      $set: {
        status: 'PENDING',
        lastError: null,
        updatedAt: new Date(),
        ...(input.reason != null ? { 'payload.reason': input.reason } : {}),
      },
    },
  );
}

async function claimEnsurePushCancelSoOutbox(
  db: Db,
  poId: string,
): Promise<IntegrationOutboxDoc | null> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - STALE_PROCESSING_MS);
  const claimed = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOneAndUpdate(
    {
      type: INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_CANCEL_SO,
      aggregateId: poId,
      $or: [
        { status: 'PENDING' },
        { status: 'FAILED' },
        { status: 'PROCESSING', updatedAt: { $lt: staleBefore } },
      ],
    },
    {
      $set: { status: 'PROCESSING', updatedAt: now },
      $inc: { attempts: 1 },
    },
    { returnDocument: 'after' },
  );
  return (claimed as IntegrationOutboxDoc | null) || null;
}

export async function getEnsurePushCancelSoOutbox(
  db: Db,
  poId: string,
): Promise<IntegrationOutboxDoc | null> {
  return (await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne({
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_CANCEL_SO,
    aggregateId: poId,
  })) as IntegrationOutboxDoc | null;
}

/**
 * Drain ENSURE_PUSH_CANCEL_SO → notifySalesPoCancelled (SDK).
 * Sync only — no enqueue / webhook (W1-2 canonical).
 */
export async function drainEnsurePushCancelSo(
  db: Db,
  input: { tenantId: string; poId: string; reason?: string | null },
): Promise<{
  ok: boolean;
  error?: string;
  outboxId: string | null;
  alreadyDone: boolean;
  salesNotify?: { cancelled: unknown[]; errors: unknown[]; correlationId?: string };
}> {
  const existing = await getEnsurePushCancelSoOutbox(db, input.poId);
  if (existing?.status === 'DONE') {
    return { ok: true, outboxId: existing.id, alreadyDone: true };
  }

  const reason = String(
    input.reason
      || existing?.payload?.reason
      || 'Dibatalkan customer',
  );

  await ensurePushCancelSoOutboxPending(db, {
    tenantId: input.tenantId,
    poId: input.poId,
    reason,
  });

  const claimed = await claimEnsurePushCancelSoOutbox(db, input.poId);
  if (!claimed) {
    const again = await getEnsurePushCancelSoOutbox(db, input.poId);
    if (again?.status === 'DONE') {
      return { ok: true, outboxId: again.id, alreadyDone: true };
    }
    return {
      ok: false,
      error: again?.status === 'PROCESSING'
        ? 'Outbox sedang diproses worker lain'
        : 'Outbox tidak bisa diklaim',
      outboxId: again?.id || null,
      alreadyDone: false,
    };
  }

  const po = await db.collection('customer_purchase_orders').findOne({ id: input.poId });
  if (!po) {
    await markOutboxFailed(db, claimed.id, 'PO tidak ditemukan');
    return {
      ok: false,
      error: 'PO tidak ditemukan',
      outboxId: claimed.id,
      alreadyDone: false,
    };
  }

  const { notifySalesPoCancelled } = await import('@/lib/api/customer-po-cancel-sales');
  const salesNotify = await notifySalesPoCancelled(db, po as Record<string, unknown>, reason);
  const errors = salesNotify.errors || [];

  if (errors.length > 0) {
    const msg = errors
      .map((e) => String((e as { error?: string }).error || 'cancel gagal'))
      .join('; ')
      .slice(0, 2000);
    await markOutboxFailed(db, claimed.id, msg || 'partial cancel SO failure');
    logger.info('integration_outbox_drained', {
      tenantId: input.tenantId,
      poId: input.poId,
      outboxId: claimed.id,
      type: INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_CANCEL_SO,
      status: 'FAILED',
      attempts: claimed.attempts,
      error: msg,
    });
    return {
      ok: false,
      error: msg || 'partial cancel SO failure',
      outboxId: claimed.id,
      alreadyDone: false,
      salesNotify,
    };
  }

  await markOutboxDone(db, claimed.id);
  logger.info('integration_outbox_drained', {
    tenantId: input.tenantId,
    poId: input.poId,
    outboxId: claimed.id,
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_PUSH_CANCEL_SO,
    status: 'DONE',
    attempts: claimed.attempts,
  });
  return {
    ok: true,
    outboxId: claimed.id,
    alreadyDone: false,
    salesNotify,
  };
}

export async function insertEnsureGoodsReturnCnOutbox(
  db: Db,
  input: {
    tenantId: string;
    returnId: string;
    noReturn?: string | null;
    correlationId?: string | null;
  },
  session?: ClientSession,
): Promise<{ inserted: boolean; id: string }> {
  const now = new Date();
  const id = randomUUID();
  const doc: IntegrationOutboxDoc = {
    id,
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_GOODS_RETURN_CN,
    aggregateId: input.returnId,
    tenantId: input.tenantId,
    payload: {
      returnId: input.returnId,
      noReturn: input.noReturn || null,
    },
    status: 'PENDING',
    attempts: 0,
    lastError: null,
    correlationId: input.correlationId || null,
    createdAt: now,
    updatedAt: now,
    processedAt: null,
  };
  try {
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).insertOne(doc, txOpts(session));
    return { inserted: true, id };
  } catch (e) {
    const code = e && typeof e === 'object' && 'code' in e ? Number((e as { code: number }).code) : 0;
    if (code === 11000) {
      const existing = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne(
        { type: INTEGRATION_OUTBOX_TYPES.ENSURE_GOODS_RETURN_CN, aggregateId: input.returnId },
        txOpts(session),
      );
      return { inserted: false, id: String(existing?.id || id) };
    }
    throw e;
  }
}

export async function ensureGoodsReturnCnOutboxPending(
  db: Db,
  input: { tenantId: string; returnId: string; noReturn?: string | null; replay?: boolean },
): Promise<void> {
  const existing = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne({
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_GOODS_RETURN_CN,
    aggregateId: input.returnId,
  });
  if (!existing) {
    await insertEnsureGoodsReturnCnOutbox(db, input);
    return;
  }
  const status = String(existing.status || '');
  if (input.replay && (status === 'DONE' || status === 'FAILED' || status === 'PENDING')) {
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
      { id: existing.id, status: { $in: ['DONE', 'FAILED', 'PENDING'] } },
      { $set: { status: 'PENDING', lastError: null, updatedAt: new Date() } },
    );
    return;
  }
  if (status === 'DONE' || status === 'PROCESSING') return;
  if (status === 'FAILED' || status === 'PENDING') {
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
      { id: existing.id, status: { $in: ['FAILED', 'PENDING'] } },
      { $set: { status: 'PENDING', lastError: null, updatedAt: new Date() } },
    );
  }
}

export async function getEnsureGoodsReturnCnOutbox(
  db: Db,
  returnId: string,
): Promise<IntegrationOutboxDoc | null> {
  return (await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOne({
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_GOODS_RETURN_CN,
    aggregateId: returnId,
  })) as IntegrationOutboxDoc | null;
}

export async function claimEnsureGoodsReturnCnOutbox(
  db: Db,
  returnId: string,
): Promise<IntegrationOutboxDoc | null> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - STALE_PROCESSING_MS);
  const claimed = await db.collection(INTEGRATION_OUTBOX_COLLECTION).findOneAndUpdate(
    {
      type: INTEGRATION_OUTBOX_TYPES.ENSURE_GOODS_RETURN_CN,
      aggregateId: returnId,
      $or: [
        { status: 'PENDING' },
        { status: 'FAILED' },
        { status: 'PROCESSING', updatedAt: { $lt: staleBefore } },
      ],
    },
    {
      $set: { status: 'PROCESSING', updatedAt: now },
      $inc: { attempts: 1 },
    },
    { returnDocument: 'after' },
  );
  return (claimed as IntegrationOutboxDoc | null) || null;
}

export async function listPendingGoodsReturnCnOutbox(
  db: Db,
  opts: { limit?: number } = {},
): Promise<Array<{ aggregateId: string; tenantId: string; status: string }>> {
  const limit = opts.limit ?? 40;
  const rows = await db
    .collection(INTEGRATION_OUTBOX_COLLECTION)
    .find({
      type: INTEGRATION_OUTBOX_TYPES.ENSURE_GOODS_RETURN_CN,
      status: { $in: ['PENDING', 'FAILED'] },
      attempts: { $lt: MAX_AUTO_RECOVERY_ATTEMPTS },
    })
    .sort({ updatedAt: 1 })
    .limit(limit)
    .project({ aggregateId: 1, tenantId: 1, status: 1 })
    .toArray();
  return rows.map((r) => ({
    aggregateId: String(r.aggregateId),
    tenantId: String(r.tenantId),
    status: String(r.status),
  }));
}

export async function applyVendorReturnCnNotifyResult(
  db: Db,
  returnId: string,
  result: {
    ok: boolean;
    skipped?: boolean;
    creditNoteId?: string;
    noCN?: string;
    amount?: number;
    error?: string;
    /** ADR-006 — CN Sales berhenti di DRAFT, keputusan vendor per baris menyusul lewat webhook terpisah. */
    pendingDecision?: boolean;
  },
): Promise<{
  cnSyncStatus: string;
  needsRecovery: boolean;
  patch: Record<string, unknown>;
}> {
  const now = new Date();
  let cnSyncStatus = 'FAILED';
  let needsRecovery = false;
  const patch: Record<string, unknown> = { cnSyncAt: now, updatedAt: now };

  if (result.skipped) {
    cnSyncStatus = 'SKIPPED';
    patch.cnSyncError = null;
  } else if (result.ok && (result.creditNoteId || result.noCN)) {
    cnSyncStatus = 'DONE';
    patch.creditNoteId = result.creditNoteId || null;
    patch.noCN = result.noCN || null;
    patch.cnSyncError = null;

    // ADR-006 — stempel keputusan vendor: PENDING kalau CN masih DRAFT (menunggu vendor),
    // ACCEPTED kalau peer lama auto-POSTED semua baris sekaligus (belum upgrade ke keputusan per baris).
    // PENTING: hanya stempel kalau dokumen MASIH PENDING/belum pernah disentuh — retry/recovery
    // drain bisa terjadi SETELAH vendor sudah mengambil keputusan nyata (mis. PARTIAL) lewat
    // webhook terpisah (applyVendorReturnDecision); replay "sudah POSTED" dari Sales pada retry
    // itu TIDAK boleh menimpa keputusan per-baris yang sudah ada kembali jadi ACCEPTED seragam.
    const existingDoc = await db.collection('vendor_returns').findOne(
      { id: returnId },
      { projection: { items: 1, vendorDecision: 1 } },
    );
    const currentDecision = String(existingDoc?.vendorDecision || 'NONE');
    if (currentDecision === 'PENDING' || currentDecision === 'NONE') {
      const lineDecision = result.pendingDecision ? 'PENDING' : 'ACCEPTED';
      const items = Array.isArray(existingDoc?.items) ? existingDoc.items : [];
      if (items.length) {
        patch.items = items.map((it: Record<string, unknown>) => ({ ...it, vendorDecision: lineDecision }));
      }
      patch.vendorDecision = lineDecision;
      if (!result.pendingDecision) patch.vendorDecisionAt = now;
    }
  } else {
    cnSyncStatus = 'FAILED';
    patch.cnSyncError = result.error || 'Gagal sync credit note ke Sales';
    needsRecovery = true;

    // Sync gagal — TIDAK ADA CN yang pernah terbentuk (creditNoteId tetap kosong), jadi
    // tidak ada apa pun yang benar-benar "menunggu keputusan vendor". Nilai optimistik
    // vendorDecision:'PENDING'/vendorDecisionDueAt yang disetel saat posting (sebelum sync
    // dicoba) harus dibatalkan di sini — kalau tidak, UI tetap menampilkan banner "Menunggu
    // vendor" + tenggat palsu berdampingan dengan banner FAILED, padahal retur ini stuck
    // (stok sudah keluar, tidak ada CN, tidak ada yang bisa diputuskan vendor sama sekali)
    // sampai retry sync berhasil. Guard by creditNoteId kosong — replay yang gagal SETELAH
    // sync lain sempat sukses tidak boleh menghapus keputusan yang sudah nyata ada.
    const existingForFailure = await db.collection('vendor_returns').findOne(
      { id: returnId },
      { projection: { creditNoteId: 1 } },
    );
    if (!existingForFailure?.creditNoteId) {
      patch.vendorDecision = 'NONE';
      patch.vendorDecisionDueAt = null;
      patch.vendorDecisionAt = null;
    }
  }
  patch.cnSyncStatus = cnSyncStatus;
  await db.collection('vendor_returns').updateOne({ id: returnId }, { $set: patch });
  return { cnSyncStatus, needsRecovery, patch };
}

export async function drainEnsureGoodsReturnCn(
  db: Db,
  input: { tenantId: string; returnId: string },
): Promise<{
  cnSync: Record<string, unknown>;
  outboxId: string | null;
  claimed: boolean;
  alreadyDone: boolean;
}> {
  const existing = await getEnsureGoodsReturnCnOutbox(db, input.returnId);
  if (existing?.status === 'DONE') {
    const doc = await db.collection('vendor_returns').findOne({ id: input.returnId });
    const hasCn = Boolean(doc?.creditNoteId || doc?.noCN);
    const status = String(doc?.cnSyncStatus || '');
    if (status === 'SKIPPED' || (status === 'DONE' && hasCn)) {
      return {
        cnSync: {
          alreadyDone: true,
          creditNoteId: doc?.creditNoteId || null,
          noCN: doc?.noCN || null,
          status,
        },
        outboxId: existing.id,
        claimed: false,
        alreadyDone: true,
      };
    }
    await db.collection(INTEGRATION_OUTBOX_COLLECTION).updateOne(
      { id: existing.id, status: 'DONE' },
      { $set: { status: 'PENDING', lastError: null, updatedAt: new Date() } },
    );
  }

  await ensureGoodsReturnCnOutboxPending(db, {
    tenantId: input.tenantId,
    returnId: input.returnId,
  });

  const claimed = await claimEnsureGoodsReturnCnOutbox(db, input.returnId);
  if (!claimed) {
    const again = await getEnsureGoodsReturnCnOutbox(db, input.returnId);
    if (again?.status === 'DONE') {
      return {
        cnSync: { alreadyDone: true, status: 'DONE' },
        outboxId: again.id,
        claimed: false,
        alreadyDone: true,
      };
    }
    if (again?.status === 'PROCESSING') {
      return {
        cnSync: {
          error: 'Outbox sedang diproses worker lain — recovery akan menyelesaikan',
          code: 'OUTBOX_BUSY',
        },
        outboxId: again.id,
        claimed: false,
        alreadyDone: false,
      };
    }
    return {
      cnSync: { error: 'Outbox tidak bisa diklaim', code: 'OUTBOX_CLAIM_FAILED' },
      outboxId: again?.id || null,
      claimed: false,
      alreadyDone: false,
    };
  }

  const doc = await db.collection('vendor_returns').findOne({ id: input.returnId });
  if (!doc) {
    await markOutboxFailed(db, claimed.id, 'Retur vendor tidak ditemukan');
    return {
      cnSync: { error: 'Retur vendor tidak ditemukan' },
      outboxId: claimed.id,
      claimed: true,
      alreadyDone: false,
    };
  }

  const { notifySalesGoodsReturnPosted } = await import('@/lib/api/goods-return-notify-sales');
  let result: {
    ok: boolean;
    skipped?: boolean;
    creditNoteId?: string;
    noCN?: string;
    amount?: number;
    error?: string;
    pendingDecision?: boolean;
  };
  try {
    result = await notifySalesGoodsReturnPosted(
      db,
      input.tenantId,
      doc as unknown as import('@/types/vendor-return').VendorReturnDoc,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.error('integration_outbox_drain_rtv_exception', {
      tenantId: input.tenantId,
      returnId: input.returnId,
      outboxId: claimed.id,
      error: msg,
    });
    result = { ok: false, error: msg };
  }

  const applied = await applyVendorReturnCnNotifyResult(db, input.returnId, result);
  const errMsg = result.error || (typeof applied.patch.cnSyncError === 'string' ? applied.patch.cnSyncError : null);

  if (applied.cnSyncStatus === 'DONE' || applied.cnSyncStatus === 'SKIPPED') {
    await markOutboxDone(db, claimed.id, {
      lastError: applied.needsRecovery ? errMsg : null,
    });
  } else {
    await markOutboxFailed(db, claimed.id, errMsg || 'credit note sync failed');
  }

  logger.info('integration_outbox_drained', {
    tenantId: input.tenantId,
    returnId: input.returnId,
    outboxId: claimed.id,
    type: INTEGRATION_OUTBOX_TYPES.ENSURE_GOODS_RETURN_CN,
    status: applied.cnSyncStatus,
    attempts: claimed.attempts,
  });

  return {
    cnSync: {
      ...result,
      status: applied.cnSyncStatus,
      needsRecovery: applied.needsRecovery,
      creditNoteId: result.creditNoteId,
      noCN: result.noCN,
      error: errMsg,
    },
    outboxId: claimed.id,
    claimed: true,
    alreadyDone: false,
  };
}


