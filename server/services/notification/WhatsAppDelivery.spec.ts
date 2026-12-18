import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { getWhatsAppDeliveryStatus, parseWhatsAppDeliveryEvents, verifyWhatsAppSignature } from './WhatsAppDelivery.js';

test('extracts status events from a batch and ignores malformed or unrelated entries', () => {
  const statuses = [
    { id: 'wamid.example=', status: 'failed', timestamp: '1797458700', errors: [{ code: 131026 }, { code: 131026 }] },
    { id: 'wamid.example=', status: 'delivered', timestamp: '1797458710' },
    { id: 'wamid.invalid', status: 'read', timestamp: 'yesterday' },
    { id: 'arbitrary-id', status: 'read', timestamp: '1797458710' },
    null
  ];

  assert.deepEqual(parseWhatsAppDeliveryEvents({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { statuses } }, { field: 'other', value: { statuses } }] }]
  }), [
    { messageId: 'wamid.example=', status: 'failed', at: new Date(1797458700000), errorCodes: [131026] },
    { messageId: 'wamid.example=', status: 'delivered', at: new Date(1797458710000), errorCodes: [] }
  ]);
});

test('late statuses do not replace delivery or read confirmation', () => {
  const sent = new Date('2026-12-16T22:04:29Z');
  const delivered = new Date('2026-12-16T22:04:35Z');
  const read = new Date('2026-12-16T22:05:00Z');
  const failed = new Date('2026-12-16T22:05:30Z');
  const record = { _id: 'wamid.example=', sent, failed, errorCodes: [131026] };
  assert.deepEqual(getWhatsAppDeliveryStatus(record), { status: 'failed', at: failed, errorCodes: [131026] });
  assert.deepEqual(getWhatsAppDeliveryStatus({ ...record, delivered }), { status: 'delivered', at: delivered });
  assert.deepEqual(getWhatsAppDeliveryStatus({ ...record, delivered, read }), { status: 'read', at: read });
});

test('checks the exact request bytes against the Meta signature', () => {
  const secret = 'test-secret';
  const body = Buffer.from('{ "object": "whatsapp_business_account" }');
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyWhatsAppSignature(body, signature, secret), true);
  assert.equal(verifyWhatsAppSignature(Buffer.from('{"object":"whatsapp_business_account"}'), signature, secret), false);
  assert.equal(verifyWhatsAppSignature(body, undefined, secret), false);
});
