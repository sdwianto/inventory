import type { Db } from 'mongodb';
// Hutang ke vendor (sales.app) — review, approve, laporan pengadaan.

import type { NextResponse } from 'next/server';
import { after } from 'next/server';
import { v4 as uuidv4 } from 'uuid';
import { ok, err, clean, connectToMongo } from '@/lib/api/db';
import { requireRole } from '@/lib/api/require-auth';
import { resolveOperationalScope, withTenantFilter } from '@/lib/api/tenant-master';
import { docIdFilter } from '@/lib/api/doc-filter';
import { stampTenantId } from '@/lib/api/tenant-operational';
import { guardPosting } from '@/lib/api/period-lock';
import { enrichHutangDetail, assertCanApproveInvoice, actorSnapshot, parseKnowingSignature } from '@/lib/api/hutang-approval';
import {
  resolveHutangVariance,
  buildLineVarianceByUom,
  resolveSoSnapshotForPo,
  findPoForHutang,
  poItemsForHutang,
} from '@/lib/api/hutang-variance-enrich';
import { buildHutangDetailEnrichment } from '@/lib/api/hutang-detail-enrich';
import { backfillLegacyVendorInvoices } from '@/lib/api/migrate-hutang-approval';
import { backfixVendorHutangFromPostedGrns } from '@/lib/api/hutang-reconcile';
import { runHutangSyncPending } from '@/lib/api/hutang-sync-pending-run';
import { enqueueJob, scheduleJobProcessing, JOB_TYPES } from '@/lib/api/bg-jobs';
import { shouldProcessJobInline } from '@/lib/api/execution-wave';
import { parseCursorPageParams, applyDescDateIdCursor, cursorPageResponse } from '@/lib/api/cursor-page';
import {
  payableHutangFilter,
  approvalStatusFilter,
  stripHutangListSnapshot,
} from '@/lib/api/hutang-filters';
import { invalidateDashboardSnapshot } from '@/lib/api/dashboard-snapshot';
import { enqueueHutangPaymentPush, insertHutangPaymentOutbox } from '@/lib/api/hutang-payment-push';
import { buildHutangPaymentJournalLines, buildPaidExternalJournalLines, reverseJournalDetails } from '@/lib/api/journal-lines';
import { postVendorHutangJournal, voidVendorHutangJournal } from '@/lib/api/hutang-vendor-journal';
import { resolveKasRekening } from '@/lib/api/cash-bank-accounts';
import { createJournal, createJournalIfNotExists } from '@/lib/api/journal';
import { runInTransactionOrFallback, txOpts } from '@/lib/api/transaction';
import { upsertSupplierPriceBookFromHutang } from '@/lib/api/supplier-price-book-from-invoice';
import { CasConflictError, casConflict, isCasConflict } from '@/lib/api/cas';
import { auditActor, writeAuditLog } from '@/lib/api/audit-log';
import type { HandlerContext } from '@/types/api/handler';

/** Status, approvalStatus, dan sisa persis seperti saat dibaca (null cocok dengan field hilang). */
function hutangStateFilter(h: { id?: unknown; tenantId?: unknown; status?: unknown; approvalStatus?: unknown; sisa?: unknown }) {
  return docIdFilter(h, { status: h.status ?? null, approvalStatus: h.approvalStatus ?? null, sisa: h.sisa ?? null });
}

const HUTANG_ADMIN_ROLES = ['ADMIN', 'MASTER'];

interface HutangBody extends Record<string, unknown> {
  replaySales?: boolean;
  overrideMatch?: boolean;
  note?: string;
  reason?: string;
  amount?: number | string;
  metode?: string;
  keterangan?: string;
  userName?: string;
  knowingBy?: { userName?: string; nama?: string; jabatan?: string; nik?: string };
}

interface HutangDoc extends Record<string, unknown> {
  id: string;
  tenantId?: string;
  jatuhTempo?: string | Date;
  approvalStatus?: string;
  status?: string;
  total?: number;
  terbayar?: number;
  sisa?: number;
  noHutang?: string;
  noInvoice?: string;
  matchStatus?: string;
  customerPoId?: string | null;
  poEstimasiTotal?: number;
  soTotal?: number;
  grnReceivedTotal?: number;
}

