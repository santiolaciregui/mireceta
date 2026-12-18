import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

const statuses = ['sent', 'failed', 'delivered', 'read'] as const;
type DeliveryStatus = typeof statuses[number];

export interface WhatsAppDeliveryEvent {
  messageId: string;
  status: DeliveryStatus;
  at: Date;
  errorCodes: number[];
}

export interface WhatsAppDeliveryRecord {
  _id: string;
  sent?: Date;
  failed?: Date;
  delivered?: Date;
  read?: Date;
  errorCodes?: number[];
}

export function captureWhatsAppWebhookBody(req: Request, _res: unknown, body: Buffer) {
  if (req.headers['x-hub-signature-256']) req.whatsAppWebhookBody = body;
}

declare global {
  namespace Express {
    interface Request {
      whatsAppWebhookBody?: Buffer;
    }
  }
}

export function verifyWhatsAppSignature(body: Buffer | undefined, signature: string | undefined, secret: string) {
  if (!body || !signature || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

export function parseWhatsAppDeliveryEvents(body: unknown): WhatsAppDeliveryEvent[] {
  const payload = body as { object?: unknown; entry?: unknown[] } | null;
  if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return [];

  const events: WhatsAppDeliveryEvent[] = [];
  for (const entry of payload.entry as Array<{ changes?: Array<{ field?: string; value?: { statuses?: unknown[] } }> } | null>) {
    if (!Array.isArray(entry?.changes)) continue;
    for (const change of entry.changes) {
      if (change?.field !== 'messages' || !Array.isArray(change.value?.statuses)) continue;
      for (const value of change.value.statuses) {
        const status = value as { id?: unknown; status?: DeliveryStatus; timestamp?: unknown; errors?: Array<{ code: number }> } | null;
        if (typeof status?.id !== 'string' || !/^wamid\.[a-z0-9_+=/-]{1,1024}$/i.test(status.id)
          || !status.status || !statuses.includes(status.status)
          || typeof status.timestamp !== 'string' || !/^\d{1,12}$/.test(status.timestamp)) continue;
        const errorCodes = status.status === 'failed' && Array.isArray(status.errors)
          ? [...new Set(status.errors.map(error => error?.code).filter(Number.isSafeInteger))].slice(0, 20)
          : [];
        events.push({ messageId: status.id, status: status.status, at: new Date(Number(status.timestamp) * 1000), errorCodes });
      }
    }
  }
  return events;
}

export function getWhatsAppDeliveryStatus(record: WhatsAppDeliveryRecord) {
  if (record.read) return { status: 'read' as const, at: record.read };
  if (record.delivered) return { status: 'delivered' as const, at: record.delivered };
  if (record.failed) return { status: 'failed' as const, at: record.failed, errorCodes: record.errorCodes };
  if (record.sent) return { status: 'sent' as const, at: record.sent };
}
