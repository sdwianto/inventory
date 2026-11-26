'use client';

import type { JsonObject } from '@/types/json';
import { str, num, asObject, asArray } from '@/types/json';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import OperationalScopeBar from '@/components/OperationalScopeBar';
import VirtualTableBody from '@/components/VirtualTableBody';
import { TableSkeleton } from '@/components/TableSkeleton';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { toast } from 'sonner';
import { formatDate, formatDateTime, formatIDR, formatNumber } from '@/lib/format';
import { PackageCheck, FileText, Truck, Eye, RefreshCw, Loader2, PenLine } from 'lucide-react';
import { warehouseName } from '@/lib/warehouses-client';
import { useCursorQuery } from '@/lib/hooks/use-cursor-query';
import { queryKeys } from '@/lib/query-keys';
import { useGrnInvoiceStatus, useInvalidateGrn } from '@/lib/hooks/use-goods-receipts';
import { useInvalidateHutangBadges } from '@/lib/hooks/use-nav-badges';
import { useGrnMutations } from '@/lib/hooks/use-grn-mutations';
import { useBgJob, BG_JOB_TERMINAL_STATUSES, isBgJobSuccess } from '@/lib/hooks/use-bg-job';
import { useOnceTerminalEffect } from '@/lib/hooks/use-once-terminal-effect';
import { OfflineQueuedError, fetchOrQueue } from '@/lib/offline-mutation-queue';
import { useQueryClient } from '@/lib/hooks/useApiQuery';
import { fetchJson } from '@/lib/fetch-json';
import LineUomSelect from '@/components/uom/LineUomSelect';
import { usePrimeLineItemUoms } from '@/lib/hooks/use-prime-line-uoms';
import { fetchProductUomsForIds } from '@/lib/hooks/use-product-uoms';
import { convertQtyBetweenUoms, patchQtyLineOnUomChange } from '@/lib/uom/line-patch';
import { reconcileLineQtyBase, resolveGrnReceiveLineUom } from '@/lib/uom/line-ui';
import type { ProductUom } from '@/lib/uom/types';
import PhotoUploadField from '@/components/maintenance/PhotoUploadField';
import { getUser } from '@/lib/auth-client';
import { useActingTenantId } from '@/lib/hooks/use-acting-tenant-id';
import { withActingTenantQuery } from '@/lib/tenant-api';
import {
  GRN_RECEIVER_SIG_KEY,
  isSignatureDraftReady,
  loadSignatureDraft,
  saveSignatureDraft,
  type SignatureDraft,
} from '@/lib/signature-draft';
import { addShelfDays, businessDateIso } from '@/lib/food-production/ingredient-lot';
import { GrnReversalSection, PendingGrnReversals } from '@/components/penerimaan/GrnReversal';

const STATUS_STYLE = {
  DRAFT: 'bg-blue-100 text-blue-800',
  UNKNOWN_PRODUCT: 'bg-amber-100 text-amber-800',
  NEEDS_MAPPING: 'bg-amber-100 text-amber-800',
  POSTED: 'bg-green-100 text-green-800',
  REVERSED: 'bg-slate-200 text-slate-700',
};

const STATUS_LABEL = {
  DRAFT: 'DRAFT',
  UNKNOWN_PRODUCT: 'Produk belum terdaftar',
  NEEDS_MAPPING: 'Produk belum terdaftar',
  POSTED: 'POSTED',
  REVERSED: 'Dibalik',
};

const isUnresolvedGrn = (status: string) => status === 'UNKNOWN_PRODUCT' || status === 'NEEDS_MAPPING';

const REJECT_STATUS_LABEL: Record<string, string> = {
  PENDING: 'Menunggu tindak lanjut',
  RTV_CREATED: 'RTV dibuat',
  RESOLVED: 'Selesai',
};

const LOT_QC_LABEL: Record<string, string> = {
  QUARANTINE: 'Karantina QC',
  RELEASED: 'Lolos QC',
  REJECTED: 'Ditolak QC',
};
const LOT_QC_STYLE: Record<string, string> = {
  QUARANTINE: 'bg-amber-100 text-amber-800',
  RELEASED: 'bg-green-100 text-green-800',
  REJECTED: 'bg-red-100 text-red-800',
};

const EXPIRY_SOURCE_LABEL: Record<string, string> = {
  INPUT: 'diisi saat terima',
  MASTER_SHELF: 'dari masa simpan',
  DEFAULT: 'default +30 hari',
};

const receiveDateIso = () => businessDateIso();

const lineShelfLifeDays = (it: JsonObject): number | null => {
  const n = Number((it.product as JsonObject | undefined)?.shelfLifeDays);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const lineRequiresLotNo = (it: JsonObject) => (it.product as JsonObject | undefined)?.requiresLotNo === true;

/** GRN lama (diposting sebelum rejectStatus ada) tidak punya field ini — anggap PENDING juga. */
const effectiveRejectStatus = (it: JsonObject) => str(it.rejectStatus, 'PENDING');

const hasPendingRejectedItems = (row: JsonObject) => (
  str(row.status) === 'POSTED'
  && (asArray(row.items) as JsonObject[]).some((it) => num(it.qtyRejected) > 0 && effectiveRejectStatus(it) === 'PENDING')
);

function supplierLabel(row: JsonObject | null | undefined) {
  return str(row?.supplierName) || str(row?.vendorTenantName) || str(row?.vendorName) || '—';
}

function itemRowKey(it: JsonObject | undefined, idx: number) {
  return `${it?.lineId || 'line'}-${idx}`;
}

function invoiceSyncLabel(row: JsonObject) {
  if (row?.invoiceNotRequired) {
    return (
      <span className="text-slate-500 text-xs" title="Semua barang ditolak saat penerimaan — vendor tidak menerbitkan faktur, tidak ada hutang.">
        Tanpa faktur (ditolak)
      </span>
    );
  }
  if (row?.invoiceSyncStatus === 'SYNCING') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-blue-600" title="Sedang sync CreateInvoice ke sales.app">
        <Loader2 className="w-3 h-3 shrink-0 animate-spin" />
        Menyinkronkan…
      </span>
    );
  }
  // Legacy PENDING (pre-P0) = belum sukses — jangan tampilkan "Menunggu" tanpa batas.
  if (row?.invoiceSyncStatus === 'PENDING') {
    return (
      <span
        className="text-amber-700 text-xs"
        title="Faktur belum terbentuk. Klik Buat faktur untuk sync ulang ke sales.app."
      >
        Belum ada faktur
      </span>
    );
  }
  if (row?.invoiceSyncStatus === 'FAILED') {
    return <span className="text-red-600 text-xs" title={str(row.invoiceSyncError)}>Gagal faktur</span>;
  }
  return str(row?.noInvoice) || '—';
}

