/**
 * Wave-1/2 execution handlers — shared by legacy processJob and register-inventory.
 */

import type { Db } from 'mongodb';
import type { JsonObject } from '@/types/json';
import type { AuthContext } from '@/types/auth';
import { runCatalogSync } from '@/lib/api/catalog-sync-run';
import { getIntegrationConfig } from '@/lib/api/integration-config';
import { runHutangSyncPending } from '@/lib/api/hutang-sync-pending-run';
import { runPoVendorSyncPending } from '@/lib/api/po-vendor-sync-run';
import { processWebhookInboxEvent } from '@/lib/api/webhook-inbox-process';
import { runGrnInvoiceSyncJob } from '@/lib/api/bg-jobs';
import { runGrnPostSideEffects } from '@/lib/api/grn-post-side-effects-run';
import { runGrnSyncShipped } from '@/lib/api/grn-sync-shipped-run';
import { runHutangRepairJob } from '@/lib/api/hutang-repair-run';
import { runIntegrationReconcile } from '@/lib/api/integration-reconcile-run';
import { runAuditLogPurgeJob } from '@/lib/api/audit-purge-run';
import { runSandboxResetJob } from '@/lib/api/sandbox-purge';
import { getWorkerSandboxBlockReason } from '@/lib/api/sandbox-config';
import { AuthError, ValidationError } from '@/lib/execution/contracts/errors';

function catalogSyncFailureError(message: string): Error {
  const msg = String(message);
  if (/\b(401|403)\b/.test(msg) || /unauthorized/i.test(msg)) return new AuthError(msg);
  if (/belum di-pair/i.test(msg)) return new ValidationError(msg);
  return new Error(msg);
}

export async function executeWebhookInboxJob(
  db: Db,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { event, payload: webhookPayload, customerTenantId, vendorTenantId, dedupeKey } = payload;
  if (!event || !webhookPayload || !customerTenantId) {
    return { error: 'Payload webhook tidak lengkap' };
  }

  let result: Record<string, unknown>;
  let status = 'PROCESSED';
  let processError: string | null = null;

  try {
    result = await processWebhookInboxEvent(db, {
      event: String(event),
      payload: webhookPayload as JsonObject,
      customerTenantId: String(customerTenantId),
      vendorTenantId: vendorTenantId ? String(vendorTenantId) : undefined,
    });
  } catch (e) {
    status = 'FAILED';
    processError = e instanceof Error ? e.message : String(e);
    result = { error: processError };
  }

  if (dedupeKey) {
    await db.collection('webhook_inbox').updateOne(
      { dedupeKey: String(dedupeKey) },
      {
        $set: {
          status,
          result,
          processError,
          processedAt: new Date(),
        },
      },
    );
  }

  if (status === 'FAILED') return { error: processError, result };
  return { ok: true, result };
}

export async function executeCatalogSyncJob(
  db: Db,
  tenantId: string,
  jobId?: string,
): Promise<Record<string, unknown>> {
  const config = await getIntegrationConfig(db, tenantId);
  if (!config.salesApiKey) {
    throw new ValidationError('Belum di-pair dengan sales.app');
  }
  const result = await runCatalogSync(db, tenantId, config, { jobId });
  if ('error' in result && result.error) {
    // Offline/network stays as plain Error → TRANSIENT retry; auth → PERMANENT DLQ once.
    if (result.offline) {
      throw new Error(String(result.error));
    }
    throw catalogSyncFailureError(String(result.error));
  }
  return result as Record<string, unknown>;
}

export async function executeHutangSyncJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const replaySales = payload.replaySales === true;
  const scopeAuth = { tenantId } as AuthContext;
  return runHutangSyncPending(db, tenantId, scopeAuth, { replaySales });
}

export async function executePoVendorSyncJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const scopeAuth = { tenantId } as AuthContext;
  const poId = payload.poId ? String(payload.poId) : undefined;
  const vendorTenantId = payload.vendorTenantId ? String(payload.vendorTenantId) : undefined;
  return runPoVendorSyncPending(db, scopeAuth, { poId, vendorTenantId });
}

/** W1-2 slice 2: retry ENSURE_PUSH_CANCEL_SO drain only. */
export async function executeCancelSoPushRecoveryJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const poId = String(payload.poId || '').trim();
  if (!poId) {
    throw new ValidationError('poId wajib di payload CANCEL_SO_PUSH_RECOVERY');
  }
  const reason = payload.reason != null ? String(payload.reason) : null;
  const { drainEnsurePushCancelSo } = await import('@/lib/api/integration-outbox');
  const drained = await drainEnsurePushCancelSo(db, { tenantId, poId, reason });
  if (!drained.ok) {
    throw new Error(drained.error || 'ENSURE_PUSH_CANCEL_SO drain gagal');
  }
  return {
    ok: true,
    outboxId: drained.outboxId,
    alreadyDone: drained.alreadyDone,
    salesNotify: drained.salesNotify || null,
  };
}

export async function executeGrnInvoiceSyncJob(
  db: Db,
  tenantId: string,
  grnId: string,
  payload: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  if (!grnId?.trim()) return { error: 'grnId wajib untuk GRN_INVOICE_SYNC' };
  return runGrnInvoiceSyncJob(db, {
    id: 'platform',
    type: 'GRN_INVOICE_SYNC',
    tenantId,
    grnId,
    payload: payload as JsonObject,
    status: 'RUNNING',
  });
}

