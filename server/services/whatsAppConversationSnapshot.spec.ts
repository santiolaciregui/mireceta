/** US-017, 2026-11-17: Verify one matching WhatsApp snapshot across patient conversation entry points. */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ChatService } from './ChatService.js';
import { OrderService } from './OrderService.js';
import { NotificationService, notificationService } from './NotificationService.js';
import { auditLogService } from './AuditLogService.js';
import { Patient } from '../models/Patient.js';
import { Order } from '../models/Order.js';

const staff = { role: 'medico', name: 'Doctora', tenantId: 'TEN-TEST' };
function fixture(t: TestContext) {
  t.mock.method(auditLogService, 'log', async () => undefined);
  let patientSaves = 0;
  const patient: any = new Patient({ id: 'PAT-TEST', tenantId: 'TEN-TEST', dni: '12345678', name: 'Ana', phone: '5491112345678', messages: [] });
  patient.save = async () => { patientSaves++; return patient; };
  const order: any = {
    id: 'REC-TEST', tenantId: 'TEN-TEST', patientName: 'Ana', patientDni: '12345678',
    patientPhone: patient.phone, status: 'En revisión', messages: [], auditLog: [],
  };
  let orderSaves = 0;
  const orderRepo = {
    findById: async () => order,
    findByPatientDnis: async () => [order],
    update: async (_id: string, update: any) => { orderSaves++; Object.assign(order, update); return order; },
  };
  const patientRepo = { findByDni: async (dni: string, tenant: string) => {
    assert.equal(dni, patient.dni);
    assert.equal(tenant, 'TEN-TEST');
    return patient;
  } };
  const chat: any = new ChatService();
  const orders: any = new OrderService();
  Object.assign(chat, { orderRepo, patientRepo });
  Object.assign(orders, { orderRepo, patientRepo, refreshPendingOrderLimitAlert: async () => undefined });
  return { patient, order, chat, orders, counts: () => ({ patientSaves, orderSaves }) };
}

for (const kind of ['template', 'direct', 'image', 'failed', 'no-phone'] as const) {
  test(`staff chat persists a single ${kind} dispatch snapshot in both patient and order`, async t => {
    const f = fixture(t);
    const actual = kind === 'direct' ? 'Receta #REC-TEST\nTexto escrito' : 'Texto real de Meta, con saludo y pie';
    f.chat.notificationService = {
      sendDoctorInquiryWhatsApp: async () => kind === 'failed' ? { success: false } : { success: true, messageText: actual },
    };
    if (kind === 'no-phone') { f.patient.phone = ''; f.order.patientPhone = ''; }
    const result = await f.chat.sendMessage('12345678', {
      id: 'MSG-OUT', text: 'Texto escrito',
      ...(kind === 'image' ? { fileUrl: 'data:image/png;base64,AA==', fileType: 'image', fileName: 'photo.png' } : {}),
    }, staff);
    assert.equal(f.patient.messages.length, 1);
    assert.equal(f.order.messages.length, 1);
    assert.equal(result.messages.length, 1);
    assert.deepEqual(f.counts(), { patientSaves: 1, orderSaves: 1 });
    const expected = kind === 'failed' || kind === 'no-phone'
      ? 'No se pudo enviar el mensaje por WhatsApp.\n\nTexto escrito' : actual;
    assert.equal(f.patient.messages[0].text, expected);
    assert.equal(f.order.messages[0].text, expected);
    assert.equal(result.messages[0].text, expected);
    if (kind === 'image') assert.equal(result.messages[0].fileUrl, 'data:image/png;base64,AA==');
  });
}

