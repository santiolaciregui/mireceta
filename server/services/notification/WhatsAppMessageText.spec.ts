/** US-017, 2026-11-17: Verify snapshots against mocked Meta responses and final accepted payloads. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { WhatsAppAdapter } from './adapters/WhatsAppAdapter.js';
import { renderMetaTemplate, whatsAppChatText } from './WhatsAppMessageText.js';
import { NotificationService } from '../NotificationService.js';

const config = { phoneNumberId: 'phone-test', accessToken: 'token-test', businessAccountId: 'waba-test' };
const payload = { to: '5491112345678', body: 'Local text that is not the template', templateCode: 'receta_ioma', templateLanguage: 'es_AR', variables: { patientName: 'Ana', orderId: 'REC-123' } };
const sent = { name: 'receta_ioma', language: { code: 'es_AR' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }, { type: 'text', text: 'REC-123' }] }] };
const template = { name: 'receta_ioma', language: 'es_AR', components: [{ type: 'HEADER', text: 'Receta IOMA' }, { type: 'BODY', text: 'Hola {{1}}, tu receta {{2}} está lista.' }, { type: 'FOOTER', text: 'Mi Receta' }, { type: 'BUTTONS', buttons: [{ text: 'Consultar' }] }] };
const expected = 'Receta IOMA\n\nHola Ana, tu receta REC-123 está lista.\n\nMi Receta\n\nConsultar';

test('renders Meta header, positional body variables, footer and button labels', () => {
  assert.equal(renderMetaTemplate(template, sent), expected);
});

test('renders named parameters from the actual template payload without recursive interpolation', () => {
  assert.equal(renderMetaTemplate({ ...template, components: [{ type: 'BODY', text: 'Hola {{name}}: {{value}}' }] }, {
    ...sent, components: [{ type: 'body', parameters: [{ type: 'text', parameter_name: 'name', text: 'Ana' }, { type: 'text', parameter_name: 'value', text: '{{name}}' }] }],
  }), 'Hola Ana: {{name}}');
});

test('refuses mismatched language, missing body, unresolved parameters and unsupported components', () => {
  for (const invalid of [
    { ...template, language: 'es' },
    { ...template, name: 'other' },
    { ...template, components: [] },
    { ...template, components: [{ type: 'BODY', text: '{{3}}' }] },
    { ...template, components: [{ type: 'BODY', text: '{{name}}' }] },
    { ...template, components: [...template.components, { type: 'CAROUSEL' }] },
  ]) assert.equal(renderMetaTemplate(invalid, sent), null);
});

test('adapter retrieves the exact accepted Meta template, never the local fallback text', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(url);
    if (init.method === 'POST') return Response.json({ messages: [{ id: 'wamid.test' }] });
    assert.ok(url.startsWith('https://graph.facebook.com/v21.0/waba-test/message_templates?'));
    assert.equal(new URL(url).searchParams.get('name'), 'receta_ioma');
    assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer token-test');
    assert.ok(init.signal);
    return Response.json({ data: [{ ...template, language: 'es' }, template] });
  });
  const result = await new WhatsAppAdapter().send(payload, config);
  assert.equal(result.messageText, expected);
  assert.equal(result.success, true);
  assert.equal(requests.length, 2);
});

test('snapshot follows the language accepted after retry, not the initially requested language', async t => {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      return body.template.language.code === 'es'
        ? Response.json({ messages: [{ id: 'accepted-es' }] })
        : Response.json({ error: { message: 'Wrong language' } }, { status: 400 });
    }
    return Response.json({ data: [template, { ...template, language: 'es', components: [{ type: 'BODY', text: 'Aceptada {{1}}' }] }] });
  });
  const result = await new WhatsAppAdapter().send(payload, config);
  assert.equal(result.messageText, 'Aceptada Ana');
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

for (const scenario of ['forbidden', 'network', 'timeout', 'missing', 'malformed', 'unresolved'] as const) {
  test(`successful sends remain successful when template content is ${scenario}`, async t => {
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') return Response.json({ messages: [{ id: 'sent' }] });
      if (scenario === 'network') throw new Error('Offline');
      if (scenario === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
      if (scenario === 'forbidden') return Response.json({}, { status: 403 });
      if (scenario === 'malformed') return new Response('not JSON');
      return Response.json({ data: scenario === 'missing' ? [] : [{ ...template, components: [{ type: 'BODY', text: '{{99}}' }] }] });
    });
    const result = await new WhatsAppAdapter().send(payload, config);
    assert.equal(result.success, true);
    assert.match(result.messageText!, /receta_ioma \(es_AR\).*No se pudo obtener/);
    assert.ok(!result.messageText!.includes(payload.body));
  });
}

test('missing WABA returns an explicit marker without extra requests', async t => {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    return Response.json({ messages: [{ id: 'sent' }] });
  });
  const result = await new WhatsAppAdapter().send(payload, { ...config, businessAccountId: ' ' });
  assert.equal(result.success, true);
  assert.match(result.messageText!, /No se pudo obtener/);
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

test('notification log stores the provider snapshot rather than the local template', async () => {
  const service: any = new NotificationService();
  let log: any;
  Object.assign(service, {
    configRepo: { findByTenantAndChannel: async () => ({ isEnabled: true, credentials: config }) },
    templateRepo: { findByTenantAndCode: async () => ({ isActive: true, body: 'Different local copy' }) },
    registry: { getAdapter: () => ({ send: async () => ({ success: true, messageText: expected }) }) },
    logRepo: { createLog: async (value: any) => { log = value; } },
  });
  await service.sendNotification({ ...payload, tenantId: 'TEN-TEST', channel: 'whatsapp' });
  assert.equal(log.body, expected);
});
