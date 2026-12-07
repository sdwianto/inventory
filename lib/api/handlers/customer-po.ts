import type { NextResponse } from 'next/server';
import type { HandlerContext } from '@/types/api/handler';
import { parseHandlerBody } from '@/types/api/handler';
import type { AuthContext } from '@/types/auth';
import type { Db } from 'mongodb';
// PO customer ke vendor sales.app — Supervisor ajukan → Admin approve → kirim vendor.

import { v4 as uuidv4 } from 'uuid';
import { ok, err, clean } from '@/lib/api/db';
import {
  requireAuth,
  requireRole,
  PO_CREATE_ROLES,
  PO_REQUEST_APPROVAL_ROLES,
  PO_APPROVE_ROLES,
  PO_DIRECT_SUBMIT_ROLES,
  PO_EDIT_ROLES,
} from '@/lib/api/require-auth';
import { tenantIdForWrite, withTenantFilter, resolveOperationalScope } from '@/lib/api/tenant-master';
import { applyCustomerPoSearch, parseCustomerPoSearch } from '@/lib/api/customer-po-search';
import { notifyPoApprovalRequested, notifyPoApproved, notifyPoRejected } from '@/lib/api/customer-po-notify';
import { nextDocNumber } from '@/lib/api/document-sequence';
import { enrichPoItemsForVendor, vendorBaseUomIdIfCompatible } from '@/lib/api/customer-po-vendor';
import { runPoVendorSyncPending } from '@/lib/api/po-vendor-sync-run';
import { enqueueAndKickPoVendorSync } from '@/lib/api/po-vendor-sync-kick';
import { orchestrateEnsurePushCancelSoAfterCommit } from '@/lib/api/cpo-cancel-push-integration';
import { canEditCustomerPo, canRequestApprovalPoStatus, isPostApprovedPoEditStatus, poHasReceivedQty } from '@/lib/pembelian-po/permissions';
import { resyncVendorSoAfterPoEdit, cancelVendorSoForPoEdit } from '@/lib/api/customer-po-edit-resync';
import { writeAuditLog } from '@/lib/api/audit-log';
import {
  buildRevisedPoItemPayloads,
  buildReviseCatatan,
  canReviseCancelledPoStatus,
  foodProductionLineageFromPo,
} from '@/lib/pembelian-po/revise-from-cancelled';
import { PURCHASE_REQUIREMENTS_COLLECTION } from '@/lib/food-production/purchase-requirement';
import {
  parseCursorPageParams,
  applyDescDateIdCursor,
  sliceCursorPage,
  encodeCursor,
} from '@/lib/api/cursor-page';
import { invalidateDashboardSnapshot } from '@/lib/api/dashboard-snapshot';
import { guardPosting } from '@/lib/api/period-lock';
import { planCostEstimateForCpo } from '@/lib/api/plan-cost-estimate';
import { computeLineEstimasi, sumPoEstimasi, mergePoItemsByStokId } from '@/lib/api/po-estimasi';
import { findProductUomsByIds } from '@/lib/api/product-uom';
import { resolveStockProducts } from '@/lib/api/product-merge';
import type { JsonObject } from '@/types/json';
import { asObject } from '@/types/json';
import { vendorPoWriteFields } from '@/lib/api/po-channel';
import { resolveTanggalKedatanganForWrite } from '@/lib/api/po-arrival-date';
import { enrichPoListWithSoCancelState, pullSoCancelStateForPo, backfillPoVendorSoFromSales } from '@/lib/api/cpo-so-pull-sync';
import { poHasVendorSoNumbers } from '@/lib/api/customer-po-so-extract';
import { applyWrResolutionLink, assertWrResolvable, loadWrById } from '@/lib/api/maintenance-resolve';
import { VENDOR_RETURNS_COLLECTION, type VendorReturnDoc } from '@/types/vendor-return';
import { CasConflictError, casConflict, casStatusFilter, insertWithAudit, isCasConflict } from '@/lib/api/cas';
import { txOpts } from '@/lib/api/transaction';
import { refreshPoVendorAvailability } from '@/lib/api/cpo-vendor-availability';
import { buildPoAvailabilityView } from '@/lib/pembelian-po/vendor-availability-view';

interface CustomerPoBody extends Record<string, unknown> {
  items?: JsonObject[];
  noPO?: string;
  tanggalKedatangan?: string;
  tanggal?: string;
  catatan?: string;
  paymentTerms?: string;
  reason?: string;
  editReason?: string;
  maintenanceRequestId?: string | null;
  assetId?: string | null;
  vendorReturnId?: string | null;
  productionPlanId?: string | null;
}

/** RTV pengganti hanya sah kalau sudah posting dan minimal 1 baris diterima vendor. */
export function assertVendorReturnReplacementEligible(vr: VendorReturnDoc | null): string | null {
  if (!vr || vr.status !== 'POSTED') return 'Retur vendor tidak ditemukan atau belum posting';
  const hasAccepted = (vr.items || []).some((it) => it.vendorDecision === 'ACCEPTED');
  if (!hasAccepted) return 'Retur vendor ini tidak punya baris yang diterima vendor — tidak bisa dibuatkan PO pengganti';
  return null;
}

interface ActorInput {
  userId?: string;
  name?: string;
  email?: string;
  role?: string;
}

/** Status PO yang boleh pull nomor SO dari sales.app (HTTP). */
const SO_BACKFILL_STATUSES = new Set([
  'SUBMITTED', 'CONFIRMED', 'PARTIAL_CANCELLED',
  'PARTIAL_SHIPPED', 'SHIPPED', 'PARTIAL_RECEIVED', 'RECEIVED', 'INVOICED',
]);

/** Snapshot pengguna untuk audit — lookup DB hanya jika nama kosong di session. */
async function actorSnapshot(db: Db, auth: ActorInput | null | undefined) {
  let userName = String(auth?.name || auth?.email || '').trim();
  let role = auth?.role || '';
  if (auth?.userId && !userName) {
    const u = await db.collection('users').findOne(
      { id: auth.userId },
      { projection: { name: 1, email: 1, role: 1 } },
    );
    if (u) {
      userName = String(u.name || u.email || '').trim();
      if (!role) role = u.role || '';
    }
  }
  return {
    userId: auth?.userId || '',
    userName: userName || 'Pengguna',
    role,
  };
}

function resolvePersonLabel(snapshot, userMap) {
  if (!snapshot) return '';
  const direct = snapshot.userName || snapshot.name || snapshot.email;
  if (direct) return direct;
  const u = snapshot.userId ? userMap[snapshot.userId] : null;
  return u?.name || u?.email || '';
}

function normalizePerson(snapshot, userMap) {
  if (!snapshot?.userId && !snapshot?.userName && !snapshot?.name && !snapshot?.email) {
    return null;
  }
  const userName = resolvePersonLabel(snapshot, userMap) || (snapshot?.userId ? 'Pengguna' : '');
  if (!userName && !snapshot?.userId) return null;
  return {
    userId: snapshot.userId || '',
    userName,
    role: snapshot.role || userMap[snapshot.userId]?.role || '',
  };
}