for (const recipeType of ['IOMA', 'PAMI', 'PDF', 'link'] as const) {
  test(`first ${recipeType} emission and resend use the accepted template snapshot`, async t => {
    const f = fixture(t);
    let sends = 0;
    t.mock.method(notificationService, 'sendRecipeIssuedWhatsApp', async () => ({ success: true, messageText: `Meta ${recipeType} ${++sends}` }));
    const recipe = recipeType === 'link'
      ? { recipeFiles: [{ url: 'https://example.test/recipe', name: 'Receta', kind: 'link' }] }
      : { recipePdfUrl: recipeType === 'PDF' ? 'https://example.test/recipe.pdf' : recipeType };
    await f.orders.updateOrder(f.order.id, { status: 'Emitida', ...recipe }, staff);
    assert.equal(f.order.messages.at(-1).text, `Meta ${recipeType} 1`);
    assert.equal(f.patient.messages.at(-1).text, `Meta ${recipeType} 1`);
    assert.equal(f.order.messages.length, 1);
    assert.equal(f.patient.messages.length, 1);
    if (recipeType === 'IOMA' || recipeType === 'PAMI') assert.equal(f.order.messages[0].fileUrl, undefined);
    const res = await f.orders.sendRecipeLink(f.order.id, 'whatsapp', staff);
    assert.equal(res.success, true);
    assert.equal(f.order.messages.at(-1).text, `Meta ${recipeType} 2`);
    assert.equal(f.patient.messages.at(-1).text, `Meta ${recipeType} 2`);
    assert.equal(f.order.messages.length, 2);
    assert.equal(f.patient.messages.length, 2);
  });
}

test('updated recipe notification uses the actual dispatch rather than the local update wording', async t => {
  const f = fixture(t);
  f.order.status = 'Emitida';
  f.order.recipePdfUrl = 'https://example.test/old.pdf';
  t.mock.method(notificationService, 'sendRecipeIssuedWhatsApp', async () => ({ success: true, messageText: 'Receta emitida: Meta actualizado' }));
  await f.orders.updateOrder(f.order.id, { recipePdfUrl: 'https://example.test/new.pdf', notifyPatient: true }, staff);
  assert.equal(f.order.messages.at(-1).text, 'Receta emitida: Meta actualizado');
  assert.equal(f.patient.messages.at(-1).text, 'Receta emitida: Meta actualizado');
});

test('rejection records the exact notification once in patient and order', async t => {
  const f = fixture(t);
  t.mock.method(notificationService, 'sendRecipeRejectedWhatsApp', async () => ({ success: true, messageText: 'Meta: solicitud rechazada y devolución' }));
  await f.orders.updateOrder(f.order.id, { status: 'Rechazada', doctorNotes: 'Motivo local' }, staff);
  assert.equal(f.order.messages.at(-1).text, 'Meta: solicitud rechazada y devolución');
  assert.equal(f.patient.messages.at(-1).text, f.order.messages.at(-1).text);
});

test('legacy order chat replaces the new message on Mongoose documents without duplicating it', async t => {
  const f = fixture(t);
  const doc = new Order({ ...f.order, messages: [] });
  f.orders.orderRepo.findById = async () => doc;
  f.orders.orderRepo.update = async (_id: string, value: any) => value;
  t.mock.method(notificationService, 'sendDoctorInquiryWhatsApp', async () => ({ success: true, messageText: 'Meta: consulta enviada' }));
  const result = await f.orders.updateOrder(f.order.id, { messages: [{ id: 'MSG-LEGACY', sender: 'medico', senderName: 'Dra.', timestamp: new Date().toISOString(), text: 'Borrador' }] }, staff);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].text, 'Meta: consulta enviada');
  assert.equal(f.patient.messages.length, 1);
  assert.equal(f.patient.messages[0].text, 'Meta: consulta enviada');
});

test('email-only emission preserves the local conversation and does not dispatch WhatsApp', async t => {
  const f = fixture(t);
  f.order.deliveryMethod = 'email'; f.order.patientEmail = 'patient@example.test';
  t.mock.method(notificationService, 'sendRecipeIssuedWhatsApp', async () => { assert.fail('WhatsApp must not be used'); });
  t.mock.method(notificationService, 'sendRecipeIssuedEmail', async () => ({ success: true }));
  await f.orders.updateOrder(f.order.id, { status: 'Emitida', recipePdfUrl: 'IOMA' }, staff);
  assert.match(f.order.messages.at(-1).text, /transmitida a la red de farmacias/);
});