export async function executeGoodsReturnCnSyncJob(
  db: Db,
  tenantId: string,
  returnId: string,
  payload: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  if (!returnId?.trim()) return { error: 'returnId wajib untuk GOODS_RETURN_CN_SYNC' };
  const { runGoodsReturnCnSyncJob } = await import('@/lib/api/bg-jobs');
  return runGoodsReturnCnSyncJob(db, {
    id: 'platform',
    type: 'GOODS_RETURN_CN_SYNC',
    tenantId,
    payload: { ...payload, returnId } as JsonObject,
    status: 'RUNNING',
  });
}

export async function executeGrnPostSideEffectsJob(
  db: Db,
  tenantId: string,
  grnId: string,
): Promise<Record<string, unknown>> {
  if (!grnId?.trim()) return { error: 'grnId wajib untuk GRN_POST_SIDE_EFFECTS' };
  return runGrnPostSideEffects(db, tenantId, grnId);
}

export async function executeGrnSyncShippedJob(
  db: Db,
  tenantId: string,
): Promise<Record<string, unknown>> {
  return runGrnSyncShipped(db, tenantId);
}

export async function executeGrnResolveProductsJob(
  db: Db,
  tenantId: string,
): Promise<Record<string, unknown>> {
  const { runGrnResolveProducts } = await import('@/lib/api/grn-resolve-products-run');
  return runGrnResolveProducts(db, tenantId);
}

export async function executeHutangRepairJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return runHutangRepairJob(db, { tenantId, payload: payload as JsonObject });
}

export async function executeHutangBackfillJob(
  db: Db,
  tenantId: string,
): Promise<Record<string, unknown>> {
  const { backfillLegacyVendorInvoices } = await import('@/lib/api/migrate-hutang-approval');
  const { backfillHutangVarianceFields } = await import('@/lib/api/hutang-variance-enrich');
  const legacy = await backfillLegacyVendorInvoices(db, tenantId);
  const variance = await backfillHutangVarianceFields(db, tenantId);
  return { legacy, variance };
}

export async function executeIntegrationReconcileJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // Frequent sweeper: only unstick GRN invoice PENDING (permanent async completion).
  if (payload.grnInvoiceSweepOnly === true) {
    const { sweepAllStuckGrnInvoiceSyncs } = await import('@/lib/api/grn-invoice-sync-recover');
    return { ...(await sweepAllStuckGrnInvoiceSyncs(db, { limit: Number(payload.limit) || 40 })) };
  }

  const allTenants = payload.allTenants === true;
  if (allTenants) {
    const tenants = await db.collection('tenants').find({}).project({ id: 1 }).toArray();
    if (tenants.length === 0) {
      return { ...(await runIntegrationReconcile(db, 'system')) };
    }
    const results: Record<string, unknown>[] = [];
    for (const t of tenants) {
      results.push({ ...(await runIntegrationReconcile(db, String(t.id))) });
    }
    return { tenants: results.length, results };
  }
  return { ...(await runIntegrationReconcile(db, tenantId)) };
}

export async function executeProductEnrichmentSyncJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { runProductEnrichmentSyncJob } = await import('@/lib/api/product-enrichment-recover');
  return runProductEnrichmentSyncJob(db, { tenantId, payload });
}

export async function executeInventoryReconJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { runReconJobPayload } = await import('@/lib/recon/run');
  return runReconJobPayload(db, tenantId, payload);
}

export async function executePoVendorAvailabilityRefreshJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { runPoVendorAvailabilityRefresh } = await import('@/lib/api/cpo-vendor-availability');
  return runPoVendorAvailabilityRefresh(db, { ...payload, tenantId });
}

export async function executePoArrivalRiskAlertJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { runPoArrivalRiskAlert } = await import('@/lib/api/po-arrival-risk');
  return runPoArrivalRiskAlert(db, { ...payload, tenantId });
}

export async function executeNotificationOutboxDrainJob(
  db: Db,
): Promise<Record<string, unknown>> {
  const { drainNotificationOutbox } = await import('@/lib/notifications/telegram');
  return drainNotificationOutbox(db, { limit: 100 });
}

export async function executeCustomerTaxProfilePushJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { runCustomerTaxProfilePushJob } = await import('@/lib/api/customer-tax-profile-push');
  return runCustomerTaxProfilePushJob(db, { tenantId, payload: payload as JsonObject });
}

export async function executeVendorLineDecisionPushJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { runVendorLineDecisionPushJob } = await import('@/lib/api/vendor-line-decision-push');
  return runVendorLineDecisionPushJob(db, tenantId, payload);
}

export async function executeHutangPaymentPushJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { runHutangPaymentPushJob } = await import('@/lib/api/hutang-payment-push');
  return runHutangPaymentPushJob(db, tenantId, payload);
}

export async function executeResendCancelPushJob(
  db: Db,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { runResendCancelPushJob } = await import('@/lib/api/resend-cancel-push');
  return runResendCancelPushJob(db, tenantId, payload);
}

export async function executeAuditLogPurgeJob(
  db: Db,
): Promise<Record<string, unknown>> {
  return runAuditLogPurgeJob(db);
}

export async function executeSandboxResetJob(
  db: Db,
  payload: Record<string, unknown>,
  jobId?: string,
): Promise<Record<string, unknown>> {
  const block = getWorkerSandboxBlockReason();
  if (block) return { error: block };

  return runSandboxResetJob(db, {
    tenantId: payload.tenantId ? String(payload.tenantId) : undefined,
    includeSales: payload.includeSales !== false,
    preserveJobId: jobId,
    profile: payload.profile as string | undefined,
  });
}
