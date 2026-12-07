/**
 * Contract: customer batal sisa kirim ulang tolakan GRN → Sales customer-po/resend-cancel (Des 2026).
 * @see sales/docs/architecture/INTEGRATION-CONTRACT-SPEC.md
 */
import { describe, expect, it, vi } from 'vitest';
import { IntegrationClient } from '@/lib/integration/client';
import type { IntegrationTransport, TransportResponse } from '@/lib/integration/transport/types';
import { IntegrationError } from '@/lib/integration/errors';

function mockDb() {
  const commands: Record<string, unknown>[] = [];
  return {
    commands,
    collection(name: string) {
      if (name !== 'integration_commands') {
        return {
          insertOne: vi.fn(),
          updateOne: vi.fn(),
          findOne: vi.fn(),
        };
      }
      return {
        insertOne: async (doc: Record<string, unknown>) => {
          commands.push(doc);
          return { insertedId: doc.id };
        },
        updateOne: async (filter: { id: string }, update: { $set: Record<string, unknown> }) => {
          const row = commands.find((c) => c.id === filter.id);
          if (row) Object.assign(row, update.$set);
          return { matchedCount: row ? 1 : 0 };
        },
        findOne: async (filter: { id: string }) => commands.find((c) => c.id === filter.id) || null,
      };
    },
  };
}

function jsonResponse(status: number, body: Record<string, unknown>): TransportResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('contract: CancelResendFromCustomerPo (customer-po/resend-cancel)', () => {
  it('200 + header Category A + body baris; action wajib', async () => {
    const db = mockDb();
    const transport: IntegrationTransport = {
      request: async (req) => {
        expect(req.url).toBe('http://sales:3000/api/v1/integrations/customer-po/resend-cancel');
        expect(req.method).toBe('POST');
        expect(req.pool).toBe('po');
        expect(req.headers?.['Idempotency-Key']).toBe('cpo-resend-cancel:po-1:ev-1:vendor-a');
        expect(req.headers?.['X-Correlation-Id']).toBeTruthy();
        const body = JSON.parse(String(req.body));
        expect(body).toMatchObject({ customerPoId: 'po-1', lines: [{ customerPoLineId: 'c1', vendorLineId: 'v1', qty: 6 }] });
        return jsonResponse(200, { action: 'applied', salesOrderId: 'so-1', noSO: 'SO-1', lines: [{ lineId: 'v1', cancelled: 6 }] });
      },
    };
    const client = new IntegrationClient(db as never, transport);
    const r = await client.cancelResendFromCustomerPo({
      salesAppUrl: 'http://sales:3000', apiKey: 'sk', idempotencyKey: 'cpo-resend-cancel:po-1:ev-1:vendor-a',
      body: { customerTenantId: 'sppg', vendorTenantId: 'vendor-a', customerPoId: 'po-1', reason: 'batal', lines: [{ customerPoLineId: 'c1', vendorLineId: 'v1', qty: 6 }] },
    });
    expect(r).toMatchObject({ action: 'applied', noSO: 'SO-1', lines: [{ lineId: 'v1', cancelled: 6 }] });
    expect(db.commands[0]).toMatchObject({ commandType: 'CancelResendFromPo', status: 'SUCCEEDED' });
  });

  it('respons tanpa action → VALIDATION; 4xx diteruskan sebagai IntegrationError', async () => {
    const mk = (status: number, body: Record<string, unknown>) => new IntegrationClient(mockDb() as never, { request: async () => jsonResponse(status, body) });
    const input = { salesAppUrl: 'http://sales:3000', apiKey: 'sk', idempotencyKey: 'k', body: {} };
    await expect(mk(200, {}).cancelResendFromCustomerPo(input)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(mk(403, { error: 'Vendor tidak terhubung', code: 'VENDOR_NOT_LINKED' }).cancelResendFromCustomerPo(input)).rejects.toBeInstanceOf(IntegrationError);
  });
});