/** Lengkapi nama pembuat/pengaju dari koleksi users (PO lama sering hanya punya userId). */
async function enrichPoPeople(db: Db, list) {
  if (!list?.length) return [];
  const ids = new Set();
  for (const po of list) {
    for (const key of ['createdBy', 'requestedBy', 'lastEditedBy', 'approvedBy', 'rejectedBy']) {
      const p = po[key];
      if (p?.userId) ids.add(p.userId);
    }
  }
  const users = ids.size
    ? await db.collection('users')
      .find({ id: { $in: [...ids] } })
      .project({ id: 1, name: 1, email: 1, role: 1 })
      .toArray()
    : [];
  const userMap = Object.fromEntries(users.map((u) => [u.id, u]));
  const persistPatches: { id: string; createdBy: Record<string, unknown> }[] = [];

  const enriched = list.map((po) => {
    const requestedBy = normalizePerson(po.requestedBy, userMap);
    let createdBy = normalizePerson(po.createdBy, userMap);
    if ((!createdBy || !createdBy.userName || createdBy.userName === 'Pengguna') && requestedBy?.userName) {
      createdBy = requestedBy;
    }

    if (
      createdBy?.userId
      && createdBy.userName
      && createdBy.userName !== 'Pengguna'
      && po.id
      && (!po.createdBy?.userName || po.createdBy.userName !== createdBy.userName)
    ) {
      persistPatches.push({ id: po.id, createdBy });
    }

    return clean({
      ...po,
      createdBy,
      requestedBy,
      lastEditedBy: normalizePerson(po.lastEditedBy, userMap) || po.lastEditedBy,
      approvedBy: normalizePerson(po.approvedBy, userMap) || po.approvedBy,
      rejectedBy: normalizePerson(po.rejectedBy, userMap) || po.rejectedBy,
    });
  });

  if (persistPatches.length) {
    Promise.all(
      persistPatches.map(({ id, createdBy }) => db.collection('customer_purchase_orders').updateOne(
        { id },
        { $set: { createdBy } },
      )),
    ).catch(() => {});
  }

  return enriched;
}

async function enrichOnePo(
  db: Db,
  po,
  opts?: { skipSalesBackfill?: boolean },
) {
  const [enriched] = await enrichPoPeople(db, [po]);
  if (opts?.skipSalesBackfill) return enriched;
  if (!po || poHasVendorSoNumbers(po as JsonObject)) return enriched;
  const st = String(po.status || '');
  if (!SO_BACKFILL_STATUSES.has(st)) return enriched;

  await backfillPoVendorSoFromSales(db, po as JsonObject);
  const fresh = await db.collection('customer_purchase_orders').findOne({ id: po.id });
  if (fresh) {
    const [withPeople] = await enrichPoPeople(db, [fresh]);
    return withPeople;
  }
  return enriched;
}

async function mapPoItems(db: Db, tenantId: string, items: JsonObject[]) {
  const rawItems = items || [];
  const localIds = [...new Set(
    rawItems.map((it) => it.localStokId).filter(Boolean).map((id) => String(id)),
  )];
  const uomIds = [...new Set(
    rawItems.map((it) => it.uomId).filter(Boolean).map((id) => String(id)),
  )];

  const [productRows, uomById] = await Promise.all([
    localIds.length
      ? db.collection('products').find({ tenantId, id: { $in: localIds } }).toArray()
      : Promise.resolve([]),
    findProductUomsByIds(db, tenantId, uomIds),
  ]);
  const prodById = new Map(productRows.map((p) => [String(p.id), p]));

  const mapped = rawItems.map((it) => {
    let vendorStokId = it.vendorStokId;
    let vendorKode = it.vendorKode || it.kode;
    let vendorTenantId = it.vendorTenantId;
    let vendorUomId = it.vendorUomId || '';
    let satuan = it.satuan;
    let prod: Record<string, unknown> | undefined;
    if (it.localStokId) {
      prod = prodById.get(String(it.localStokId)) as Record<string, unknown> | undefined;
      if (prod) {
        vendorStokId = prod.vendorStokId || vendorStokId;
        vendorKode = prod.kode || vendorKode;
        vendorTenantId = prod.vendorTenantId || vendorTenantId;
      }
    }
    if (it.uomId) {
      const localUom = uomById.get(String(it.uomId));
      if (localUom) {
        satuan = localUom.satuan;
        vendorUomId = localUom.vendorUomId || vendorUomId;
      }
    }
    // Fallback: ID satuan dasar — hanya jika satuan baris cocok satuan dasar produk
    if (!vendorUomId || String(vendorUomId).startsWith('legacy:')) {
      const fromProduct = vendorBaseUomIdIfCompatible(
        { vendorBaseUomId: prod?.vendorBaseUomId as string | undefined, satuan: prod?.satuan as string | undefined },
        satuan != null ? String(satuan) : undefined,
        false,
      );
      if (fromProduct) vendorUomId = fromProduct;
    }
    return computeLineEstimasi({
      lineId: String(it.lineId || uuidv4()),
      localStokId: it.localStokId != null ? String(it.localStokId) : undefined,
      vendorStokId: vendorStokId != null ? String(vendorStokId) : undefined,
      vendorTenantId: vendorTenantId != null ? String(vendorTenantId) : undefined,
      vendorKode: vendorKode != null ? String(vendorKode) : undefined,
      kode: it.kode != null ? String(it.kode) : (vendorKode != null ? String(vendorKode) : undefined),
      nama: it.nama != null ? String(it.nama) : undefined,
      satuan: satuan != null ? String(satuan) : undefined,
      uomId: String(it.uomId || ''),
      vendorUomId: String(vendorUomId || ''),
      qty: parseFloat(String(it.qty)) || 0,
      estimasiHarga: parseInt(String(it.estimasiHarga || 0), 10),
      hargaBeliReferensi: parseInt(String(it.hargaBeliReferensi || 0), 10),
    });
  });
  return mergePoItemsByStokId(mapped);
}

function canEditPo(auth: AuthContext, po: JsonObject) {
  return canEditCustomerPo(auth.role, po, {
    isMaster: auth.isMaster,
    userId: auth.userId,
  });
}

async function validatePoForApproval(db: Db, tenantId, items) {
  if (!items?.length) return { error: 'PO kosong' };
  for (const it of items) {
    const qty = parseFloat(it.qty);
    if (!qty || qty <= 0) {
      return { error: `Qty harus lebih dari 0 untuk "${it.nama || it.kode || 'item'}"` };
    }
  }
  // Blok sebelum barang dikirim: GRN nanti gagal bila salinan vendor beda satuan dasar dengan item persediaan.
  const stockTargets = await resolveStockProducts(
    db,
    tenantId,
    items.map((it) => String(it.localStokId || '')).filter(Boolean),
  );
  if ('error' in stockTargets) return { error: stockTargets.error };
  return enrichPoItemsForVendor(db, tenantId, items);
}

async function markPoApproved(
  db: Db,
  po: Record<string, unknown>,
  approverSnap: unknown,
  syncError: unknown,
  session?: import('mongodb').ClientSession,
  correlationId?: string | null,
) {
  const now = new Date();
  const patch: Record<string, unknown> = {
    status: 'APPROVED',
    approvedBy: approverSnap,
    approvedAt: now,
    updatedAt: now,
    vendorSyncPending: true,
    vendorSyncError: syncError || null,
    vendorSyncAt: now,
    vendorAutoSync: true,
  };
  const cid = String(correlationId || po.correlationId || '').trim();
  if (cid) patch.correlationId = cid;
  const { txOpts } = await import('@/lib/api/transaction');
  await db.collection('customer_purchase_orders').updateOne(
    { id: po.id },
    { $set: patch },
    txOpts(session),
  );
  return db.collection('customer_purchase_orders').findOne({ id: po.id }, txOpts(session));
}

/**
 * P1 + H1.3: approve + ENSURE_CREATE_SO atomik → drain CreateSO.
 * PO_VENDOR_SYNC hanya recovery jika drain gagal.
 */