const needsInvoiceReplay = (row: JsonObject): boolean => Boolean(
  row?.status === 'POSTED' && row?.noDO && !row?.reversalPendingId && !row?.invoiceNotRequired && (
    !row?.noInvoice
    || row?.invoiceSyncStatus === 'FAILED'
    || row?.invoiceSyncStatus === 'PENDING'
  ),
);

/** Poll list hanya saat ada GRN draft atau invoice sync masih jalan. */
function needsGrnListPoll(items: JsonObject[]): boolean {
  return items.some((row) => {
    if (str(row.status) === 'DRAFT') return true;
    const sync = str(row.invoiceSyncStatus);
    return sync === 'PENDING' || sync === 'SYNCING';
  });
}

export default function PenerimaanPage() {
  const queryClient = useQueryClient();
  const invalidateGrn = useInvalidateGrn();
  const invalidateHutangBadges = useInvalidateHutangBadges();
  const actingTenantId = useActingTenantId();
  const isMaster = getUser()?.role === 'MASTER';
  const listUrl = useMemo(() => {
    if (isMaster && !actingTenantId) return null;
    return withActingTenantQuery('/api/pages/penerimaan', actingTenantId, Boolean(isMaster));
  }, [actingTenantId, isMaster]);
  const listKey = useMemo(
    () => [...queryKeys.pages.penerimaan(), actingTenantId || ''] as const,
    [actingTenantId],
  );
  const {
    items: list,
    loading: isLoading,
    hasMore,
    loadMore,
    loadingMore,
    reload,
    error,
  } = useCursorQuery<JsonObject>(
    listKey,
    listUrl,
    {
      limit: 100,
      enabled: Boolean(listUrl),
      staleTime: 15_000,
      refetchInterval: (query) => {
        const pages = query.state.data?.pages ?? [];
        const flat = pages.flatMap((p) => (p?.items ?? []) as JsonObject[]);
        return needsGrnListPoll(flat) ? 5_000 : false;
      },
    },
  );
  const { postGrn: postGrnMutation, replayInvoice: replayInvoiceMutation, syncFromSales: syncFromSalesMutation } = useGrnMutations(
    listKey,
    reload,
    invalidateGrn,
  );
  const [posting, setPosting] = useState('');
  const [overReceiveReason, setOverReceiveReason] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [detail, setDetail] = useState<JsonObject | null>(null);
  const [qtyMap, setQtyMap] = useState<JsonObject>({});
  const [gudangMap, setGudangMap] = useState<JsonObject>({});
  const [rejectQtyMap, setRejectQtyMap] = useState<JsonObject>({});
  const [rejectReasonMap, setRejectReasonMap] = useState<Record<string, string>>({});
  const [expiryMap, setExpiryMap] = useState<Record<string, string>>({});
  const [supplierLotMap, setSupplierLotMap] = useState<Record<string, string>>({});
  const [photos, setPhotos] = useState<string[]>([]);
  const [uomMap, setUomMap] = useState<Record<string, { uomId?: string; satuan?: string; factorToBase?: number }>>({});
  const [receiverDraft, setReceiverDraft] = useState<SignatureDraft>(() => loadSignatureDraft(GRN_RECEIVER_SIG_KEY));
  const [sigOpen, setSigOpen] = useState(false);
  const [sigForm, setSigForm] = useState<SignatureDraft>({ userName: '', jabatan: '', nik: '' });
  /** qtyBase kirim (sudah direkonsiliasi) — untuk max qty saat satuan diganti. */
  const [orderedBaseMap, setOrderedBaseMap] = useState<Record<string, number>>({});
  const [doView, setDoView] = useState<JsonObject | null>(null);
  const [loadingDo, setLoadingDo] = useState('');
  const [replayingInvoice, setReplayingInvoice] = useState('');
  const [pollInvoiceGrnId, setPollInvoiceGrnId] = useState<string | null>(null);
  const [activeSyncJobId, setActiveSyncJobId] = useState<string | null>(null);
  const [creatingRtvKey, setCreatingRtvKey] = useState('');
  const [reversalTick, setReversalTick] = useState(0);

  const detailItems = useMemo(
    () => (detail ? asArray(detail.items) as JsonObject[] : []),
    [detail],
  );
  usePrimeLineItemUoms(
    Boolean(detail),
    detailItems.map((it) => str(it.localStokId)),
  );

  const { data: invoicePoll } = useGrnInvoiceStatus(pollInvoiceGrnId, !!pollInvoiceGrnId);
  const { data: syncJob } = useBgJob(activeSyncJobId);

  const invoicePollStatus = invoicePoll && pollInvoiceGrnId
    ? str((invoicePoll as JsonObject).invoiceSyncStatus)
    : null;
  useOnceTerminalEffect(pollInvoiceGrnId, invoicePoll as JsonObject | null, invoicePollStatus, ['DONE', 'FAILED', 'SKIPPED'], (status, poll) => {
    if (status === 'DONE') {
      toast.success(`Faktur ${str(poll.noInvoice)} siap — cek Tagihan Vendor`);
    } else if (status === 'FAILED') {
      toast.warning(`Faktur gagal: ${str(poll.invoiceSyncError, 'cek sales.app')}`);
    }
    setPollInvoiceGrnId(null);
    invalidateGrn();
    if (status === 'DONE') invalidateHutangBadges();
  });

  const syncJobStatus = syncJob && activeSyncJobId ? String(syncJob.status || '') : null;
  useOnceTerminalEffect(activeSyncJobId, syncJob, syncJobStatus, BG_JOB_TERMINAL_STATUSES, (status) => {
    if (isBgJobSuccess(status)) {
      const result = asObject(syncJob?.result);
      toast.success(`Sync DO: ${num(result.created)} GRN baru, ${num(result.existing)} sudah ada`);
      if (num(result.grnRefreshed) > 0) {
        toast.info(`${num(result.grnRefreshed)} GRN produk diperbarui`);
      }
      invalidateGrn();
      reload();
      invalidateHutangBadges();
    } else {
      const errMsg = String(syncJob?.lastError || asObject(syncJob?.result).error || 'Gagal sync DO');
      toast.error(errMsg);
    }
    setActiveSyncJobId(null);
    setSyncing(false);
  });

  useEffect(() => {
    const onGrnChange = () => { void reload(); };
    window.addEventListener('erp-grn-change', onGrnChange);
    return () => window.removeEventListener('erp-grn-change', onGrnChange);
  }, [reload]);

  const replayInvoice = async (id: string, noGRN?: unknown) => {
    setReplayingInvoice(id);
    try {
      const data = await replayInvoiceMutation(id);
      if (data.invoiceNotRequired) {
        toast.info(`GRN ${noGRN || ''}: semua barang ditolak — tidak ada faktur/hutang`);
      } else if (data.noInvoice || data.invoiceSyncStatus === 'DONE') {
        toast.success(`Faktur ${data.noInvoice || noGRN} siap`);
        invalidateHutangBadges();
      } else if (data.invoiceSyncStatus === 'FAILED' || data.invoiceSync?.error) {
        toast.warning(`Faktur gagal: ${data.invoiceSyncError || data.invoiceSync?.error || 'cek sales.app'}`);
      } else {
        toast.warning(`Faktur ${noGRN} belum terbentuk — coba lagi`);
      }
    } catch (e) {
      if (e instanceof OfflineQueuedError) {
        toast.info('Replay faktur disimpan offline — akan disinkron saat online');
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        const timedOut = /abort|timeout|timed out/i.test(msg);
        toast.error(timedOut
          ? 'Permintaan faktur ke sales.app timeout — coba Buat faktur lagi. Jika Sales down, status akan Gagal (bukan menunggu tanpa batas).'
          : msg);
      }
    }
    setReplayingInvoice('');
  };

  const syncFromSales = async () => {
    setSyncing(true);
    try {
      const { res, data } = await syncFromSalesMutation();
      if (res.status === 202 && data.jobId) {
        toast.info('Sync DO berjalan di background…');
        setActiveSyncJobId(String(data.jobId));
        return;
      }
      toast.success(`Sync DO: ${data.created} GRN baru, ${data.existing} sudah ada`);
      invalidateGrn();
      reload();
      invalidateHutangBadges();
      setSyncing(false);
    } catch (e) {
      if (e instanceof OfflineQueuedError) {
        toast.info('Sync DO disimpan offline — akan disinkron saat online');
      } else {
        toast.error(e instanceof Error ? e.message : String(e));
      }
      setSyncing(false);
    }
  };

  const openDoView = async (id: string) => {
    setLoadingDo(id);
    try {
      const data = await queryClient.fetchQuery({
        queryKey: queryKeys.goodsReceipts.detail(id),
        queryFn: () => fetchJson<JsonObject>(`/api/goods-receipts/${id}`),
      });
      setDoView(data);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
    setLoadingDo('');
  };

  const createRtvFromReject = async (grnId: string, lineId: string, defaultReason: string) => {
    const key = `${grnId}:${lineId}`;
    setCreatingRtvKey(key);
    try {
      const res = await fetchOrQueue('/api/vendor-returns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'grn-reject', grnId, lineId, reason: defaultReason }),
        offlineLabel: 'Buat RTV dari item ditolak',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Gagal membuat RTV');
      toast.success(`RTV ${data.noReturn} dibuat — lanjutkan ajukan & approval di halaman Retur Vendor`);
      invalidateGrn();
      reload();
      const fresh = await queryClient.fetchQuery({
        queryKey: queryKeys.goodsReceipts.detail(grnId),
        queryFn: () => fetchJson<JsonObject>(`/api/goods-receipts/${grnId}`),
        staleTime: 0,
      });
      setDoView(fresh);
    } catch (e) {
      if (e instanceof OfflineQueuedError) {
        toast.info('Buat RTV disimpan offline — akan disinkron saat online');
      } else {
        toast.error(e instanceof Error ? e.message : String(e));
      }
    }
    setCreatingRtvKey('');
  };

  const onReversalChanged = async () => {
    setReversalTick((t) => t + 1);
    invalidateGrn();
    invalidateHutangBadges();
    reload();
    const openId = str(doView?.id);
    if (!openId) return;
    try {
      const fresh = await queryClient.fetchQuery({
        queryKey: queryKeys.goodsReceipts.detail(openId),
        queryFn: () => fetchJson<JsonObject>(`/api/goods-receipts/${openId}`),
        staleTime: 0,
      });
      setDoView(fresh);
    } catch {
      setDoView(null);
    }
  };

  const doTotal = (g: JsonObject | null | undefined) => (asArray(g?.items) as JsonObject[]).reduce(
    (s, it) => s + num(it.qtyOrdered) * (parseInt(str(it.harga), 10) || 0),
    0,
  );

  const openPost = async (id: string) => {
    try {
      const data = await queryClient.fetchQuery({
        queryKey: queryKeys.goodsReceipts.detail(id),
        queryFn: () => fetchJson<JsonObject>(`/api/goods-receipts/${id}`),
      });
      setDetail(data);
      setOverReceiveReason('');
      const detailItems = asArray(data.items) as JsonObject[];
      const stokIds = detailItems.map((it) => str(it.localStokId)).filter(Boolean);
      const uomsByStok = stokIds.length
        ? await fetchProductUomsForIds(stokIds)
        : new Map<string, ProductUom[]>();
      const initQty: JsonObject = {};
      const initGudang: JsonObject = {};
      const initUom: Record<string, { uomId?: string; satuan?: string; factorToBase?: number }> = {};
      const initOrderedBase: Record<string, number> = {};
      for (const [idx, it] of detailItems.entries()) {
        const key = itemRowKey(it, idx);
        const embedded = it.product as JsonObject | undefined;
        initGudang[key] = str(it.gudangKode || embedded?.gudangKode, 'GKERING');
        const localStokId = str(it.localStokId);
        const resolved = resolveGrnReceiveLineUom({
          uoms: localStokId ? (uomsByStok.get(localStokId) || []) : [],
          uomId: str(it.uomId) || undefined,
          satuan: str(it.satuan) || undefined,
          qtyOrdered: it.qtyOrdered,
          qtyBase: it.qtyBase,
          factorToBase: it.factorToBase,
        });
        initQty[key] = resolved.qty;
        initOrderedBase[key] = resolved.qtyBase;
        initUom[key] = {
          uomId: resolved.uom?.id || str(it.uomId) || undefined,
          satuan: resolved.uom?.satuan || str(it.satuan) || undefined,
          factorToBase: resolved.factorToBase,
        };
      }
      setQtyMap(initQty);
      setGudangMap(initGudang);
      setUomMap(initUom);
      setOrderedBaseMap(initOrderedBase);
      setRejectQtyMap({});
      setRejectReasonMap({});
      setExpiryMap({});
      setSupplierLotMap({});
      setPhotos([]);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const postGrn = async () => {
    if (!detail) return;

    if (!isSignatureDraftReady(receiverDraft)) {
      toast.error('Isi signature dulu (Nama & NIK) lewat tombol Buat signature');
      setSigForm(receiverDraft.userName || receiverDraft.nik
        ? receiverDraft
        : loadSignatureDraft(GRN_RECEIVER_SIG_KEY));
      setSigOpen(true);
      return;
    }

    for (const [idx, it] of detailItems.entries()) {
      const key = itemRowKey(it, idx);
      const rejectQty = num(rejectQtyMap[key]);
      const reason = str(rejectReasonMap[key]).trim();
      if (rejectQty > 0 && !reason) {
        const nama = str(it.localNama) || str(it.vendorNama) || str(it.nama) || 'item';
        toast.error(`Isi alasan tolak untuk ${nama}`);
        return;
      }
    }

    const lotRequired = detail.lotExpiryRequired === true;
    const today = receiveDateIso();
    for (const [idx, it] of detailItems.entries()) {
      const key = itemRowKey(it, idx);
      if (num(qtyMap[key]) <= 0) continue;
      const nama = str(it.localNama) || str(it.vendorNama) || str(it.nama) || 'item';
      const expiry = str(expiryMap[key]).trim();
      if (expiry && expiry < today) {
        toast.error(`${nama} sudah kedaluwarsa (${expiry}) — tolak barangnya`);
        return;
      }
      if (!lotRequired) continue;
      if (!expiry && lineShelfLifeDays(it) == null) {
        toast.error(`Isi tanggal kedaluwarsa untuk ${nama} (masa simpan di master produk kosong)`);
        return;
      }
      if (lineRequiresLotNo(it) && !str(supplierLotMap[key]).trim()) {
        toast.error(`Isi no. lot pemasok untuk ${nama}`);
        return;
      }
    }

    const grnId = str(detail.id);
    setPosting(grnId);
    const items = detailItems.map((it, idx) => {
      const key = itemRowKey(it, idx);
      const uom = uomMap[key];
      const rejectQty = num(rejectQtyMap[key]);
      const reason = str(rejectReasonMap[key]).trim();
      const expiryDate = str(expiryMap[key]).trim();
      const supplierLotNo = str(supplierLotMap[key]).trim();
      return {
        lineId: it.lineId,
        lineIndex: idx,
        qty: num(qtyMap[key]),
        lokasiKode: str(gudangMap[key], 'GKERING'),
        uomId: uom?.uomId || str(it.uomId) || undefined,
        satuan: uom?.satuan || str(it.satuan) || undefined,
        ...(rejectQty > 0 ? { qtyRejected: rejectQty, rejectReason: reason } : {}),
        ...(expiryDate ? { expiryDate } : {}),
        ...(supplierLotNo ? { supplierLotNo } : {}),
      };
    }).filter((it) => it.qty > 0 || (it.qtyRejected ?? 0) > 0);

    try {
      const data = await postGrnMutation(grnId, items, photos, {
        userName: receiverDraft.userName.trim(),
        jabatan: receiverDraft.jabatan.trim() || undefined,
        nik: receiverDraft.nik.trim(),
      }, overReceiveReason);
      const from = supplierLabel(data);
      toast.success(`Barang diterima dari ${from} — stok diperbarui`);
      if (data.invoiceNotRequired || data.invoiceSync?.invoiceNotRequired) {
        toast.info('Semua barang ditolak — vendor tidak menerbitkan faktur, tidak ada hutang');
      } else if (data.noInvoice || data.invoiceSyncStatus === 'DONE') {
        toast.success(data.noInvoice ? `Faktur ${data.noInvoice} siap` : 'Faktur siap');
        invalidateHutangBadges();
      } else if (data.invoiceSync?.error || data.invoiceSyncStatus === 'FAILED') {
        toast.warning(`Faktur gagal: ${data.invoiceSync?.error || data.invoiceSyncError || 'cek sales.app'}`);
      } else if (data.invoiceSyncStatus === 'PENDING' || data.invoiceSync?.async) {
        // Legacy residual — jangan anggap sukses background.
        toast.warning('Faktur belum terbentuk — klik Buat faktur untuk sync ulang');
      }
      setDetail(null);
    } catch (e) {
      if (e instanceof OfflineQueuedError) {
        toast.info('Penerimaan disimpan offline — akan disinkron saat online');
        setDetail(null);
      } else {
        toast.error(e instanceof Error ? e.message : String(e));
        invalidateGrn();
        reload();
      }
    }
    setPosting('');
  };

  const renderGrnRow = (r: JsonObject) => {
    const rStatus = str(r.status);
    return (
    <tr
      key={str(r.id)}
      className="border-t cursor-pointer hover:bg-slate-50 transition-colors"
      onClick={() => openDoView(str(r.id))}
      title="Klik untuk lihat DO"
    >
      <td className="px-3 py-2 font-mono text-xs whitespace-nowrap">{str(r.noGRN)}</td>
      <td className="px-3 py-2 font-mono text-xs whitespace-nowrap">
        <span className="inline-flex items-center gap-1 text-blue-700 underline-offset-2 group-hover:underline">
          <FileText className="w-3.5 h-3.5 shrink-0" />
          {str(r.noDO)}
        </span>
      </td>
      <td className="px-3 py-2 text-xs max-w-[140px] truncate" title={supplierLabel(r)}>
        {supplierLabel(r)}
      </td>
      <td className="px-3 py-2 font-mono text-xs whitespace-nowrap">{invoiceSyncLabel(r)}</td>
      <td className="px-3 py-2 text-xs whitespace-nowrap" title="Tanggal permintaan kirim dari PO">
        {str(r.tanggalPermintaanKirim) ? formatDate(str(r.tanggalPermintaanKirim)) : '—'}
      </td>
      <td className="px-3 py-2 text-xs whitespace-nowrap" title="Tanggal aktual kirim (DO)">
        {str(r.tanggalAktualKirim || r.shippedAt || r.tanggal)
          ? formatDateTime(str(r.tanggalAktualKirim || r.shippedAt || r.tanggal))
          : '—'}
      </td>
      <td className="px-3 py-2 text-xs max-w-[160px] truncate" title={str(r.lokasi) || undefined}>
        {str(r.lokasi) || (rStatus === 'POSTED' ? '—' : '')}
      </td>
      <td className="px-3 py-2 text-center whitespace-nowrap">
        <div className="flex flex-col items-center gap-1">
          <span className={`inline-block px-2 py-0.5 rounded text-xs ${STATUS_STYLE[rStatus as keyof typeof STATUS_STYLE] || 'bg-slate-100'}`}>
            {STATUS_LABEL[rStatus as keyof typeof STATUS_LABEL] || rStatus}
          </span>
          {hasPendingRejectedItems(r) && (
            <span
              className="inline-block px-1.5 py-0.5 rounded text-[10px] font-medium bg-red-100 text-red-800"
              title="Ada item ditolak yang belum ditindaklanjuti — klik baris untuk buat RTV"
            >
              Item ditolak
            </span>
          )}
          {!!r.reversalPendingId && (
            <span
              className="inline-block px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-100 text-amber-800"
              title={`Pengajuan pembalik ${str(r.reversalPendingNo)} menunggu persetujuan`}
            >
              Pembalik diajukan
            </span>
          )}
        </div>
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        <div className="flex items-center justify-center gap-2" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => openDoView(str(r.id))}
            disabled={loadingDo === str(r.id)}
            title="Lihat DO"
            aria-label="Lihat DO"
            className="p-1.5 rounded text-slate-500 hover:bg-slate-100 hover:text-blue-700 disabled:opacity-50"
          >
            <Eye className="w-4 h-4" />
          </button>
          {rStatus === 'DRAFT' && (
            <Button size="sm" onClick={() => openPost(str(r.id))} disabled={posting === str(r.id)}>
              Terima Barang
            </Button>
          )}
          {needsInvoiceReplay(r) && (
            <Button
              size="sm"
              variant="outline"
              className="text-orange-700 border-orange-300 hover:bg-orange-50"
              disabled={replayingInvoice === str(r.id)}
              title="Buat ulang faktur di sales.app"
              onClick={() => replayInvoice(str(r.id), r.noGRN)}
            >
              <RefreshCw className={`w-3.5 h-3.5 mr-1 ${replayingInvoice === str(r.id) ? 'animate-spin' : ''}`} />
              Buat faktur
            </Button>
          )}
          {isUnresolvedGrn(rStatus) && (
            <Link href="/produk" className="text-amber-700 text-xs underline">Daftar di Master Produk</Link>
          )}
        </div>
      </td>
    </tr>
  );
  };

  return (
    <>
    <div className="p-4 md:p-6 space-y-4 min-w-0 max-w-full">
        <div className="flex flex-wrap items-start justify-between gap-3 min-w-0">
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-bold flex items-center gap-2"><PackageCheck className="w-6 h-6 shrink-0" /> Penerimaan Barang (GRN)</h1>
            <p className="text-sm text-slate-500">DO SHIPPED dari sales.app → GRN otomatis via webhook, atau tarik manual jika webhook terlewat</p>
            <p className="text-xs text-slate-400 mt-0.5">Klik baris untuk lihat detail DO dari supplier sebelum menerima barang</p>
          </div>
          <Button variant="outline" className="shrink-0" onClick={syncFromSales} disabled={syncing}>
            {syncing ? 'Menarik DO…' : 'Tarik DO dari sales.app'}
          </Button>
        </div>
        <OperationalScopeBar />
        {list.some((r) => isUnresolvedGrn(str(r.status))) && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-sm text-amber-900">
            <strong>{list.filter((r) => isUnresolvedGrn(str(r.status))).length} GRN</strong>
            {' '}memiliki produk vendor yang belum terdaftar di master produk lokal.
            {' '}Sinkron katalog dari <Link href="/integrasi" className="underline font-medium">Integrasi</Link>
            {' '}atau daftarkan manual di{' '}
            <Link href="/produk" className="underline font-medium">Master Produk</Link>.
          </div>
        )}
        {list.some(hasPendingRejectedItems) && (
          <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-sm text-red-900">
            <strong>{list.filter(hasPendingRejectedItems).length} GRN</strong>
            {' '}memiliki item ditolak yang belum ditindaklanjuti — lihat label{' '}
            <span className="inline-block px-1.5 py-0.5 rounded text-[10px] font-medium bg-red-100 text-red-800 align-middle">Item ditolak</span>
            {' '}di kolom Status:{' '}
            <strong>
              {list.filter(hasPendingRejectedItems).map((r) => str(r.noGRN)).join(', ')}
            </strong>
            . Klik baris GRN untuk lihat detail dan buat RTV (retur ke vendor).
          </div>
        )}
        <PendingGrnReversals refreshKey={reversalTick} onChanged={onReversalChanged} />
        {error && (
          <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 flex flex-wrap items-center justify-between gap-2">
            <span>{error}</span>
            <Button variant="outline" size="sm" onClick={() => void reload()}>Coba lagi</Button>
          </div>
        )}
        <div className="bg-white border rounded-lg overflow-x-auto max-w-full">
          <table className="w-full min-w-[1100px] text-sm">
            <thead className="bg-slate-100 text-xs uppercase text-slate-600">
              <tr>
                <th className="px-3 py-2 text-left whitespace-nowrap">No. GRN</th>
                <th className="px-3 py-2 text-left whitespace-nowrap">No. DO</th>
                <th className="px-3 py-2 text-left whitespace-nowrap">Supplier</th>
                <th className="px-3 py-2 text-left whitespace-nowrap">No. Invoice</th>
                <th className="px-3 py-2 text-left whitespace-nowrap">Minta kirim (PO)</th>
                <th className="px-3 py-2 text-left whitespace-nowrap">Aktual kirim</th>
                <th className="px-3 py-2 text-left whitespace-nowrap">Gudang</th>
                <th className="px-3 py-2 text-center whitespace-nowrap">Status</th>
                <th className="px-3 py-2 text-center whitespace-nowrap">Aksi</th>
              </tr>
            </thead>
            <tbody>
              {isLoading && <TableSkeleton rows={8} cols={9} />}
              {!isLoading && !list.length && (
                <tr><td colSpan={9} className="text-center py-10 text-slate-400">Belum ada GRN</td></tr>
              )}
              {!isLoading && list.length > 0 && (
                <VirtualTableBody
                  rows={list}
                  maxRows={520}
                  emptyRow={null}
                  renderRow={(r: JsonObject) => renderGrnRow(r)}
                />
              )}
            </tbody>
          </table>
          {hasMore && (
            <div className="p-3 border-t text-center">
              <Button variant="outline" size="sm" onClick={() => loadMore()} disabled={loadingMore}>
                {loadingMore ? 'Memuat…' : 'Muat lebih banyak'}
              </Button>
            </div>
          )}
        </div>
      </div>

      <Dialog open={!!detail} onOpenChange={(o) => !o && setDetail(null)}>
        <DialogContent className="max-w-4xl w-[min(100vw-2rem,56rem)]">
          <DialogHeader>
            <DialogTitle>Terima Barang — {str(detail?.noGRN)}</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-slate-500">
            DO: {str(detail?.noDO)}
            {supplierLabel(detail) !== '—' ? ` · Supplier: ${supplierLabel(detail)}` : ''}
            {' · '}Gudang mengikuti master produk (Kering/Basah tidak bisa dicampur)
          </p>
          <div className="space-y-2 max-h-80 overflow-y-auto">
            {detailItems.map((it, idx) => {
              const rowKey = itemRowKey(it, idx);
              const localStokId = str(it.localStokId);
              const uomRow = uomMap[rowKey];
              const rejectQty = num(rejectQtyMap[rowKey]);
              const factor = Number(uomRow?.factorToBase) > 0 ? Number(uomRow.factorToBase) : 1;
              const kirimSat = str(it.satuan).toUpperCase();
              const curSat = str(uomRow?.satuan || it.satuan).toUpperCase();
              /** Jangan percaya it.factorToBase/qtyBase mentah — pakai base hasil openPost atau qty kirim. */
              const maxQtyInCurrentUom = (() => {
                if (kirimSat && curSat === kirimSat) {
                  return Math.round(num(it.qtyOrdered) * 1000) / 1000;
                }
                const base = Number.isFinite(orderedBaseMap[rowKey])
                  ? orderedBaseMap[rowKey]
                  : reconcileLineQtyBase({
                    qtyOrdered: num(it.qtyOrdered),
                    orderedFactor: Number(it.factorToBase) > 0 ? Number(it.factorToBase) : factor,
                    qtyBaseHint: it.qtyBase,
                  });
                return Math.round((base / factor) * 1000) / 1000;
              })();
              return (
              <div key={rowKey} className="border rounded p-2 space-y-2">
              <div
                className="grid grid-cols-[minmax(0,1fr)_9rem_7rem_5.5rem] gap-3 items-end text-sm"
              >
                <div className="min-w-0">
                  <div className="font-medium truncate">{str(it.localNama) || str(it.vendorNama) || str(it.nama)}</div>
                  <div className="text-xs text-slate-500 truncate">{str(it.vendorKode)} · kirim: {formatNumber(num(it.qtyOrdered))} {str(it.satuan) || 'unit'}</div>
                </div>
                <div className="min-w-0 flex flex-col gap-1">
                  <Label className="text-xs block">Gudang</Label>
                  <div className={`h-9 px-2 flex items-center rounded-md border text-xs font-medium truncate ${
                    str(gudangMap[rowKey], 'GKERING') === 'GBASAH'
                      ? 'bg-blue-50 text-blue-800 border-blue-200'
                      : str(gudangMap[rowKey], 'GKERING') === 'GJANITOR'
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : 'bg-amber-50 text-amber-800 border-amber-200'
                  }`}>
                    {warehouseName(str(gudangMap[rowKey], 'GKERING'))}
                  </div>
                </div>
                <div className="min-w-0 flex flex-col gap-1">
                  <Label className="text-xs block">Satuan</Label>
                  {localStokId ? (
                    <LineUomSelect
                      stokId={localStokId}
                      uomId={uomRow?.uomId || str(it.uomId)}
                      onChange={(uom: ProductUom) => {
                        const prev = uomMap[rowKey];
                        const oldFactor = prev?.factorToBase;
                        const patched = patchQtyLineOnUomChange(
                          { qty: qtyMap[rowKey], factorToBase: oldFactor },
                          uom,
                        );
                        setUomMap({
                          ...uomMap,
                          [rowKey]: {
                            uomId: patched.uomId,
                            satuan: patched.satuan,
                            factorToBase: patched.factorToBase,
                          },
                        });
                        setQtyMap({ ...qtyMap, [rowKey]: patched.qty });
                        if (rejectQtyMap[rowKey] != null && str(rejectQtyMap[rowKey]) !== '') {
                          setRejectQtyMap({
                            ...rejectQtyMap,
                            [rowKey]: String(convertQtyBetweenUoms(
                              rejectQtyMap[rowKey],
                              oldFactor,
                              uom,
                            )),
                          });
                        }
                      }}
                    />
                  ) : (
                    <div className="h-9 px-2 flex items-center rounded-md border bg-slate-50 text-xs text-slate-500">
                      {str(it.satuan) || '—'}
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex flex-col gap-1">
                  <Label className="text-xs block">Qty terima</Label>
                  <Input
                    type="number"
                    min={0}
                    max={maxQtyInCurrentUom || undefined}
                    step="any"
                    className="h-9"
                    value={str(qtyMap[rowKey])}
                    onChange={(e) => setQtyMap({ ...qtyMap, [rowKey]: e.target.value })}
                  />
                </div>
              </div>
              <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3 items-end text-sm">
                <div className="min-w-0 flex flex-col gap-1">
                  <Label className="text-xs block text-red-600">Qty ditolak</Label>
                  <Input
                    type="number"
                    min={0}
                    max={maxQtyInCurrentUom || undefined}
                    step="any"
                    className="h-9"
                    value={str(rejectQtyMap[rowKey], '0')}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setRejectQtyMap({ ...rejectQtyMap, [rowKey]: raw });
                      const rejected = Math.min(Math.max(parseFloat(raw) || 0, 0), maxQtyInCurrentUom || Infinity);
                      const nextTerima = Math.max(0, Math.round((maxQtyInCurrentUom - rejected) * 1000) / 1000);
                      setQtyMap({ ...qtyMap, [rowKey]: String(nextTerima) });
                    }}
                  />
                </div>
                {rejectQty > 0 && (
                  <div className="min-w-0 flex flex-col gap-1">
                    <Label className="text-xs block text-red-600">Alasan tolak</Label>
                    <Input
                      className="h-9"
                      placeholder="mis. rusak, tidak sesuai pesanan"
                      value={rejectReasonMap[rowKey] || ''}
                      onChange={(e) => setRejectReasonMap({ ...rejectReasonMap, [rowKey]: e.target.value })}
                    />
                  </div>
                )}
              </div>
              {(() => {
                const lotRequired = detail?.lotExpiryRequired === true;
                const shelf = lineShelfLifeDays(it);
                const expiryRequired = lotRequired && shelf == null;
                const supplierLotRequired = lotRequired && lineRequiresLotNo(it);
                const shelfHint = shelf != null ? addShelfDays(receiveDateIso(), shelf) : null;
                return (
                  <div className="grid grid-cols-[10rem_minmax(0,1fr)] gap-3 items-end text-sm">
                    <div className="min-w-0 flex flex-col gap-1">
                      <Label className="text-xs block">
                        Kedaluwarsa{expiryRequired ? <span className="text-red-600"> *</span> : null}
                      </Label>
                      <Input
                        type="date"
                        className="h-9"
                        min={receiveDateIso()}
                        value={expiryMap[rowKey] || ''}
                        onChange={(e) => setExpiryMap({ ...expiryMap, [rowKey]: e.target.value })}
                      />
                    </div>
                    <div className="min-w-0 flex flex-col gap-1">
                      <Label className="text-xs block">
                        No. lot pemasok{supplierLotRequired ? <span className="text-red-600"> *</span> : null}
                      </Label>
                      <Input
                        className="h-9"
                        maxLength={64}
                        placeholder="dari label kemasan"
                        value={supplierLotMap[rowKey] || ''}
                        onChange={(e) => setSupplierLotMap({ ...supplierLotMap, [rowKey]: e.target.value })}
                      />
                    </div>
                    {!expiryMap[rowKey] && (
                      <p className="col-span-2 text-[11px] text-slate-500">
                        {shelfHint
                          ? `Kosong = ${shelfHint} (masa simpan ${shelf} hari)`
                          : lotRequired
                            ? 'Masa simpan belum diisi di master produk — tanggal kedaluwarsa wajib'
                            : 'Kosong = default +30 hari'}
                      </p>
                    )}
                  </div>
                );
              })()}
              </div>
              );
            })}
          </div>
          <PhotoUploadField
            label="Foto Terima Barang"
            hint="Opsional — bukti kondisi barang saat diterima (maks 5 foto)"
            photos={photos}
            onChange={setPhotos}
            maxPhotos={5}
            disabled={!!posting}
          />
          <div className="flex flex-col gap-1">
            <Label className="text-xs">Alasan lebih terima dari sisa PO</Label>
            <Input
              className="h-9"
              maxLength={300}
              placeholder="Wajib bila qty diterima melebihi sisa PO (disetujui Supervisor/Admin/Master)"
              value={overReceiveReason}
              onChange={(e) => setOverReceiveReason(e.target.value)}
            />
          </div>
          <DialogFooter className="flex-col sm:flex-row gap-2 sm:justify-between sm:items-center">
            <Button
              type="button"
              variant="outline"
              className="w-full sm:w-auto"
              disabled={!!posting}
              onClick={() => {
                setSigForm(isSignatureDraftReady(receiverDraft)
                  ? receiverDraft
                  : loadSignatureDraft(GRN_RECEIVER_SIG_KEY));
                setSigOpen(true);
              }}
            >
              <PenLine className="w-4 h-4 mr-1" /> Buat signature
              {isSignatureDraftReady(receiverDraft) ? (
                <span className="ml-1 text-[10px] font-normal text-green-700 hidden sm:inline">
                  ({receiverDraft.userName})
                </span>
              ) : null}
            </Button>
            <div className="flex w-full sm:w-auto gap-2 justify-end">
              <Button variant="outline" onClick={() => setDetail(null)}>Batal</Button>
              <Button
                onClick={postGrn}
                disabled={!!posting || !isSignatureDraftReady(receiverDraft)}
                className="bg-orange-500 hover:bg-orange-600"
                title={!isSignatureDraftReady(receiverDraft) ? 'Isi signature dulu (Nama & NIK)' : undefined}
              >
                {posting ? 'Menyimpan stok…' : 'Konfirmasi Terima'}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={sigOpen} onOpenChange={setSigOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Signature Penerima gudang</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-slate-600">
            Data ini di-stempel ke kolom Penerima gudang saat Anda menekan Konfirmasi Terima.
          </p>
          <div className="space-y-3 py-1">
            <div>
              <Label className="text-xs font-medium text-slate-600">Nama</Label>
              <Input
                value={sigForm.userName}
                onChange={(e) => setSigForm((s) => ({ ...s, userName: e.target.value }))}
                placeholder="Nama lengkap"
                autoComplete="name"
              />
            </div>
            <div>
              <Label className="text-xs font-medium text-slate-600">Jabatan</Label>
              <Input
                value={sigForm.jabatan}
                onChange={(e) => setSigForm((s) => ({ ...s, jabatan: e.target.value }))}
                placeholder="Contoh: Petugas Gudang"
              />
            </div>
            <div>
              <Label className="text-xs font-medium text-slate-600">NIK</Label>
              <Input
                value={sigForm.nik}
                onChange={(e) => setSigForm((s) => ({ ...s, nik: e.target.value }))}
                placeholder="Nomor induk karyawan"
                autoComplete="off"
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setSigOpen(false)}>
              Batal
            </Button>
            <Button
              type="button"
              onClick={() => {
                const next = {
                  userName: sigForm.userName.trim(),
                  jabatan: sigForm.jabatan.trim(),
                  nik: sigForm.nik.trim(),
                };
                if (!next.userName || !next.nik) {
                  toast.error('Nama dan NIK wajib diisi');
                  return;
                }
                setReceiverDraft(next);
                saveSignatureDraft(GRN_RECEIVER_SIG_KEY, next);
                setSigOpen(false);
                toast.success('Signature siap — tekan Konfirmasi Terima untuk menstempel');
              }}
            >
              Simpan signature
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!doView} onOpenChange={(o) => !o && setDoView(null)}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Truck className="w-5 h-5 text-orange-500" />
              Surat Jalan / DO — {str(doView?.noDO)}
            </DialogTitle>
          </DialogHeader>

          <div className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border bg-slate-50/70 p-3 text-sm">
            <div>
              <p className="text-[11px] uppercase tracking-wide text-slate-400">No. DO</p>
              <p className="font-mono font-medium">{str(doView?.noDO) || '—'}</p>
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wide text-slate-400">No. SO (sales.app)</p>
              <p className="font-mono font-medium">{str(doView?.noSO) || '—'}</p>
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wide text-slate-400">No. PO</p>
              <p className="font-mono font-medium">{str(doView?.noPO) || '—'}</p>
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wide text-slate-400">Supplier (tenant vendor)</p>
              <p className="font-medium">{supplierLabel(doView)}</p>
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wide text-slate-400">No. Invoice</p>
              <p className="font-mono font-medium">{str(doView?.noInvoice) || '—'}</p>
              {!str(doView?.noInvoice) && str(doView?.status) === 'DRAFT' && (
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Dibuat otomatis setelah klik Terima Barang (GRN POSTED).
                </p>
              )}
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wide text-slate-400">Minta kirim (PO)</p>
              <p className="font-medium">
                {str(doView?.tanggalPermintaanKirim)
                  ? formatDate(str(doView?.tanggalPermintaanKirim))
                  : '—'}
              </p>
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wide text-slate-400">Aktual kirim</p>
              <p className="font-medium">
                {str(doView?.tanggalAktualKirim || doView?.shippedAt || doView?.tanggal)
                  ? formatDateTime(str(doView?.tanggalAktualKirim || doView?.shippedAt || doView?.tanggal))
                  : '—'}
              </p>
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wide text-slate-400">Status</p>
              <span className={`inline-block px-2 py-0.5 rounded text-xs ${STATUS_STYLE[str(doView?.status) as keyof typeof STATUS_STYLE] || 'bg-slate-100'}`}>
                {STATUS_LABEL[str(doView?.status) as keyof typeof STATUS_LABEL] || str(doView?.status)}
              </span>
            </div>
          </div>

          <div className="border rounded-lg overflow-hidden mt-1">
            <table className="w-full text-xs">
              <thead className="bg-slate-100 text-slate-600 uppercase">
                <tr>
                  <th className="px-2 py-1.5 text-left">Kode</th>
                  <th className="px-2 py-1.5 text-left">Produk</th>
                  <th className="px-2 py-1.5 text-right">Qty kirim</th>
                  <th className="px-2 py-1.5 text-center">Satuan</th>
                  <th className="px-2 py-1.5 text-right">Harga</th>
                  <th className="px-2 py-1.5 text-right">Subtotal</th>
                </tr>
              </thead>
              <tbody>
                {(asArray(doView?.items) as JsonObject[]).map((it, idx) => (
                  <tr
                    key={itemRowKey(it, idx)}
                    className={`border-t border-slate-100 ${!it.localStokId ? 'bg-amber-50' : ''}`}
                  >
                    <td className="px-2 py-1.5 font-mono">{str(it.vendorKode) || str(it.localKode) || '—'}</td>
                    <td className="px-2 py-1.5">
                      {str(it.localNama) || str(it.vendorNama) || str(it.nama)}
                      {(str(it.expiryDate) || str(it.supplierLotNo)) && (
                        <div className="text-[11px] text-slate-500">
                          {str(it.expiryDate) ? `Exp ${formatDate(str(it.expiryDate))}` : null}
                          {str(it.expiryDate) && str(it.expirySource)
                            ? ` (${EXPIRY_SOURCE_LABEL[str(it.expirySource)] || str(it.expirySource)})`
                            : null}
                          {str(it.supplierLotNo) ? ` · Lot ${str(it.supplierLotNo)}` : null}
                        </div>
                      )}
                      {(asArray(it.lotQc) as JsonObject[]).map((lq) => (
                        <div key={str(lq.lotId)} className="text-[11px] mt-0.5 flex flex-wrap items-center gap-1">
                          <span className={`px-1.5 rounded ${LOT_QC_STYLE[str(lq.qcStatus)] || 'bg-slate-100 text-slate-700'}`}>
                            {LOT_QC_LABEL[str(lq.qcStatus)] || str(lq.qcStatus)}
                          </span>
                          <span className="font-mono text-slate-500">{str(lq.lotNo)}</span>
                          <span className="text-slate-500">
                            {formatNumber(num(lq.qtyRemaining))}/{formatNumber(num(lq.qty))} {str(lq.satuan)}
                          </span>
                          {str(lq.noInspeksi) && <span className="text-slate-500">· {str(lq.noInspeksi)}</span>}
                          {str(lq.qcRejectNoReturn) && <span className="text-orange-700">· {str(lq.qcRejectNoReturn)}</span>}
                          {str(lq.qcStatus) === 'QUARANTINE' && (
                            <Link href="/penerimaan/qc" className="text-emerald-700 underline">periksa</Link>
                          )}
                        </div>
                      ))}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{formatNumber(num(it.qtyOrdered))}</td>
                    <td className="px-2 py-1.5 text-center text-slate-500">{str(it.satuan) || '—'}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{it.harga ? formatIDR(num(it.harga)) : '—'}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">
                      {it.harga ? formatIDR(num(it.qtyOrdered) * (parseInt(str(it.harga), 10) || 0)) : '—'}
                    </td>
                  </tr>
                ))}
                {!asArray(doView?.items).length && (
                  <tr><td colSpan={6} className="text-center py-6 text-slate-400">Tidak ada item</td></tr>
                )}
              </tbody>
              {doTotal(doView) > 0 && (
                <tfoot>
                  <tr className="border-t bg-slate-50 font-semibold">
                    <td colSpan={5} className="px-2 py-1.5 text-right">Total nilai DO</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{formatIDR(doTotal(doView))}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>

          {asArray(doView?.photos).length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] uppercase tracking-wide text-slate-400">Foto Terima Barang</p>
              <div className="flex flex-wrap gap-2">
                {(asArray(doView?.photos) as string[]).map((src) => (
                  <a key={src} href={src} target="_blank" rel="noreferrer" className="block w-20 h-20 rounded-lg border overflow-hidden bg-slate-50">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={src} alt="Foto terima barang" className="w-full h-full object-cover" />
                  </a>
                ))}
              </div>
            </div>
          )}

          {(asArray(doView?.items) as JsonObject[]).some((it) => num(it.qtyRejected) > 0) && (
            <div className="space-y-1.5">
              <p className="text-[11px] uppercase tracking-wide text-red-500">Item ditolak</p>
              <div className="space-y-1">
                {(asArray(doView?.items) as JsonObject[]).filter((it) => num(it.qtyRejected) > 0).map((it, idx) => {
                  const lineId = str(it.lineId);
                  const rejectStatus = effectiveRejectStatus(it);
                  const rtvKey = `${str(doView?.id)}:${lineId}`;
                  return (
                    <div
                      key={itemRowKey(it, idx)}
                      className="text-xs bg-red-50 border border-red-200 rounded px-2 py-1.5 flex flex-wrap items-center justify-between gap-2"
                    >
                      <div>
                        <span className="font-medium">{str(it.localNama) || str(it.vendorNama) || str(it.nama)}</span>
                        {' · '}
                        <span className="text-red-700">{formatNumber(num(it.qtyRejected))} {str(it.satuan) || 'unit'} ditolak</span>
                        {str(it.rejectReason) ? <span className="text-slate-600"> — {str(it.rejectReason)}</span> : null}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium whitespace-nowrap ${
                          rejectStatus === 'PENDING' ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'
                        }`}
                        >
                          {REJECT_STATUS_LABEL[rejectStatus] || rejectStatus}
                        </span>
                        {rejectStatus === 'PENDING' && lineId && str(doView?.status) === 'POSTED' && !doView?.reversalPendingId && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 text-[11px] text-red-700 border-red-300 hover:bg-red-50"
                            disabled={creatingRtvKey === rtvKey}
                            onClick={() => createRtvFromReject(str(doView?.id), lineId, str(it.rejectReason) || 'Ditolak saat terima barang')}
                          >
                            {creatingRtvKey === rtvKey ? 'Membuat…' : 'Buat RTV'}
                          </Button>
                        )}
                        {rejectStatus !== 'PENDING' && str(it.rejectNoReturn) && (
                          <Link href="/retur-vendor" className="text-[11px] text-blue-700 underline whitespace-nowrap">
                            {str(it.rejectNoReturn)}
                          </Link>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {(str(doView?.status) === 'REVERSED' || !!doView?.reversalPendingId) && (
            <GrnReversalSection grn={doView} onChanged={onReversalChanged} />
          )}

          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={() => setDoView(null)}>Tutup</Button>
            {str(doView?.status) === 'POSTED' && !doView?.reversalPendingId && (
              <GrnReversalSection grn={doView} onChanged={onReversalChanged} />
            )}
            {str(doView?.status) === 'POSTED' && !!doView?.noDO && !doView?.reversalPendingId && (
              <Button
                variant="outline"
                className="text-orange-700 border-orange-300"
                disabled={replayingInvoice === str(doView.id)}
                onClick={() => replayInvoice(str(doView.id), doView.noGRN)}
              >
                <RefreshCw className={`w-4 h-4 mr-1 ${replayingInvoice === str(doView.id) ? 'animate-spin' : ''}`} />
                {doView.noInvoice ? 'Sinkron ulang faktur' : 'Buat faktur vendor'}
              </Button>
            )}
            {doView?.status === 'DRAFT' && (
              <Button
                className="bg-orange-500 hover:bg-orange-600"
                onClick={() => {
                  const id = str(doView.id);
                  setDoView(null);
                  openPost(id);
                }}
              >
                <PackageCheck className="w-4 h-4 mr-1" />
                Terima Barang
              </Button>
            )}
            {isUnresolvedGrn(str(doView?.status)) && (
              <Link href="/produk">
                <Button className="bg-amber-500 hover:bg-amber-600">Daftar produk di Master</Button>
              </Link>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
