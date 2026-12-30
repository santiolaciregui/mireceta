import assert from 'node:assert/strict';
import test from 'node:test';
import { Order, type IMedicalOrder } from '../models/Order.js';
import { OrderRepository } from '../repositories/OrderRepository.js';

const existingId = 'REC-6100';
const duplicateId = Object.assign(new Error('duplicate order ID'), {
  code: 11000,
  keyPattern: { id: 1 },
  keyValue: { id: existingId },
});

test('retries a colliding order ID while preserving the checkout attempt', async (t) => {
  const attemptedIds: string[] = [];
  const clientRequestId = 'checkout-attempt';
  t.mock.method(Order.prototype, 'save', async function (this: IMedicalOrder) {
    attemptedIds.push(this.id);
    assert.equal(this.clientRequestId, clientRequestId);
    if (this.id === existingId) throw duplicateId;
    return this;
  });

  const order = await new OrderRepository().create({ id: existingId, clientRequestId });

  assert.match(order.id, /^REC-\d{12}$/);
  assert.deepEqual(attemptedIds, [existingId, order.id]);
});

test('leaves checkout and promotion conflicts to the existing business flow', async (t) => {
  const save = t.mock.method(Order.prototype, 'save');
  for (const keyPattern of [{ clientRequestId: 1 }, { tenantId: 1, 'firstRequestBenefit.beneficiaryId': 1 }]) {
    const conflict = Object.assign(new Error('duplicate business key'), { code: 11000, keyPattern });
    save.mock.mockImplementation(async () => { throw conflict; });
    await assert.rejects(new OrderRepository().create({ id: existingId }), (error) => error === conflict);
  }
  assert.equal(save.mock.callCount(), 2);
});

test('stops after three order ID collisions and returns a retryable error', async (t) => {
  const save = t.mock.method(Order.prototype, 'save', async () => { throw duplicateId; });

  await assert.rejects(new OrderRepository().create({ id: existingId }), { status: 503 });
  assert.equal(save.mock.callCount(), 3);
});