test('failed emission and resend never claim a successful WhatsApp send', async t => {
  const f = fixture(t);
  t.mock.method(notificationService, 'sendRecipeIssuedWhatsApp', async () => ({ success: false, error: 'Rejected' }));
  await f.orders.updateOrder(f.order.id, { status: 'Emitida', recipePdfUrl: 'IOMA' }, staff);
  assert.match(f.order.messages.at(-1).text, /^No se pudo enviar/);
  const result = await f.orders.sendRecipeLink(f.order.id, 'whatsapp', staff);
  assert.equal(result.success, false);
  assert.match(f.order.messages.at(-1).text, /^No se pudo enviar/);
  assert.doesNotMatch(f.order.messages.at(-1).text, /Se han enviado/);
});

for (const recipeType of ['IOMA', 'PAMI', 'PDF'] as const) {
  for (const recent of [true, false]) {
    test(`${recipeType} uses ${recent ? 'direct text' : 'the correct template'} and returns its snapshot`, async () => {
      const service: any = new NotificationService();
      service.getConfig = async () => ({ credentials: {} });
      service.sendNotification = async (dto: any) => {
        assert.equal(dto.templateCode, recent ? undefined : recipeType === 'IOMA' ? 'receta_ioma' : recipeType === 'PAMI' ? 'receta_pami_ioma' : 'receta_emitida');
        return { success: true, messageText: recent ? dto.body : `Meta ${dto.templateCode}` };
      };
      const result = await service.sendRecipeIssuedWhatsApp({ tenantId: 'TEN-TEST', patientPhone: '5491112345678', patientName: 'Ana', orderId: 'REC-123', recipeLink: 'https://example.test/rx', recipePdfUrl: recipeType, interactionRecord: recent ? { lastPatientWhatsAppInteractionAt: new Date().toISOString() } : undefined });
      assert.equal(result.success, true);
      assert.match(result.messageText, recent ? /Hola Ana/ : /^Meta /);
    });
  }
}

for (const success of [true, false]) {
  test(`inbound audio reply snapshots the ${success ? 'accepted' : 'failed'} WhatsApp dispatch`, async t => {
    t.mock.method(auditLogService, 'log', async () => undefined);
    const service: any = new NotificationService();
    const patient: any = { id: 'PAT-TEST', name: 'Ana', tenantId: 'TEN-TEST', messages: [], save: async () => undefined };
    const order: any = { id: 'REC-TEST', messages: [] };
    service.patientRepo = { findByPhone: async () => [patient] };
    service.orderRepo = { findByPatientPhone: async () => [order], update: async () => undefined };
    service.getAudioRejectionMessage = async () => 'Texto local';
    service.downloadInboundWhatsAppMedia = async () => null;
    service.sendNotification = async () => ({ success, messageText: success ? 'Texto realmente enviado' : undefined });
    const result = await service.processInboundWhatsAppPayload({ entry: [{ changes: [{ value: {
      contacts: [{ wa_id: '5491112345678', profile: { name: 'Ana' } }],
      messages: [{ from: '5491112345678', id: 'wamid.audio', type: 'audio', audio: { id: 'audio-test' } }],
    } }] }] });
    assert.equal(result.success, true);
    assert.equal(patient.messages.length, 2);
    assert.equal(order.messages.length, 2);
    assert.equal(patient.messages[1].text, success ? 'Texto realmente enviado' : 'No se pudo enviar el mensaje por WhatsApp.\n\nTexto local');
    assert.equal(patient.messages[1].text, order.messages[1].text);
    assert.equal(patient.messages[1].status, 'sent');
  });
}

test('mixed-channel resend records the successful email without claiming a WhatsApp success', async t => {
  const f = fixture(t);
  f.order.status = 'Emitida'; f.order.recipePdfUrl = 'IOMA'; f.order.patientEmail = 'patient@example.test';
  t.mock.method(notificationService, 'sendRecipeIssuedWhatsApp', async () => ({ success: false, error: 'Rejected' }));
  t.mock.method(notificationService, 'sendRecipeIssuedEmail', async () => ({ success: true }));
  const result = await f.orders.sendRecipeLink(f.order.id, 'both', staff);
  assert.equal(result.success, true);
  assert.match(f.order.messages.at(-1).text, /mediante Correo electrónico/);
  assert.doesNotMatch(f.order.messages.at(-1).text, /mediante WhatsApp/);
});
