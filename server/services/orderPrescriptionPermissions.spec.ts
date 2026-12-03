import assert from 'node:assert/strict';
import test from 'node:test';
import { OrderService } from './OrderService.js';

test('prescriptions can only be issued through the staff workflow after creation', async () => {
  const service = new OrderService();
  await assert.rejects(
    service.createOrder({ status: 'Emitida' }, { role: 'medico' }),
    /después de crear la solicitud/,
  );
});

test('issuing a prescription requires a medical or collaborator role', async () => {
  const service = new OrderService();
  for (const role of ['paciente', 'admin', 'superadmin']) {
    await assert.rejects(
      service.updateOrder('REC-1', { status: 'Emitida' }, { role }),
      /Solo médicos y colaboradores/,
    );
  }
});
