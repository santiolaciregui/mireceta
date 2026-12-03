import assert from 'node:assert/strict';
import test from 'node:test';
import { WhatsAppAdapter } from './adapters/WhatsAppAdapter.js';
import { whatsAppChatText } from './WhatsAppMessageText.js';
import { NotificationService } from '../NotificationService.js';

const config = { phoneNumberId: 'phone-test', accessToken: 'token-test' };
const payload = { to: '5491112345678', body: 'Texto local de respaldo', templateCode: 'receta_ioma', templateLanguage: 'es_AR', variables: { patientName: 'Ana', orderId: 'REC-123' } };
test('successful template sends save the local body without fetching Meta template content', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests++;
    assert.equal(init.method, 'POST');
    assert.match(url, /\/messages$/);
    assert.equal(JSON.parse(String(init.body)).template.name, payload.templateCode);
    return Response.json({ messages: [{ id: 'sent' }] });
  });
  const result = await new WhatsAppAdapter().send(payload, config);
  assert.equal(result.success, true);
  assert.equal(result.messageText, payload.body);
  assert.equal(requests, 1);
});

test('direct-text fallback snapshots the actual body and does not fetch a template', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests++;
    assert.equal(init.method, 'POST');
    const body = JSON.parse(String(init.body));
    return body.type === 'text' ? Response.json({ messages: [{ id: 'text' }] }) : Response.json({ error: { message: 'Template rejected' } }, { status: 400 });
  });
  const result = await new WhatsAppAdapter().send(payload, config);
  assert.equal(result.messageText, payload.body);
  assert.equal(requests, 4);
});

test('failed sends have no successful snapshot and no template lookup', async t => {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    return Response.json({ error: { message: 'Rejected' } }, { status: 400 });
  });
  const result = await new WhatsAppAdapter().send({ ...payload, strictTemplate: true }, config);
  assert.equal(result.success, false);
  assert.equal(result.messageText, undefined);
  assert.match(whatsAppChatText(result, 'Intento local'), /No se pudo enviar/);
});

test('direct messages and webhook messages keep the exact body', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ messages: [{ id: 'sent' }], id: 'hook' }));
  const adapter = new WhatsAppAdapter();
  assert.equal((await adapter.send({ ...payload, templateCode: undefined }, config)).messageText, payload.body);
  assert.equal((await adapter.send(payload, { ...config, provider: 'custom_webhook', webhookUrl: 'https://example.test/hook' })).messageText, payload.body);
});

test('the saved local template supplies the rendered chat text and notification log', async t => {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    return Response.json({ messages: [{ id: 'sent' }] });
  });
  const service: any = new NotificationService();
  let logBody: string | undefined;
  let body = 'Hola {{patientName}}, tu receta {{orderId}} está lista.';
  Object.assign(service, {
    configRepo: { findByTenantAndChannel: async () => ({ isEnabled: true, credentials: config }) },
    templateRepo: { findByTenantAndCode: async () => ({ isActive: true, body }) },
    logRepo: { createLog: async (value: { body: string }) => { logBody = value.body; } },
  });
  const dto = { ...payload, tenantId: 'TEN-TEST', channel: 'whatsapp' };
  const first = await service.sendNotification(dto);
  assert.equal(whatsAppChatText(first, ''), 'Hola Ana, tu receta REC-123 está lista.');
  assert.equal(logBody, first.messageText);

  body = 'Ya podés consultar tu receta, {{patientName}}.';
  const next = await service.sendNotification(dto);
  assert.equal(whatsAppChatText(next, ''), 'Ya podés consultar tu receta, Ana.');
  assert.equal(logBody, next.messageText);
});