async function approvePoAndSyncVendor(db: Db, po: Record<string, unknown>, approverSnap: unknown) {
  const validation = await validatePoForApproval(db, String(po.tenantId || 'default'), po.items as JsonObject[]);
  if (validation.error) return { error: validation.error, status: 400 };

  const { runInTransactionOrFallback } = await import('@/lib/api/transaction');
  const { insertEnsureCreateSoOutbox, drainEnsureCreateSo } = await import('@/lib/api/integration-outbox');
  const { integrationCorrelationId } = await import('@/lib/api/integration-common');
  // W1-3: stamp CID on CPO in approve TX (Entity → CID → outbox → CreateSO commands).
  const approveCorrelationId = String(po.correlationId || '').trim()
    || integrationCorrelationId(String(po.id || ''), String(po.noPO || ''))
    || '';

  const approved = await runInTransactionOrFallback(async ({ db: txDb, session }) => {
    const row = await markPoApproved(txDb, po, approverSnap, null, session, approveCorrelationId);
    await insertEnsureCreateSoOutbox(
      txDb,
      {
        tenantId: String(row?.tenantId || po.tenantId || 'default'),
        poId: String(po.id),
        noPO: po.noPO ? String(po.noPO) : null,
        correlationId: approveCorrelationId || null,
      },
      session,
    );
    return row;
  });

  const tenantId = String(approved?.tenantId || po.tenantId || 'default');
  const drained = await drainEnsureCreateSo(db, {
    tenantId,
    poId: String(po.id),
    approverSnap,
  });

  if (!drained.ok) {
    const { jobId, reused } = await enqueueAndKickPoVendorSync(db, tenantId, {
      poId: String(approved?.id || po.id),
    });
    const row = await db.collection('customer_purchase_orders').findOne({ id: po.id });
    return {
      po: row || approved,
      vendorSynced: false,
      vendorSyncPending: false,
      vendorSyncError: drained.error,
      vendorSyncJobId: jobId,
      async: false,
      reused,
      error: drained.error,
      outboxId: drained.outboxId,
    };
  }

  const row = await db.collection('customer_purchase_orders').findOne({ id: po.id });
  if (drained.partialFailures?.length) {
    const { jobId } = await enqueueAndKickPoVendorSync(db, tenantId, {
      poId: String(row?.id || po.id),
    });
    return {
      po: row || approved,
      vendorSynced: Boolean(drained.vendorNoSO || drained.vendorSoId),
      vendorSyncPending: true,
      vendorNoSO: drained.vendorNoSO || row?.vendorNoSO,
      vendorSyncJobId: jobId,
      async: false,
      partialFailures: drained.partialFailures,
      outboxId: drained.outboxId,
    };
  }

  return {
    po: row || approved,
    vendorSynced: true,
    vendorSyncPending: false,
    vendorNoSO: drained.vendorNoSO || row?.vendorNoSO,
    vendorSoId: drained.vendorSoId || row?.vendorSoId,
    async: false,
    outboxId: drained.outboxId,
  };
}

/**
 * Retry CreateSO sync (P1 + H1.3). Drain outbox; job hanya jika drain gagal (recovery).
 */
async function syncApprovedPoToVendor(db: Db, po: Record<string, unknown>) {
  const tenantId = String(po.tenantId || 'default');
  const { drainEnsureCreateSo } = await import('@/lib/api/integration-outbox');
  const drained = await drainEnsureCreateSo(db, {
    tenantId,
    poId: String(po.id),
    approverSnap: po.approvedBy,
  });

  if (!drained.ok) {
    const { jobId, reused } = await enqueueAndKickPoVendorSync(db, tenantId, { poId: String(po.id) });
    const row = await db.collection('customer_purchase_orders').findOne({ id: po.id });
    const enriched = await enrichOnePo(db, row || po, { skipSalesBackfill: true });
    return {
      po: enriched,
      vendorSynced: false,
      vendorSyncPending: false,
      vendorSyncError: drained.error,
      vendorSyncJobId: jobId,
      async: false,
      reused,
      error: drained.error,
      outboxId: drained.outboxId,
    };
  }

  const row = await db.collection('customer_purchase_orders').findOne({ id: po.id });
  const enriched = await enrichOnePo(db, row || po, { skipSalesBackfill: true });
  if (drained.partialFailures?.length) {
    const { jobId } = await enqueueAndKickPoVendorSync(db, tenantId, { poId: String(po.id) });
    return {
      po: enriched,
      vendorSynced: Boolean(drained.vendorNoSO || drained.vendorSoId),
      vendorSyncPending: true,
      vendorNoSO: drained.vendorNoSO || enriched?.vendorNoSO,
      vendorSyncJobId: jobId,
      async: false,
      partialFailures: drained.partialFailures,
      outboxId: drained.outboxId,
    };
  }

  return {
    po: enriched,
    vendorSynced: true,
    vendorSyncPending: false,
    vendorNoSO: drained.vendorNoSO || enriched?.vendorNoSO,
    vendorSoId: drained.vendorSoId || enriched?.vendorSoId,
    async: false,
    outboxId: drained.outboxId,
  };
}

/** Ganti cache mentah `vendorAvailability` dengan tampilan siap pakai UI. */
function withVendorAvailabilityView<T extends Record<string, unknown>>(po: T, now = new Date()) {
  const { vendorAvailability: _raw, ...rest } = po;
  const view = buildPoAvailabilityView(po, now);
  return { ...rest, vendorAvailabilityView: view.applicable ? view : null };
}

async function mapListForResponse(
  db: Db,
  list: Record<string, unknown>[],
  { enrichSo }: { enrichSo: boolean },
) {
  const withPeople = await enrichPoPeople(db, list);
  const rows = enrichSo ? await enrichPoListWithSoCancelState(db, withPeople) : withPeople;
  const now = new Date();
  return (rows as Record<string, unknown>[]).map((row) => withVendorAvailabilityView(row, now));
}

