/**
 * Beritahu sales.app bahwa customer membatalkan sisa kirim ulang barang tolakan GRN (short-close PO):
 * per vendor, tutup hak kirim ulang (qtyResendPending) baris SO vendor. Barang tolakan di vendor tetap
 * menunggu keputusan vendor (terima sebagai stok / hapuskan). Via IntegrationClient (Category A).
 */

import type { Db } from 'mongodb';
import { getIntegrationConfig } from '@/lib/api/integration-config';
import { getSalesApiKeyForVendor } from '@/lib/api/integration-links';
import { integrationCorrelationId } from '@/lib/api/integration-common';
import { createIntegrationClient } from '@/lib/integration/client';
import { IntegrationError } from '@/lib/integration/errors';
import type { JsonObject } from '@/types/json';

export type ResendCancelLine = {
  /** id baris PO customer (= customerPoLineId di baris SO vendor). */
  lineId: string;
  vendorTenantId: string;
  vendorKode?: string | null;
  qty: number;
};

/** customerPoLineId → lineId SO vendor, dari snapshot SO vendor yang tersimpan di PO. */
function vendorLineIdMap(po: Record<string, unknown>, vendorTenantId: string): Map<string, string> {
  const map = new Map<string, string>();
  const subs = (po.vendorSubmissions as JsonObject[] | undefined) || [];
  for (const sub of subs) {
    if (String(sub.vendorTenantId || '') !== vendorTenantId) continue;
    const items = ((sub.vendorSo as JsonObject | undefined)?.items as JsonObject[] | undefined) || [];
    for (const it of items) {
      if (it.customerPoLineId && it.lineId) map.set(String(it.customerPoLineId), String(it.lineId));
    }
  }
  return map;
}

export async function notifySalesResendCancelled(
  db: Db,
  po: Record<string, unknown>,
  lines: ResendCancelLine[],
  reason: string,
  eventId: string,
) {
  const tenantId = String(po.tenantId || 'default');
  const noPO = String(po.noPO || '');
  const customerPoId = String(po.id || '');
  const correlationId = String(po.correlationId || '').trim() || integrationCorrelationId(customerPoId, noPO);
  const client = createIntegrationClient(db);

  const byVendor = new Map<string, ResendCancelLine[]>();
  for (const l of lines) {
    if (!l.vendorTenantId || !(l.qty > 0)) continue;
    byVendor.set(l.vendorTenantId, [...(byVendor.get(l.vendorTenantId) || []), l]);
  }

  const done: JsonObject[] = [];
  const errors: JsonObject[] = [];
  for (const [vendorTenantId, vLines] of byVendor) {
    const apiKey = await getSalesApiKeyForVendor(db, tenantId, vendorTenantId);
    if (!apiKey) {
      errors.push({ vendorTenantId, error: 'API key vendor tidak tersedia' });
      continue;
    }
    const config = await getIntegrationConfig(db, tenantId, vendorTenantId);
    const vMap = vendorLineIdMap(po, vendorTenantId);
    try {
      const result = await client.cancelResendFromCustomerPo({
        salesAppUrl: config.salesAppUrl,
        apiKey,
        correlationId,
        idempotencyKey: `cpo-resend-cancel:${customerPoId || noPO}:${eventId}:${vendorTenantId}`,
        body: {
          customerTenantId: tenantId,
          vendorTenantId,
          customerPoId,
          noPO,
          reason,
          lines: vLines.map((l) => ({
            customerPoLineId: l.lineId,
            vendorLineId: vMap.get(l.lineId) || null,
            kode: l.vendorKode || null,
            qty: l.qty,
          })),
        },
      });
      done.push({ vendorTenantId, action: result.action, noSO: result.noSO || null, lines: result.lines as unknown as JsonObject[] });
    } catch (e) {
      const message = e instanceof IntegrationError ? e.message : (e instanceof Error ? e.message : String(e));
      errors.push({ vendorTenantId, error: message });
    }
  }
  return { done, errors, correlationId };
}