interface ReconcileSummary {
  created: number;
  fixed: number;
  linked: number;
  replayed: number;
  scanned: number;
  salesErrors: unknown[];
}

function mapHutangRow(h: HutangDoc, today: Date) {
  const jt = new Date(String(h.jatuhTempo));
  const daysLate = Math.floor((today.getTime() - jt.getTime()) / 86400000);
  const approval = String(h.approvalStatus || h.status || '');
  let aging = 'CURRENT';
  const isSettled = ['LUNAS', 'PAID_EXTERNAL'].includes(approval)
    || ['LUNAS', 'PAID_EXTERNAL'].includes(String(h.status || ''));
  if (!isSettled) {
    if (approval === 'PENDING_REVIEW') aging = 'REVIEW';
    else if (daysLate > 90) aging = '90+';
    else if (daysLate > 60) aging = '61-90';
    else if (daysLate > 30) aging = '31-60';
    else if (daysLate > 0) aging = '1-30';
  } else aging = 'LUNAS';
  return stripHutangListSnapshot({
    ...clean(h),
    supplierName: h.supplierName || 'Vendor',
    approvalStatus: approval,
    aging,
    daysLate,
  });
}

export async function handleVendorHutang({
  db,
  route,
  method,
  path,
  body,
  url,
  auth,
  request,
}: HandlerContext): Promise<NextResponse | null> {
  const hutangBody = (body || {}) as HutangBody;

  if (route === '/hutang/backfix' && method === 'POST') {
    const deniedRole = requireRole(auth, HUTANG_ADMIN_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, tenantId } = resolveOperationalScope(auth, { url, body: hutangBody, request });
    if (denied) return denied;
    if (!tenantId) return err('Scope tidak valid', 400);
    const replaySales = hutangBody.replaySales !== false;

    let result = { fixed: 0, linked: 0, created: 0, replayed: 0, pendingAfter: 0, salesErrors: [] as unknown[] };
    const part = await backfixVendorHutangFromPostedGrns(db, tenantId, { replaySales });
    result.fixed += part.fixed || 0;
    result.linked += part.linked || 0;
    result.created += part.created || 0;
    result.replayed += part.replayed || 0;
    result.pendingAfter += part.pendingAfter || 0;
    if (part.salesErrors?.length) result.salesErrors.push(...part.salesErrors);
    return ok(result);
  }

  if (route === '/hutang/sync-pending' && method === 'POST') {
    const deniedRole = requireRole(auth, HUTANG_ADMIN_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth, tenantId } = resolveOperationalScope(auth, { url, body: hutangBody, request });
    if (denied) return denied;
    if (!tenantId) return err('Scope tidak valid', 400);
    const replaySales = hutangBody.replaySales === true;

    const inline = url.searchParams.get('inline') === '1';
    if (inline) {
      const result = await runHutangSyncPending(db, tenantId, scopeAuth, { replaySales });
      if ('error' in result && result.error && !('skipped' in result)) {
        return err(String(result.error), 400);
      }
      return ok(result);
    }

    const { jobId, reused } = await enqueueJob(db, {
      type: JOB_TYPES.HUTANG_SYNC,
      tenantId,
      payload: { replaySales },
    });

    after(async () => {
      if (!shouldProcessJobInline(JOB_TYPES.HUTANG_SYNC)) return;
      const { processJobById } = await import('@/lib/api/bg-jobs');
      const freshDb = await connectToMongo();
      await processJobById(freshDb, jobId);
    });
    scheduleJobProcessing(db, { limit: 1 });

    return ok({ jobId, async: true, status: reused ? 'RUNNING' : 'PENDING', reused }, 202);
  }

  if (route === '/hutang/migrate-legacy' && method === 'POST') {
    const deniedRole = requireRole(auth, HUTANG_ADMIN_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, tenantId } = resolveOperationalScope(auth, { url, body: hutangBody, request });
    if (denied) return denied;
    if (!tenantId) return err('Scope tidak valid', 400);
    const result = await backfillLegacyVendorInvoices(db, tenantId);
    return ok(result);
  }

  if (route === '/hutang' && method === 'GET') {
    const { denied, scopeAuth } = resolveOperationalScope(auth, { url, request });
    if (denied) return denied;
    const status = url.searchParams.get('status') || '';
    const approvalStatus = url.searchParams.get('approvalStatus') || '';
    let filter: Record<string, unknown> = payableHutangFilter(approvalStatusFilter(approvalStatus));
    if (!approvalStatus && status) {
      filter = payableHutangFilter({
        $or: [
          { approvalStatus: status },
          { status, approvalStatus: { $exists: false } },
        ],
      });
    }
    filter = withTenantFilter(scopeAuth, filter);
    const { pageMode, limit, cursor } = parseCursorPageParams(url.searchParams, { defaultLimit: 100, maxLimit: 500 });
    const listFilter = applyDescDateIdCursor(filter, cursor, 'tanggal');
    const list = await db.collection('hutang')
      .find(listFilter)
      .sort({ tanggal: -1, id: -1 })
      .limit(limit)
      .toArray();

    const today = new Date();
    const mapped = list.map((h) => mapHutangRow(h as unknown as HutangDoc, today));
    if (pageMode) {
      const last = list[list.length - 1] as Record<string, unknown> | undefined;
      return ok(cursorPageResponse(mapped, limit, 'tanggal', last));
    }
    return ok(mapped);
  }

  if (path[0] === 'hutang' && path.length === 2 && method === 'GET') {
    const { denied, scopeAuth } = resolveOperationalScope(auth, { url, request });
    if (denied) return denied;
    const doc = await db.collection('hutang').findOne(withTenantFilter(scopeAuth, { id: path[1] })) as HutangDoc | null;
    if (!doc) return err('Tidak ditemukan', 404);
    const forceRefresh = url.searchParams.get('forceRefresh') === '1';
    const [pembayaran, detail, billing, variance] = await Promise.all([
      db.collection('hutang_pembayaran').find({ hutangId: doc.id }).sort({ tanggal: -1 }).toArray(),
      enrichHutangDetail(db, doc),
      buildHutangDetailEnrichment(db, doc, { forceRefresh }),
      resolveHutangVariance(db, doc),
    ]);
    const linkedPo = await findPoForHutang(db, doc);
    const soSnap = resolveSoSnapshotForPo(linkedPo as import('@/types/json').JsonObject | null, doc);
    const invoiceLines = (
      (billing as { itemsFull?: unknown[] }).itemsFull?.length
        ? (billing as { itemsFull: unknown[] }).itemsFull
        : (doc.items || [])
    ) as import('@/types/json').JsonObject[];
    const lineVarianceByUom = buildLineVarianceByUom({
      poItems: poItemsForHutang(
        linkedPo as import('@/types/json').JsonObject | null,
        doc,
      ),
      soItems: (soSnap?.items || []) as import('@/types/json').JsonObject[],
      invoiceItems: invoiceLines,
    });
    const soLineDataAvailable = (soSnap?.items || []).some(
      (it) => (parseFloat(String(it.qty ?? it.qtyOrdered ?? 0)) || 0) > 0,
    );
    const poStatus = linkedPo ? String(linkedPo.status || '') : '';
    if (
      (doc.poEstimasiTotal || 0) !== variance.poEstimasiTotal
      || (doc.soTotal || 0) !== variance.soTotal
      || (doc.grnReceivedTotal || 0) !== variance.grnReceivedTotal
      || (doc.variancePoToSo ?? 0) !== variance.variancePoToSo
    ) {
      await db.collection('hutang').updateOne(
        docIdFilter(doc),
        {
          $set: {
            poEstimasiTotal: variance.poEstimasiTotal,
            soTotal: variance.soTotal,
            soSubTotal: variance.soSubTotal,
            grnReceivedTotal: variance.grnReceivedTotal,
            variancePoToSo: variance.variancePoToSo,
            varianceSoToInvoice: variance.varianceSoToInvoice,
            customerPoId: variance.customerPoId || doc.customerPoId || null,
            updatedAt: new Date(),
          },
        },
      );
    }
    return ok({
      ...clean(doc),
      pembayaran: pembayaran.map(clean),
      ...detail,
      ...billing,
      poEstimasiTotal: variance.poEstimasiTotal,
      soTotal: variance.soTotal,
      grnReceivedTotal: variance.grnReceivedTotal,
      variancePoToSo: variance.variancePoToSo,
      varianceSoToInvoice: variance.varianceSoToInvoice,
      varianceGrnToInvoice: variance.varianceGrnToInvoice,
      priceComparison: {
        poEstimasiTotal: variance.poEstimasiTotal,
        soTotal: variance.soTotal,
        soSubTotal: variance.soSubTotal,
        grnReceivedTotal: variance.grnReceivedTotal,
        invoiceTotal: variance.invoiceTotal,
        invoiceNetTotal: variance.invoiceNetTotal,
        invoiceSubTotal: variance.invoiceSubTotal,
        variancePoToSo: variance.variancePoToSo,
        varianceSoToInvoice: variance.varianceSoToInvoice,
        varianceGrnToInvoice: variance.varianceGrnToInvoice,
        lineVarianceByUom,
        soLineDataAvailable,
        poStatus,
      },
    });
  }

  if (path[0] === 'hutang' && path[1] && path[2] === 'approve' && method === 'POST') {
    const deniedRole = requireRole(auth, HUTANG_ADMIN_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, { url, body: hutangBody, request });
    if (denied) return denied;
    const locked = await guardPosting(db, scopeAuth, hutangBody);
    if (locked) return locked;

    const hutang = await db.collection('hutang').findOne(withTenantFilter(scopeAuth, { id: path[1] })) as HutangDoc | null;
    if (!hutang) return err('Tagihan tidak ditemukan', 404);

    const check = await assertCanApproveInvoice(db, hutang, {
      overrideMatch: hutangBody.overrideMatch === true,
    });
    if (!check.ok) return err(check.error || 'Gagal menyetujui tagihan', check.code === 'MATCH_EXCEPTION' ? 409 : 400);

    const now = new Date();
    const approver = await actorSnapshot(db, auth);
    const knowingParsed = parseKnowingSignature(hutangBody.knowingBy);
    if (!knowingParsed.ok) return err(knowingParsed.error, 400);
    // knowingBy = stempel Mengetahui (teks bebas); jangan isi userId login agar tidak salah label.
    const knowingBy = { ...knowingParsed.value };
    const patch: Record<string, unknown> = {
      approvalStatus: 'APPROVED',
      status: 'APPROVED',
      approvedBy: {
        ...approver,
        nik: knowingParsed.value.nik,
        jabatan: knowingParsed.value.jabatan,
      },
      knowingBy,
      approvedAt: now,
      updatedAt: now,
    };
    if (hutangBody.overrideMatch && hutang.matchStatus === 'EXCEPTION') {
      patch.matchOverride = true;
      patch.matchOverrideNote = hutangBody.note || '';
      patch.matchOverrideBy = approver;
    }

    const tenantId = String(hutang.tenantId || auth?.tenantId || 'default');
    try {
      await runInTransactionOrFallback(async ({ db: txDb, session }) => {
        const res = await txDb.collection('hutang').updateOne(
          hutangStateFilter(hutang),
          { $set: patch },
          txOpts(session),
        );
        if (res.matchedCount === 0) throw new CasConflictError();
        await postVendorHutangJournal(txDb, { ...hutang, tenantId }, { userName: approver.userName }, session);
        await writeAuditLog(txDb, {
          tenantId,
          action: 'HUTANG_APPROVED',
          entityType: 'hutang',
          entityId: String(hutang.id),
          ...auditActor(auth),
          summary: `Setujui tagihan vendor ${hutang.noInvoice || hutang.noHutang}${patch.matchOverride ? ' (override 3-way match)' : ''}`,
          metadata: {
            noHutang: hutang.noHutang,
            total: hutang.total,
            matchStatus: hutang.matchStatus || null,
            matchOverride: patch.matchOverride === true,
            matchOverrideNote: patch.matchOverride ? patch.matchOverrideNote : undefined,
          },
        }, session);
      });
    } catch (e) {
      if (isCasConflict(e)) return casConflict(e.message);
      throw e;
    }
    const approved = { ...hutang, ...patch };
    try {
      await upsertSupplierPriceBookFromHutang(db, approved);
    } catch {
      /* price book sync must not block invoice approve */
    }
    await invalidateDashboardSnapshot(db, String(hutang.tenantId || 'default'));
    const updated = await db.collection('hutang').findOne(docIdFilter(hutang));
    return ok(clean(updated));
  }

  if (path[0] === 'hutang' && path[1] && path[2] === 'reject' && method === 'POST') {
    const deniedRole = requireRole(auth, HUTANG_ADMIN_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, { url, body: hutangBody, request });
    if (denied) return denied;
    const locked = await guardPosting(db, scopeAuth, hutangBody);
    if (locked) return locked;

    const hutang = await db.collection('hutang').findOne(withTenantFilter(scopeAuth, { id: path[1] })) as HutangDoc | null;
    if (!hutang) return err('Tagihan tidak ditemukan', 404);
    const approval = String(hutang.approvalStatus || hutang.status || '');
    if (approval !== 'PENDING_REVIEW') return err('Hanya tagihan menunggu review yang bisa ditolak', 400);

    const now = new Date();
    const rejector = await actorSnapshot(db, auth);
    const tenantId = String(hutang.tenantId || auth?.tenantId || 'default');
    try {
      await runInTransactionOrFallback(async ({ db: txDb, session }) => {
        const rejected = await txDb.collection('hutang').updateOne(
          hutangStateFilter(hutang),
          {
            $set: {
              approvalStatus: 'REJECTED',
              status: 'REJECTED',
              rejectedBy: rejector,
              rejectedAt: now,
              rejectReason: hutangBody.reason || 'Ditolak admin',
              updatedAt: now,
            },
          },
          txOpts(session),
        );
        if (rejected.matchedCount === 0) throw new CasConflictError();
        await voidVendorHutangJournal(txDb, { ...hutang, tenantId }, {
          userName: rejector.userName,
          keterangan: `Tolak tagihan vendor ${hutang.noInvoice || hutang.noHutang}`,
        }, session);
        await writeAuditLog(txDb, {
          tenantId,
          action: 'HUTANG_REJECTED',
          entityType: 'hutang',
          entityId: String(hutang.id),
          ...auditActor(auth),
          summary: `Tolak tagihan vendor ${hutang.noInvoice || hutang.noHutang}`,
          metadata: { noHutang: hutang.noHutang, total: hutang.total, reason: hutangBody.reason || 'Ditolak admin' },
        }, session);
      });
    } catch (e) {
      if (isCasConflict(e)) return casConflict(e.message);
      throw e;
    }
    await invalidateDashboardSnapshot(db, tenantId);
    const updated = await db.collection('hutang').findOne(docIdFilter(hutang));
    return ok(clean(updated));
  }

  if (path[0] === 'hutang' && path[1] && path[2] === 'mark-paid-external' && method === 'POST') {
    const deniedRole = requireRole(auth, HUTANG_ADMIN_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, { url, body: hutangBody, request });
    if (denied) return denied;
    const locked = await guardPosting(db, scopeAuth, hutangBody);
    if (locked) return locked;

    const hutang = await db.collection('hutang').findOne(withTenantFilter(scopeAuth, { id: path[1] })) as HutangDoc | null;
    if (!hutang) return err('Tagihan tidak ditemukan', 404);
    const approval = String(hutang.approvalStatus || hutang.status || '');
    if (!['APPROVED', 'OUTSTANDING', 'PARTIAL'].includes(approval)) {
      return err('Tagihan harus disetujui terlebih dahulu', 400);
    }
    if (approval === 'PAID_EXTERNAL' || approval === 'LUNAS') {
      return err('Tagihan sudah lunas', 400);
    }

    const now = new Date();
    const marker = await actorSnapshot(db, auth);
    const tenantId = String(hutang.tenantId || auth?.tenantId || 'default');
    const sisa = Number(hutang.sisa || hutang.total || 0);
    try {
      await runInTransactionOrFallback(async ({ db: txDb, session }) => {
        const marked = await txDb.collection('hutang').updateOne(
          hutangStateFilter(hutang),
          {
            $set: {
              approvalStatus: 'PAID_EXTERNAL',
              status: 'PAID_EXTERNAL',
              terbayar: hutang.total,
              sisa: 0,
              paidExternalAt: now,
              paidExternalBy: marker,
              paidExternalNote: hutangBody.note || 'Pembayaran di luar sistem',
              updatedAt: now,
            },
          },
          txOpts(session),
        );
        if (marked.matchedCount === 0) throw new CasConflictError();
        // Sinkron ke piutang vendor terintegrasi (Sales) — intent dicatat atomik bersama pelunasan.
        await insertHutangPaymentOutbox(txDb, tenantId, hutang, 'PAID_EXTERNAL', 'paid-external', session);
        const payLines = buildPaidExternalJournalLines({
          noDoc: hutang.noInvoice || hutang.noHutang || String(hutang.id),
          amount: sisa,
        });
        if (payLines.length) {
          await createJournalIfNotExists(txDb, {
            tanggal: now,
            keterangan: `Pelunasan eksternal ${hutang.noHutang || hutang.noInvoice}`,
            sourceType: 'AUTO_PELUNASAN_EKSTERNAL',
            sourceId: hutang.id,
            details: payLines,
            userName: auth?.name || auth?.email || '',
            tenantId,
          }, session);
        }
      });
    } catch (e: unknown) {
      if (isCasConflict(e)) return casConflict(e.message);
      const msg = e instanceof Error ? e.message : 'Gagal menandai lunas eksternal';
      return err(msg, 400);
    }
    await enqueueHutangPaymentPush(db, tenantId, String(hutang.id), `hutang-payment:${hutang.id}:paid-external`);
    await invalidateDashboardSnapshot(db, tenantId);
    const updated = await db.collection('hutang').findOne(docIdFilter(hutang));
    return ok(clean(updated));
  }

  if (path[0] === 'hutang' && path[1] && path[2] === 'bayar' && method === 'POST') {
    const deniedRole = requireRole(auth, HUTANG_ADMIN_ROLES);
    if (deniedRole) return deniedRole;
    const { denied, scopeAuth } = resolveOperationalScope(auth, { url, body: hutangBody, request });
    if (denied) return denied;
    const locked = await guardPosting(db, scopeAuth, hutangBody);
    if (locked) return locked;

    const amount = parseInt(String(hutangBody.amount || 0), 10);
    if (amount <= 0) return err('Nominal tidak valid');

    const hutang = await db.collection('hutang').findOne(withTenantFilter(scopeAuth, { id: path[1] })) as HutangDoc | null;
    if (!hutang) return err('Hutang tidak ditemukan', 404);
    const approval = String(hutang.approvalStatus || hutang.status || '');
    if (approval === 'PENDING_REVIEW') {
      return err('Tagihan belum disetujui — gunakan approve terlebih dahulu', 400);
    }
    if (approval === 'REJECTED') return err('Tagihan ditolak', 400);
    const sisa = Number(hutang.sisa || 0);
    if (amount > sisa) return err(`Pembayaran melebihi sisa (${sisa})`);

    const tenantId = hutang.tenantId || auth?.tenantId || 'default';
    const now = new Date();
    const kasRek = await resolveKasRekening(
      db,
      tenantId,
      hutangBody.kasRekeningKode as string | undefined,
      hutangBody.metode as string | undefined,
    );

    const paymentId = uuidv4();

    // Saldo + pembayaran + jurnal satu unit atomik.
    // Guard `sisa >= amount` di query — dua pembayaran bersamaan tidak bisa overpay.
    let updated: Record<string, unknown> | null = null;
    try {
      await runInTransactionOrFallback(async ({ db: txDb, session }) => {
        updated = await txDb.collection('hutang').findOneAndUpdate(
          docIdFilter(hutang, { sisa: { $gte: amount } }),
          [
            {
              $set: {
                terbayar: { $add: [{ $ifNull: ['$terbayar', 0] }, amount] },
                sisa: { $subtract: [{ $ifNull: ['$sisa', 0] }, amount] },
                updatedAt: now,
              },
            },
            {
              $set: {
                status: { $cond: [{ $lte: ['$sisa', 0] }, 'LUNAS', 'PARTIAL'] },
                approvalStatus: {
                  $cond: [{ $lte: ['$sisa', 0] }, 'LUNAS', '$approvalStatus'],
                },
              },
            },
          ],
          { returnDocument: 'after', ...txOpts(session) },
        ) as Record<string, unknown> | null;
        if (!updated) throw new Error('Pembayaran melebihi sisa hutang (sudah berubah — muat ulang halaman)');
        await insertHutangPaymentOutbox(txDb, String(tenantId), hutang, 'BAYAR', `pay:${paymentId}`, session);

        await txDb.collection('hutang_pembayaran').insertOne(stampTenantId(tenantId, {
          id: paymentId,
          hutangId: hutang.id,
          tanggal: now,
          amount,
          metode: hutangBody.metode || 'TUNAI',
          kasRekeningKode: kasRek.kode,
          keterangan: hutangBody.keterangan || '',
          userName: auth?.name || auth?.email || '',
        }), txOpts(session));

        await createJournalIfNotExists(txDb, {
          tanggal: now,
          keterangan: `Pelunasan hutang ${hutang.noHutang || hutang.noInvoice}`,
          sourceType: 'AUTO_PELUNASAN_HUTANG',
          sourceId: paymentId,
          details: buildHutangPaymentJournalLines({
            noDoc: hutang.noInvoice || hutang.noHutang || String(hutang.id),
            amount,
            metode: hutangBody.metode || 'TUNAI',
            kasRekeningKode: kasRek.kode,
            kasRekeningNama: kasRek.nama,
          }),
          userName: auth?.name || auth?.email || '',
          tenantId,
        }, session);
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Gagal menyimpan pembayaran hutang';
      return err(msg, 400);
    }

    await enqueueHutangPaymentPush(db, String(tenantId), String(hutang.id), `hutang-payment:${hutang.id}:pay:${paymentId}`);
    await invalidateDashboardSnapshot(db, tenantId);
    return ok(clean(updated));
  }

  // ADR-008 — pilih baris + drive draft CN koreksi harga di Sales
  if (path[0] === 'hutang' && path[1] && path[2] === 'request-price-cn' && method === 'POST') {
    const deniedRole = requireRole(auth, HUTANG_ADMIN_ROLES);
    if (deniedRole) return deniedRole;
    const { denied: scopeDenied, scopeAuth } = resolveOperationalScope(auth, { url, body: hutangBody, request });
    if (scopeDenied) return scopeDenied;
    if (!scopeAuth) return err('Scope tidak valid', 400);

    const reqBody = (body || {}) as {
      items?: Array<{ lineId?: string; qty?: number | string; hargaBenar?: number | string; reason?: string }>;
      catatan?: string;
    };
    const rawItems = Array.isArray(reqBody.items) ? reqBody.items : [];
    if (!rawItems.length) return err('Pilih minimal satu baris untuk dikoreksi', 400);

    const doc = await db.collection('hutang').findOne(
      withTenantFilter(scopeAuth, { id: path[1] }),
    ) as HutangDoc | null;
    if (!doc) return err('Tagihan tidak ditemukan', 404);
    if (String(doc.approvalStatus || '') === 'REJECTED') {
      return err('Tagihan ditolak — tidak bisa minta koreksi harga', 400);
    }

    const { requestPriceAdjustmentCnFromSales } = await import('@/lib/api/price-adjustment-request-sales');
    const result = await requestPriceAdjustmentCnFromSales(
      db,
      String(doc.tenantId || scopeAuth.tenantId || ''),
      {
        id: String(doc.id),
        vendorTenantId: String(doc.vendorTenantId || ''),
        vendorInvoiceId: String(doc.vendorInvoiceId || doc.invoiceId || ''),
        noInvoice: String(doc.noInvoice || ''),
        items: (doc.items || []) as Array<{
          lineId?: string;
          stokId?: string;
          kode?: string;
          nama?: string;
          satuan?: string;
          uomId?: string;
          qty?: number | string;
          harga?: number | string;
        }>,
      },
      rawItems.map((it) => ({
        lineId: String(it.lineId || ''),
        qty: parseFloat(String(it.qty ?? 0)) || 0,
        hargaBenar: parseInt(String(it.hargaBenar ?? 0), 10) || 0,
        reason: it.reason,
      })),
      reqBody.catatan,
    );

    if (!result.ok) {
      return err(result.error || 'Gagal membuat draft CN di Sales', result.status || 502);
    }

    const refreshed = await db.collection('hutang').findOne(docIdFilter(doc));
    return ok(clean({
      ...refreshed,
      priceCn: {
        claimId: result.claimId,
        creditNoteId: result.creditNoteId,
        noCN: result.noCN,
        amount: result.amount,
        status: result.cnStatus,
        created: result.created,
      },
    }));
  }

  // ADR-008 — undercharge → draft DN koreksi harga di Sales
  if (path[0] === 'hutang' && path[1] && path[2] === 'request-price-dn' && method === 'POST') {
    const deniedRole = requireRole(auth, HUTANG_ADMIN_ROLES);
    if (deniedRole) return deniedRole;
    const { denied: scopeDenied, scopeAuth } = resolveOperationalScope(auth, { url, body: hutangBody, request });
    if (scopeDenied) return scopeDenied;
    if (!scopeAuth) return err('Scope tidak valid', 400);

    const reqBody = (body || {}) as {
      items?: Array<{ lineId?: string; qty?: number | string; hargaBenar?: number | string; reason?: string }>;
      catatan?: string;
    };
    const rawItems = Array.isArray(reqBody.items) ? reqBody.items : [];
    if (!rawItems.length) return err('Pilih minimal satu baris undercharge untuk dikoreksi', 400);

    const doc = await db.collection('hutang').findOne(
      withTenantFilter(scopeAuth, { id: path[1] }),
    ) as HutangDoc | null;
    if (!doc) return err('Tagihan tidak ditemukan', 404);
    if (String(doc.approvalStatus || '') === 'REJECTED') {
      return err('Tagihan ditolak — tidak bisa minta koreksi harga', 400);
    }

    const { requestPriceAdjustmentDnFromSales } = await import('@/lib/api/price-adjustment-request-sales');
    const result = await requestPriceAdjustmentDnFromSales(
      db,
      String(doc.tenantId || scopeAuth.tenantId || ''),
      {
        id: String(doc.id),
        vendorTenantId: String(doc.vendorTenantId || ''),
        vendorInvoiceId: String(doc.vendorInvoiceId || doc.invoiceId || ''),
        noInvoice: String(doc.noInvoice || ''),
        items: (doc.items || []) as Array<{
          lineId?: string;
          stokId?: string;
          kode?: string;
          nama?: string;
          satuan?: string;
          uomId?: string;
          qty?: number | string;
          harga?: number | string;
        }>,
      },
      rawItems.map((it) => ({
        lineId: String(it.lineId || ''),
        qty: parseFloat(String(it.qty ?? 0)) || 0,
        hargaBenar: parseInt(String(it.hargaBenar ?? 0), 10) || 0,
        reason: it.reason,
      })),
      reqBody.catatan,
    );

    if (!result.ok) {
      return err(result.error || 'Gagal membuat draft DN di Sales', result.status || 502);
    }

    const refreshed = await db.collection('hutang').findOne(docIdFilter(doc));
    return ok(clean({
      ...refreshed,
      priceDn: {
        claimId: result.claimId,
        debitNoteId: result.debitNoteId,
        noDN: result.noDN,
        amount: result.amount,
        status: result.dnStatus,
        created: result.created,
      },
    }));
  }

  return null;
}