export async function handleCustomerPo({
  db, route, method, path, body, url, auth, request,
}: HandlerContext): Promise<NextResponse | null> {
  const poBody = parseHandlerBody(body) as CustomerPoBody;
  const scopeOpts = { url, body: poBody, request };

  if (route === '/customer-purchase-orders' && method === 'GET') {
    const { denied, scopeAuth } = resolveOperationalScope(auth, { url, request });
    if (denied) return denied;
    const status = url.searchParams.get('status');
    const enrichSo = url.searchParams.get('enrichSo') === '1';
    let filter: Record<string, unknown> = status ? { status } : {};
    filter = withTenantFilter(scopeAuth, filter);
    filter = await applyCustomerPoSearch(db, scopeAuth, filter, parseCustomerPoSearch(url));
    const { pageMode, limit, cursor } = parseCursorPageParams(url.searchParams, { defaultLimit: 100, maxLimit: 300 });
    if (pageMode) {
      const listFilter = applyDescDateIdCursor(filter, cursor, 'tanggal');
      const rows = await db.collection('customer_purchase_orders')
        .find(listFilter)
        .sort({ tanggal: -1, id: -1 })
        .limit(limit + 1)
        .toArray();
      const { items, hasMore } = sliceCursorPage(rows, limit);
      const last = items[items.length - 1] as Record<string, unknown> | undefined;
      return ok({
        items: await mapListForResponse(db, items, { enrichSo }),
        hasMore,
        nextCursor: hasMore && last ? encodeCursor(last, 'tanggal') : null,
      });
    }
    const list = await db.collection('customer_purchase_orders')
      .find(filter)
      .sort({ tanggalKedatangan: -1, tanggal: -1 })
      .limit(300)
      .toArray();
    return ok(await mapListForResponse(db, list, { enrichSo }));
  }

  // POST /customer-purchase-orders/sync-pending — antrian kirim otomatis ke sales.app
  if (route === '/customer-purchase-orders/sync-pending' && method === 'POST') {
    const { denied, scopeAuth, tenantId } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;
    if (!tenantId) return err('Scope tidak valid', 400);

    const inline = url.searchParams.get('inline') === '1';
    if (inline) {
      // Escape hatch debug — dilarang di VPS agar UI/ops tidak menunggu push 45s.
      if (String(process.env.DEPLOYMENT_MODE || '').toLowerCase() === 'vps') {
        return err('inline sync-pending dinonaktifkan di VPS — gunakan job PO_VENDOR_SYNC', 400);
      }
      const result = await runPoVendorSyncPending(db, scopeAuth);
      return ok(result);
    }

    // Ops recovery bulk — bukan happy path approve/submit (P1).
    const { jobId, reused } = await enqueueAndKickPoVendorSync(db, tenantId);
    return ok({
      jobId,
      async: true,
      status: reused ? 'RUNNING' : 'PENDING',
      reused,
      message: 'Recovery: mengulang kirim PO yang gagal/pending',
    }, 202);
  }

  if (route === '/customer-purchase-orders' && method === 'POST') {
    const deniedRole = requireRole(auth, PO_CREATE_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;
    if (!poBody.items?.length) return err('Minimal satu item');

    const tenantId = tenantIdForWrite(scopeAuth, poBody);

    let vendorReturnForPo: VendorReturnDoc | null = null;
    if (poBody.vendorReturnId) {
      vendorReturnForPo = await db.collection(VENDOR_RETURNS_COLLECTION).findOne(
        withTenantFilter(scopeAuth, { id: poBody.vendorReturnId }),
      ) as VendorReturnDoc | null;
      const ineligible = assertVendorReturnReplacementEligible(vendorReturnForPo);
      if (ineligible) return err(ineligible, 400);
    }

    const now = new Date();
    const arrival = await resolveTanggalKedatanganForWrite(db, {
      productionPlanId: poBody.productionPlanId,
      raw: poBody.tanggalKedatangan || poBody.tanggal || now,
    });
    if (!arrival.ok) return err(arrival.error, 400);
    const tanggalKedatangan = arrival.date;
    const locked = await guardPosting(db, scopeAuth, poBody, tanggalKedatangan);
    if (locked) return locked;

    const manualNoPO = String(poBody.noPO || '').trim();
    if (manualNoPO) {
      const taken = await db.collection('customer_purchase_orders').findOne(
        { tenantId, noPO: manualNoPO },
        { projection: { id: 1 } },
      );
      if (taken) return err(`No. PO ${manualNoPO} sudah dipakai`, 409);
    }

    const poItems = await mapPoItems(db, tenantId, poBody.items);
    const doc = {
      id: uuidv4(),
      tenantId,
      noPO: manualNoPO,
      tanggal: now,
      tanggalKedatangan,
      status: 'DRAFT',
      items: poItems,
      estimasiTotal: sumPoEstimasi(poItems),
      catatan: poBody.catatan || '',
      paymentTerms: poBody.paymentTerms || 'KREDIT',
      ...vendorPoWriteFields({
        maintenanceRequestId: poBody.maintenanceRequestId || null,
        assetId: poBody.assetId || null,
        vendorReturnId: poBody.vendorReturnId || null,
      }),
      createdBy: await actorSnapshot(db, auth),
      createdAt: now,
      updatedAt: now,
    };
    try {
    await insertWithAudit({
      collection: 'customer_purchase_orders',
      doc,
      before: async ({ db: txDb, session }) => {
        if (!manualNoPO) doc.noPO = await nextDocNumber(txDb, tenantId, 'CPO', 'CPO', session);
        if (vendorReturnForPo) {
          await txDb.collection(VENDOR_RETURNS_COLLECTION).updateOne(
            { id: vendorReturnForPo.id },
            { $set: { replacementCpoId: doc.id, replacementCpoNo: doc.noPO, replacementCpoAt: now } },
            txOpts(session),
          );
        }
      },
      audit: () => ({
        tenantId,
        action: 'CUSTOMER_PO_CREATE',
        entityType: 'customer_purchase_order',
        entityId: doc.id,
        summary: `PO ${doc.noPO} dibuat (${poItems.length} item)`,
        userId: auth?.userId,
        userName: auth?.name || auth?.email,
      }),
    });
    } catch (e) {
      if ((e as { code?: number } | null)?.code === 11000) return err(`No. PO ${doc.noPO} sudah dipakai`, 409);
      throw e;
    }
    const noPO = doc.noPO;

    if (poBody.maintenanceRequestId) {
      const wr = await loadWrById(db, scopeAuth, String(poBody.maintenanceRequestId));
      const block = assertWrResolvable(wr, 'PO');
      if (!block && wr && !wr.linkedPoId) {
        await applyWrResolutionLink(db, wr, {
          resolutionType: 'PO',
          linkedPoId: doc.id,
          linkedPoNo: noPO,
        });
      }
    }

    return ok(clean(doc));
  }

  // GET /customer-purchase-orders/:id — detail (deep-link highlight dari Food Production)
  if (path[0] === 'customer-purchase-orders' && path.length === 2 && method === 'GET') {
    const { denied, scopeAuth } = resolveOperationalScope(auth, { url, request });
    if (denied) return denied;
    const po = await db.collection('customer_purchase_orders').findOne(
      withTenantFilter(scopeAuth, { id: path[1] }),
    );
    if (!po) return err('PO tidak ditemukan', 404);
    return ok(clean(withVendorAvailabilityView(await enrichOnePo(db, po as JsonObject) as JsonObject)));
  }

  // GET /customer-purchase-orders/:id/vendor-availability[?refresh=1] — status item di vendor
  if (
    path[0] === 'customer-purchase-orders'
    && path.length === 3
    && path[2] === 'vendor-availability'
    && method === 'GET'
  ) {
    const { denied, scopeAuth } = resolveOperationalScope(auth, { url, request });
    if (denied) return denied;
    const po = await db.collection('customer_purchase_orders').findOne(
      withTenantFilter(scopeAuth, { id: path[1] }),
    ) as JsonObject | null;
    if (!po) return err('PO tidak ditemukan', 404);
    const force = url.searchParams.get('refresh') === '1';
    if (force) {
      const deniedRole = requireRole(auth, PO_CREATE_ROLES);
      if (deniedRole) return deniedRole;
    }
    const result = await refreshPoVendorAvailability(db, po, { force });
    return ok({
      poId: po.id,
      refreshed: result.refreshed,
      skipped: result.skipped ?? null,
      view: buildPoAvailabilityView(result.po),
    });
  }

  // PUT /customer-purchase-orders/:id — edit PO (draft/pending/rejected ATAU post-approve in-place)
  // Edit post-approve: noPO tetap; full rewrite items; cancel SO + CreateSO revision bila sudah sync vendor.
  if (path[0] === 'customer-purchase-orders' && path.length === 2 && method === 'PUT') {
    const deniedRole = requireRole(auth, PO_EDIT_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);
    if (!canEditPo(scopeAuth!, po as JsonObject)) {
      return err('PO tidak bisa diedit pada status ini atau role tidak diizinkan', 403);
    }
    if (!poBody.items?.length) return err('Minimal satu item');

    const status = String(po.status || '');
    const postApprovedEdit = isPostApprovedPoEditStatus(status);
    if (postApprovedEdit && poHasReceivedQty(po as JsonObject)) {
      return err('PO sudah ada penerimaan barang — tidak bisa diedit. Batalkan/revisi lewat alur yang sesuai.', 400);
    }

    const editReason = String(poBody.editReason || '').trim();
    if (postApprovedEdit && editReason.length < 3) {
      return err('Alasan edit wajib diisi (minimal 3 karakter) untuk PO yang sudah disetujui', 400);
    }

    const locked = await guardPosting(db, scopeAuth, poBody, po.tanggal || po.tanggalKedatangan);
    if (locked) return locked;

    const tenantId = po.tenantId || 'default';
    const now = new Date();
    const arrival = await resolveTanggalKedatanganForWrite(db, {
      productionPlanId: po.productionPlanId,
      raw: poBody.tanggalKedatangan,
      existing: po.tanggalKedatangan,
    });
    if (!arrival.ok) return err(arrival.error, 400);
    const tanggalKedatangan = arrival.date;

    const editor = await actorSnapshot(db, scopeAuth);
    const poItems = await mapPoItems(db, tenantId, poBody.items);
    if (!poItems.length) return err('Minimal satu item valid');
    for (const it of poItems) {
      const qty = parseFloat(String(it.qty));
      if (!qty || qty <= 0) {
        return err(`Qty harus lebih dari 0 untuk "${it.nama || it.kode || 'item'}"`, 400);
      }
    }

    if (postApprovedEdit) {
      const validation = await validatePoForApproval(db, String(tenantId), poItems as JsonObject[]);
      if (validation.error) return err(validation.error, 400);
    }

    const nextRevision = postApprovedEdit
      ? Math.max(1, (Math.floor(Number(po.editRevision) || 0) + 1))
      : Math.max(0, Math.floor(Number(po.editRevision) || 0));

    // Cancel SO dulu (sebelum rewrite items) agar gagal cancel tidak meninggalkan items baru + SO lama.
    if (postApprovedEdit) {
      const hadVendorSo = poHasVendorSoNumbers(po as JsonObject)
        || (Array.isArray(po.vendorSubmissions) && po.vendorSubmissions.length > 0);
      if (hadVendorSo) {
        const cancelled = await cancelVendorSoForPoEdit(db, po as Record<string, unknown>, {
          editRevision: nextRevision,
          editReason,
        });
        if (!cancelled.ok) {
          return err(cancelled.error || 'Gagal batalkan SO vendor', 400);
        }
      }
    }

    const patch: Record<string, unknown> = {
      items: poItems,
      estimasiTotal: sumPoEstimasi(poItems),
      catatan: poBody.catatan ?? po.catatan ?? '',
      tanggalKedatangan,
      updatedAt: now,
      lastEditedBy: editor,
      lastEditedAt: now,
    };
    if (poBody.paymentTerms != null) {
      patch.paymentTerms = poBody.paymentTerms;
    }
    if (postApprovedEdit) {
      patch.editReason = editReason;
      patch.editRevision = nextRevision;
    }

    await db.collection('customer_purchase_orders').updateOne({ id: po.id }, { $set: patch });

    let vendorResync: Awaited<ReturnType<typeof resyncVendorSoAfterPoEdit>> | null = null;
    if (postApprovedEdit) {
      const updatedForSync = await db.collection('customer_purchase_orders').findOne({ id: po.id });
      vendorResync = await resyncVendorSoAfterPoEdit(db, {
        ...(updatedForSync || po),
        ...patch,
        // submissions lama sudah di-cancel; jangan kirim lagi untuk cancel
        vendorSubmissions: [],
        vendorSoId: null,
        vendorNoSO: null,
      } as Record<string, unknown>, {
        editRevision: nextRevision,
        editReason,
        preserveStatus: status,
      });

      await writeAuditLog(db, {
        tenantId: String(tenantId),
        action: 'CUSTOMER_PO_EDIT',
        entityType: 'customer_purchase_order',
        entityId: String(po.id),
        summary: `Edit PO ${po.noPO || po.id} (rev ${nextRevision}): ${editReason}`,
        userId: scopeAuth!.userId,
        userName: scopeAuth!.name || scopeAuth!.email || 'System',
        metadata: {
          noPO: po.noPO,
          editRevision: nextRevision,
          status,
          itemCount: poItems.length,
          vendorSynced: vendorResync?.vendorSynced ?? null,
          vendorSyncError: vendorResync?.vendorSyncError ?? null,
        },
      });
    }

    const updated = await db.collection('customer_purchase_orders').findOne({ id: po.id });
    const enriched = await enrichOnePo(db, updated);
    return ok(clean({
      ...enriched,
      ...(vendorResync
        ? {
            vendorSynced: vendorResync.vendorSynced,
            vendorSyncPending: vendorResync.vendorSyncPending,
            vendorSyncError: vendorResync.vendorSyncError,
            vendorSyncJobId: vendorResync.vendorSyncJobId || null,
          }
        : {}),
    }));
  }

  // DELETE /customer-purchase-orders/:id — hapus permanen hanya DRAFT
  if (path[0] === 'customer-purchase-orders' && path.length === 2 && method === 'DELETE') {
    const deniedRole = requireRole(auth, PO_EDIT_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);
    if (String(po.status || '') !== 'DRAFT') {
      return err('Hanya PO DRAFT yang bisa dihapus', 400);
    }
    if (!canEditPo(scopeAuth!, po)) {
      return err('Tidak diizinkan menghapus PO ini', 403);
    }

    await db.collection('customer_purchase_orders').deleteOne({ id: po.id });
    await invalidateDashboardSnapshot(db, String(po.tenantId || 'default'));
    return ok({ deleted: true, id: po.id, noPO: po.noPO || null });
  }

  // POST /customer-purchase-orders/:id/request-approval — Supervisor ajukan ke Admin
  if (path[0] === 'customer-purchase-orders' && path[2] === 'request-approval' && method === 'POST') {
    const deniedRole = requireRole(auth, PO_REQUEST_APPROVAL_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);
    if (!canRequestApprovalPoStatus(String(po.status || ''))) {
      return err('Hanya PO DRAFT atau REJECTED yang bisa diajukan', 400);
    }
    if (!po.items?.length) return err('PO kosong', 400);
    const locked = await guardPosting(db, scopeAuth, poBody, po.tanggal || po.tanggalKedatangan);
    if (locked) return locked;
    if (
      scopeAuth!.role === 'GUDANG'
      && po.createdBy?.userId !== scopeAuth!.userId
      && !scopeAuth!.isMaster
    ) {
      return err('Hanya pembuat PO yang bisa mengajukan', 403);
    }

    const now = new Date();
    const submitter = await actorSnapshot(db, auth);
    const approvalPatch: Record<string, unknown> = {
      status: 'PENDING_APPROVAL',
      requestedAt: now,
      updatedAt: now,
      requestedBy: submitter,
      rejectReason: null,
      rejectedBy: null,
      rejectedAt: null,
    };
    const estimasiBiayaPorsi = await planCostEstimateForCpo(db, scopeAuth, po.productionPlanId);
    if (estimasiBiayaPorsi) approvalPatch.estimasiBiayaPorsi = estimasiBiayaPorsi;
    if (!po.createdBy?.userId) {
      approvalPatch.createdBy = submitter;
    } else if (!po.createdBy?.userName) {
      const createdBy = asObject(po.createdBy);
      approvalPatch.createdBy = await actorSnapshot(db, {
        userId: String(createdBy.userId || ''),
        name: String(createdBy.userName || createdBy.name || ''),
        email: String(createdBy.email || ''),
        role: String(createdBy.role || ''),
      });
    }

    const casRes = await db.collection('customer_purchase_orders').updateOne(
      casStatusFilter(po),
      { $set: approvalPatch },
    );
    if (casRes.matchedCount === 0) return casConflict();
    const updated = await db.collection('customer_purchase_orders').findOne({ id: po.id });
    await notifyPoApprovalRequested(db, updated as JsonObject | null, submitter);
    return ok(await enrichOnePo(db, updated, { skipSalesBackfill: true }));
  }

  // POST /customer-purchase-orders/:id/approve — Admin setujui + sync CreateSO (P1 Category A)
  if (path[0] === 'customer-purchase-orders' && path[2] === 'approve' && method === 'POST') {
    const deniedRole = requireRole(auth, PO_APPROVE_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;
    const locked = await guardPosting(db, scopeAuth, body as Record<string, unknown>);
    if (locked) return locked;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);
    if (po.status === 'APPROVED' && (po.vendorSyncPending || po.vendorSyncError || !poHasVendorSoNumbers(po as JsonObject))) {
      const retried = await syncApprovedPoToVendor(db, po as Record<string, unknown>);
      return ok({ ...retried, retried: true });
    }
    if (po.status !== 'PENDING_APPROVAL') return err('Status harus PENDING_APPROVAL', 400);

    const approverSnap = await actorSnapshot(db, auth);
    const result = await approvePoAndSyncVendor(db, po as Record<string, unknown>, approverSnap);
    if ('error' in result && result.error && !('po' in result && result.po)) {
      return err(result.error, result.status || 400);
    }

    if (result.po && String((result.po as JsonObject).status || '') === 'APPROVED') {
      await notifyPoApproved(db, result.po as JsonObject, approverSnap, {
        vendorSynced: result.vendorSynced,
        vendorSyncPending: result.vendorSyncPending,
        vendorSyncError: 'vendorSyncError' in result ? result.vendorSyncError : null,
      });
    }
    const enriched = await enrichOnePo(db, result.po, { skipSalesBackfill: true });
    await invalidateDashboardSnapshot(db, String(po.tenantId || 'default'));
    // P1: sync CreateSO — 200 + SUCCESS|FAILED flags (bukan PENDING happy path).
    return ok({
      ...enriched,
      vendorSynced: result.vendorSynced,
      vendorSyncPending: result.vendorSyncPending,
      vendorSyncJobId: 'vendorSyncJobId' in result ? result.vendorSyncJobId : null,
      vendorSyncError: ('vendorSyncError' in result ? result.vendorSyncError : null)
        || ('error' in result && result.vendorSynced === false ? result.error : null),
      vendorNoSO: 'vendorNoSO' in result ? result.vendorNoSO : enriched?.vendorNoSO,
      async: false,
    });
  }

  // POST /customer-purchase-orders/:id/sync-so-lines — tarik cancel baris SO dari sales.app
  if (path[0] === 'customer-purchase-orders' && path[2] === 'sync-so-lines' && method === 'POST') {
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);
    if (!String(po.noPO || '')) return err('PO tanpa noPO', 400);

    let working = po as JsonObject;
    if (!poHasVendorSoNumbers(working)) {
      const backfill = await backfillPoVendorSoFromSales(db, working);
      if (backfill.updated) {
        working = await db.collection('customer_purchase_orders').findOne({ id: po.id }) as JsonObject;
      } else if (backfill.error && !poHasVendorSoNumbers(working)) {
        return err(`Gagal ambil nomor SO: ${backfill.error}`, 502);
      }
    }

    let result = await pullSoCancelStateForPo(db, working);
    if (result.conflict) {
      working = await db.collection('customer_purchase_orders').findOne({ id: po.id }) as JsonObject;
      result = await pullSoCancelStateForPo(db, working);
      if (result.conflict) return err('PO sedang diperbarui proses lain — coba sinkron lagi sebentar lagi', 409);
    }
    const updated = result.updated
      ? await db.collection('customer_purchase_orders').findOne({ id: po.id })
      : po;
    if (result.error && !result.updated) {
      return err(`Gagal sync SO: ${result.error}`, 502);
    }
    return ok({
      ...(await enrichOnePo(db, updated)),
      synced: result.updated,
      message: result.updated ? 'Baris PO diselaraskan dengan SO sales.app' : 'Sudah selaras dengan SO sales.app',
    });
  }

  // POST /customer-purchase-orders/:id/sync-vendor — sync ulang CreateSO (recovery manual)
  if (path[0] === 'customer-purchase-orders' && path[2] === 'sync-vendor' && path.length === 3 && method === 'POST') {
    const deniedRole = requireRole(auth, PO_APPROVE_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);
    // PARTIAL_CANCELLED: boleh retry vendor yang masih FAILED (vendor lain bisa sudah SYNCED).
    if (!['APPROVED', 'SUBMITTED', 'PARTIAL_CANCELLED'].includes(String(po.status))) {
      return err('Hanya PO berstatus APPROVED/SUBMITTED/PARTIAL_CANCELLED yang bisa dikirim ulang ke vendor', 400);
    }

    const synced = await syncApprovedPoToVendor(db, po as Record<string, unknown>);
    return ok({
      ...synced,
      message: synced.vendorSynced
        ? 'Berhasil kirim ke vendor'
        : (synced.vendorSyncError || 'Kirim ke vendor gagal — coba lagi'),
    });
  }

  // POST /customer-purchase-orders/:id/sync-vendor/:vendorTenantId — sync retry satu vendor (P1)
  if (path[0] === 'customer-purchase-orders' && path[2] === 'sync-vendor' && path.length === 4 && method === 'POST') {
    const deniedRole = requireRole(auth, PO_APPROVE_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);
    if (!['APPROVED', 'SUBMITTED', 'PARTIAL_CANCELLED'].includes(String(po.status))) {
      return err('Retry vendor hanya untuk PO APPROVED/SUBMITTED/PARTIAL_CANCELLED', 400);
    }

    const vendorTenantId = String(path[3] || '').trim();
    if (!vendorTenantId) return err('vendorTenantId wajib', 400);

    const { retryVendorSyncForSingleVendor } = await import('@/lib/api/customer-po-vendor-retry');
    const retried = await retryVendorSyncForSingleVendor(
      db,
      po as Record<string, unknown>,
      vendorTenantId,
    );
    if (retried.error && !retried.po) {
      const tenantId = String(po.tenantId || 'default');
      const { jobId } = await enqueueAndKickPoVendorSync(db, tenantId, {
        poId: String(po.id),
        vendorTenantId,
      });
      const row = await db.collection('customer_purchase_orders').findOne({ id: po.id });
      const enriched = await enrichOnePo(db, row || po, { skipSalesBackfill: true });
      return ok({
        ...enriched,
        vendorSynced: false,
        vendorSyncPending: false,
        vendorSyncError: retried.error,
        vendorSyncJobId: jobId,
        async: false,
        message: `Gagal kirim ke vendor ${vendorTenantId}`,
      });
    }

    const enriched = await enrichOnePo(db, retried.po || po, { skipSalesBackfill: true });
    return ok({
      ...enriched,
      vendorSynced: !!retried.vendorSynced,
      vendorSyncPending: false,
      vendorSyncError: retried.vendorSynced ? null : (retried.error || null),
      vendorNoSO: enriched?.vendorNoSO,
      async: false,
      message: retried.vendorSynced
        ? `Vendor ${vendorTenantId} tersinkron`
        : 'Masih ada vendor lain yang gagal',
    });
  }

  // POST /customer-purchase-orders/:id/revise — buat DRAFT baru (noPO baru) dari PO dibatalkan
  if (path[0] === 'customer-purchase-orders' && path[2] === 'revise' && method === 'POST') {
    const deniedRole = requireRole(auth, PO_CREATE_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const source = await db.collection('customer_purchase_orders').findOne(
      withTenantFilter(scopeAuth, { id: path[1] }),
    );
    if (!source) return err('PO tidak ditemukan', 404);
    const sourceStatus = String(source.status || '');
    if (!canReviseCancelledPoStatus(sourceStatus)) {
      return err(`Hanya PO CANCELLED / PARTIAL_CANCELLED yang bisa direvisi (status: ${sourceStatus})`, 400);
    }
    if (source.supersededByPoId) {
      return err(
        `PO sudah digantikan oleh ${source.supersededByNoPO || source.supersededByPoId} — buka dokumen tersebut`,
        409,
      );
    }

    const itemPayloads = buildRevisedPoItemPayloads(Array.isArray(source.items) ? source.items : []);
    if (!itemPayloads.length) return err('PO sumber tidak punya item yang bisa disalin', 400);

    const tenantId = String(source.tenantId || tenantIdForWrite(scopeAuth, poBody) || 'default');
    const now = new Date();
    const lineagePreview = foodProductionLineageFromPo(source as {
      purchaseRequirementId?: unknown;
      purchaseRequirementNo?: unknown;
      materialRequirementId?: unknown;
      productionPlanId?: unknown;
      maintenanceRequestId?: unknown;
      assetId?: unknown;
    });
    const arrival = await resolveTanggalKedatanganForWrite(db, {
      productionPlanId: lineagePreview.productionPlanId || source.productionPlanId,
      raw: source.tanggalKedatangan,
      existing: source.tanggalKedatangan || now,
    });
    if (!arrival.ok) return err(arrival.error, 400);
    const locked = await guardPosting(db, scopeAuth, poBody, arrival.date);
    if (locked) return locked;

    const { runInTransactionOrFallback, txOpts } = await import('@/lib/api/transaction');
    const creator = await actorSnapshot(db, auth);
    const sourceNoPO = String(source.noPO || '');

    let created: JsonObject;
    try {
      created = await runInTransactionOrFallback(async ({ db: txDb, session }) => {
        const noPO = await nextDocNumber(txDb, tenantId, 'CPO', 'CPO', session);
        const poItems = await mapPoItems(txDb, tenantId, itemPayloads);
        const lineage = foodProductionLineageFromPo(source as {
          purchaseRequirementId?: unknown;
          purchaseRequirementNo?: unknown;
          materialRequirementId?: unknown;
          productionPlanId?: unknown;
          maintenanceRequestId?: unknown;
          assetId?: unknown;
        });
        const doc = {
          id: uuidv4(),
          tenantId,
          noPO,
          tanggal: now,
          tanggalKedatangan: arrival.date,
          status: 'DRAFT',
          items: poItems,
          estimasiTotal: sumPoEstimasi(poItems),
          catatan: buildReviseCatatan(sourceNoPO, String(source.catatan || '')),
          paymentTerms: source.paymentTerms || 'KREDIT',
          ...vendorPoWriteFields(lineage),
          revisedFromPoId: source.id,
          revisedFromNoPO: sourceNoPO || null,
          createdBy: creator,
          createdAt: now,
          updatedAt: now,
        };
        await txDb.collection('customer_purchase_orders').insertOne(doc, txOpts(session));
        await txDb.collection('customer_purchase_orders').updateOne(
          { id: source.id },
          {
            $set: {
              supersededByPoId: doc.id,
              supersededByNoPO: noPO,
              supersededAt: now,
              updatedAt: now,
            },
          },
          txOpts(session),
        );
        // Food Production: arahkan PR.draftCpo* ke draft baru agar Rencana Produksi tidak stuck di PO lama.
        const prId = String(source.purchaseRequirementId || '').trim();
        if (prId) {
          await txDb.collection(PURCHASE_REQUIREMENTS_COLLECTION).updateOne(
            {
              id: prId,
              tenantId,
              draftCpoId: source.id,
            },
            {
              $set: {
                draftCpoId: doc.id,
                draftCpoNo: noPO,
                updatedAt: now,
              },
            },
            txOpts(session),
          );
        }
        return doc as JsonObject;
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return err(msg || 'Gagal membuat revisi PO', 400);
    }

    await invalidateDashboardSnapshot(db, tenantId);
    return ok({
      ...(await enrichOnePo(db, created)),
      revisedFromPoId: source.id,
      revisedFromNoPO: sourceNoPO || null,
      message: `Draft ${created.noPO} dibuat dari ${sourceNoPO || source.id}`,
    });
  }

  // POST /customer-purchase-orders/:id/vendor-lines/:lineId/decision — terima/tolak barang tambahan vendor
  if (path[0] === 'customer-purchase-orders' && path[2] === 'vendor-lines' && path[4] === 'decision' && method === 'POST') {
    const deniedRole = requireRole(auth, PO_APPROVE_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;
    const decision = String(poBody.decision || '').toUpperCase();
    if (decision !== 'ACCEPTED' && decision !== 'REJECTED') return err('decision harus ACCEPTED atau REJECTED', 400);
    const po = await db.collection('customer_purchase_orders').findOne(
      withTenantFilter(scopeAuth, { id: path[1] }),
      { projection: { tenantId: 1 } },
    );
    if (!po) return err('PO tidak ditemukan', 404);
    const tenantId = String(po.tenantId || 'default');
    const actor = await actorSnapshot(db, auth);
    const { decideVendorLine } = await import('@/lib/api/cpo-vendor-line-acceptance');
    const result = await decideVendorLine(db, {
      tenantId,
      poId: path[1],
      lineId: String(path[3] || ''),
      decision,
      reason: typeof poBody.reason === 'string' ? poBody.reason : undefined,
      actor: { userId: actor.userId, userName: actor.userName, role: actor.role },
    });
    if (!result.ok) return err(result.error, result.status);
    await invalidateDashboardSnapshot(db, tenantId);
    const updated = await db.collection('customer_purchase_orders').findOne({ id: path[1], tenantId });
    return ok(await enrichOnePo(db, updated as JsonObject));
  }

  // POST /customer-purchase-orders/:id/short-close — tutup sisa backorder (SUPERVISOR+, alasan wajib, audit)
  if (path[0] === 'customer-purchase-orders' && path[2] === 'short-close' && method === 'POST') {
    const deniedRole = requireRole(auth, PO_EDIT_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;
    const locked = await guardPosting(db, scopeAuth, poBody);
    if (locked) return locked;
    const po = await db.collection('customer_purchase_orders').findOne(
      withTenantFilter(scopeAuth, { id: path[1] }),
      { projection: { tenantId: 1 } },
    );
    if (!po) return err('PO tidak ditemukan', 404);
    const { shortClosePoRemaining } = await import('@/lib/api/cpo-short-close');
    const { runInTransactionOrFallback } = await import('@/lib/api/transaction');
    const tenantId = String(po.tenantId || 'default');
    const result = await runInTransactionOrFallback(({ db: txDb, session }) => shortClosePoRemaining(txDb, session, {
      tenantId,
      poId: path[1],
      reason: String(poBody.reason || ''),
      actor: {
        userId: auth!.userId,
        userName: auth!.name || auth!.email || 'System',
        role: auth!.isMaster ? 'MASTER' : auth!.role,
      },
    }));
    if (!result.ok) return err(result.error, result.status);
    await invalidateDashboardSnapshot(db, tenantId);
    // Sisa kirim ulang tolakan GRN yang ditutup → tutup hak kirim ulang di SO vendor (gagal → job pemulihan).
    let resendCancelPush: { pushed: number; failed: number } | null = null;
    if (result.resendCancel.length) {
      const { pushResendCancelAfterCommit } = await import('@/lib/api/resend-cancel-push');
      resendCancelPush = await pushResendCancelAfterCommit(db, tenantId, path[1]).catch(() => ({ pushed: 0, failed: 1 }));
    }
    const updated = await db.collection('customer_purchase_orders').findOne({ id: path[1], tenantId });
    return ok({ ...(await enrichOnePo(db, updated as JsonObject)), shortClose: result, resendCancelPush });
  }

  // POST /customer-purchase-orders/:id/cancel — TX CANCELLED + ENSURE_PUSH_CANCEL_SO (W1-2)
  if (path[0] === 'customer-purchase-orders' && path[2] === 'cancel' && method === 'POST') {
    const deniedRole = requireRole(auth, PO_EDIT_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);
    const status = String(po.status || '');
    if (['CANCELLED', 'REJECTED', 'RECEIVED', 'INVOICED'].includes(status)) {
      return err(`PO status ${status} tidak bisa dibatalkan`, 400);
    }
    const anyReceived = (po.items || []).some((it: { qtyReceived?: number }) => (it.qtyReceived || 0) > 0);
    if (anyReceived) return err('PO sudah ada penerimaan barang, tidak bisa dibatalkan', 400);
    // Vendor sudah mengirim (mis. semua barang ditolak saat GRN): SO vendor tidak bisa dibatalkan lagi —
    // pakai "Tutup sisa PO", yang juga menutup hak kirim ulang barang tolakan di vendor.
    const anyShipped = (po.items || []).some((it: { qtyShipped?: number }) => (it.qtyShipped || 0) > 0);
    if (anyShipped) {
      return err('Vendor sudah mengirim barang untuk PO ini — gunakan "Tutup sisa PO" (bukan batal) agar vendor ikut diberi tahu', 400);
    }

    const now = new Date();
    const canceller = await actorSnapshot(db, auth);
    const reason = String(poBody.reason || 'Dibatalkan customer');
    const needsPeerPush = ['SUBMITTED', 'CONFIRMED', 'APPROVED', 'PARTIAL_CANCELLED'].includes(status);
    const tenantId = String(po.tenantId || 'default');

    const { runInTransactionOrFallback, txOpts } = await import('@/lib/api/transaction');
    const { insertEnsurePushCancelSoOutbox } = await import('@/lib/api/integration-outbox');

    const { integrationCorrelationId } = await import('@/lib/api/integration-common');
    const cancelCorrelationId = String(po.correlationId || '').trim()
      || integrationCorrelationId(String(po.id || ''), String(po.noPO || ''))
      || '';

    try {
      await runInTransactionOrFallback(async ({ db: txDb, session }) => {
        const casRes = await txDb.collection('customer_purchase_orders').updateOne(
          casStatusFilter(po),
          {
            $set: {
              status: 'CANCELLED',
              cancelledBy: canceller,
              cancelledAt: now,
              cancelReason: reason,
              updatedAt: now,
              ...(cancelCorrelationId ? { correlationId: cancelCorrelationId } : {}),
            },
          },
          txOpts(session),
        );
        if (casRes.matchedCount === 0) throw new CasConflictError();
        if (needsPeerPush) {
          await insertEnsurePushCancelSoOutbox(
            txDb,
            {
              tenantId,
              poId: String(po.id),
              noPO: po.noPO ? String(po.noPO) : null,
              reason,
              correlationId: cancelCorrelationId || null,
            },
            session,
          );
        }
      });
    } catch (e) {
      if (isCasConflict(e)) return casConflict(e.message);
      throw e;
    }

    let salesNotify: Record<string, unknown> | null = null;
    let cancelPushJobId: string | undefined;
    let cancelPushError: string | undefined;
    if (needsPeerPush) {
      const orch = await orchestrateEnsurePushCancelSoAfterCommit(db, {
        tenantId,
        poId: String(po.id),
        reason,
      });
      salesNotify = (orch.salesNotify as Record<string, unknown> | undefined) || null;
      cancelPushJobId = orch.jobId;
      cancelPushError = orch.error;
    }

    const updated = await db.collection('customer_purchase_orders').findOne({ id: po.id });
    await invalidateDashboardSnapshot(db, tenantId);
    return ok({
      ...(await enrichOnePo(db, updated)),
      salesNotify,
      cancelPushJobId: cancelPushJobId || null,
      cancelPushError: cancelPushError || null,
    });
  }

  // POST /customer-purchase-orders/:id/reject — Admin tolak pengajuan
  if (path[0] === 'customer-purchase-orders' && path[2] === 'reject' && method === 'POST') {
    const deniedRole = requireRole(auth, PO_APPROVE_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);
    if (po.status !== 'PENDING_APPROVAL') return err('Status harus PENDING_APPROVAL', 400);

    const now = new Date();
    const rejector = await actorSnapshot(db, auth);
    const casRes = await db.collection('customer_purchase_orders').updateOne(
      casStatusFilter(po),
      {
        $set: {
          status: 'REJECTED',
          rejectedBy: rejector,
          rejectedAt: now,
          rejectReason: poBody.reason || 'Ditolak admin',
          updatedAt: now,
        },
      },
    );
    if (casRes.matchedCount === 0) return casConflict();
    const updated = await db.collection('customer_purchase_orders').findOne({ id: po.id });
    await notifyPoRejected(db, updated as JsonObject | null, rejector, String(poBody.reason || 'Ditolak admin'));
    return ok(await enrichOnePo(db, updated, { skipSalesBackfill: true }));
  }

  // POST /customer-purchase-orders/:id/submit — Admin kirim langsung (tanpa approval)
  if (path[0] === 'customer-purchase-orders' && path[2] === 'submit' && method === 'POST') {
    const deniedRole = requireRole(auth, PO_DIRECT_SUBMIT_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, scopeOpts);
    if (denied) return denied;

    const po = await db.collection('customer_purchase_orders').findOne(withTenantFilter(scopeAuth, { id: path[1] }));
    if (!po) return err('PO tidak ditemukan', 404);

    if (po.status === 'APPROVED' && (po.vendorSyncPending || po.vendorSyncError || !poHasVendorSoNumbers(po as JsonObject))) {
      const retried = await syncApprovedPoToVendor(db, po as Record<string, unknown>);
      return ok({
        ...retried,
        retried: true,
        message: retried.vendorSynced
          ? 'Berhasil kirim ke vendor'
          : (retried.vendorSyncError || 'Kirim ke vendor gagal — coba lagi'),
      });
    }

    if (po.status !== 'DRAFT') return err('PO sudah dikirim atau sedang menunggu approval', 400);

    const locked = await guardPosting(db, scopeAuth, poBody, po.tanggal || po.tanggalKedatangan);
    if (locked) return locked;

    const estimasiBiayaPorsi = await planCostEstimateForCpo(db, scopeAuth, po.productionPlanId);
    if (estimasiBiayaPorsi) {
      await db.collection('customer_purchase_orders').updateOne(
        { id: po.id, tenantId: po.tenantId, status: 'DRAFT' },
        { $set: { estimasiBiayaPorsi } },
      );
      po.estimasiBiayaPorsi = estimasiBiayaPorsi;
    }

    const result = await approvePoAndSyncVendor(
      db,
      po as Record<string, unknown>,
      await actorSnapshot(db, auth),
    );
    if ('error' in result && result.error && !('po' in result && result.po)) {
      return err(result.error, result.status || 400);
    }

    const enriched = await enrichOnePo(db, result.po, { skipSalesBackfill: true });
    return ok({
      ...enriched,
      vendorSynced: result.vendorSynced,
      vendorSyncPending: result.vendorSyncPending,
      vendorSyncJobId: 'vendorSyncJobId' in result ? result.vendorSyncJobId : null,
      vendorSyncError: ('vendorSyncError' in result ? result.vendorSyncError : null)
        || ('error' in result && result.vendorSynced === false ? result.error : null),
      vendorNoSO: 'vendorNoSO' in result ? result.vendorNoSO : enriched?.vendorNoSO,
      async: false,
    });
  }

  return null;
}
