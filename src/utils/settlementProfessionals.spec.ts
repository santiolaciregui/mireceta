import assert from 'node:assert/strict';
import test from 'node:test';
import type { MedicalOrder, SystemUser } from '../types';
import { createSettlementRoster } from './settlementProfessionals';

function user(id: string, name: string, lastName: string, role: SystemUser['role'], status: SystemUser['status'] = 'Activo'): SystemUser {
  return { id, name, lastName, role, status, email: '', identifier: id };
}

function order(fields: Partial<MedicalOrder>): MedicalOrder {
  return { id: 'order', ...fields } as MedicalOrder;
}

test('settlement validates roles and retains historical attribution for inactive collaborators', () => {
  const doctor = user('d1', 'Ana', 'García', 'medico');
  const collaborator = user('c1', 'Luis', 'Pérez', 'colaborador');
  const inactive = user('c2', 'Inés', 'Pérez', 'colaborador', 'Inactivo');
  const roster = createSettlementRoster([doctor, collaborator, inactive]);
  assert.deepEqual(roster.doctors, [doctor]);
  assert.deepEqual(roster.collaborators, [collaborator]);

  const attributed = roster.attribute(order({ issuedByDoctorId: doctor.id, createdByOperatorId: collaborator.id }));
  assert.equal(attributed.doctor, doctor);
  assert.equal(attributed.collaborator, undefined);

  const invalid = roster.attribute(order({
    issuedByDoctorId: collaborator.id,
    issuedByDoctorName: 'Ana García',
    createdByOperatorId: 'c2',
    createdByOperatorName: 'Luis Pérez',
    auditLog: [{ action: 'Receta adjuntada', user: 'Luis Pérez (colaborador)', actorId: 'c2', timestamp: '' }],
  }));
  assert.equal(invalid.doctor, undefined);
  assert.equal(invalid.collaborator, inactive);
});

test('historical family requests are attributed to the collaborator who attached the recipe', () => {
  const doctor = user('d1', 'Ana', 'García', 'medico');
  const collaborator = user('c1', 'Luis', 'Pérez', 'colaborador');
  const roster = createSettlementRoster([doctor, collaborator]);
  const entry = (action: string, user: string) => ({ action, user, timestamp: '' });

  const family = roster.attribute(order({
    lastConsultationDoctor: 'Ana García',
    auditLog: [
      entry('Creada', 'Titular Persona (Hijo/a)'),
      entry('Receta adjuntada', 'Luis Pérez (colaborador)'),
    ],
  }));
  assert.equal(family.collaborator, collaborator);
  assert.equal(family.doctor, undefined);

  const pending = roster.attribute(order({ auditLog: [entry('Creada', 'Titular Persona (Hijo/a)')] }));
  assert.equal(pending.collaborator, undefined);
  assert.equal(pending.collaboratorName, 'Sin colaborador registrado');

  const legacy = roster.attribute(order({
    auditLog: [
      entry('Creada', 'Colaborador Luis Pérez'),
      entry('Cambio de estado: Emitida', 'Ana García (medico)'),
    ],
  }));
  assert.equal(legacy.collaborator, undefined);
  assert.equal(legacy.doctor, doctor);

  const homonyms = createSettlementRoster([doctor, user('p1', 'Ana', 'García', 'paciente')]);
  assert.equal(homonyms.attribute(order({ issuedByDoctorName: 'Ana García' })).doctor, doctor);
  assert.equal(homonyms.attribute(order({ auditLog: [entry('Emitida', 'Ana García')] })).doctor, undefined);
});

test('uses the recorded collaborator role to distinguish a patient namesake', () => {
  const collaborator = user('c1', 'Mirta', 'Bineder', 'colaborador');
  const patient = user('p1', 'Mirta', 'Bineder', 'paciente');
  const historicalOrder = order({
    status: 'Emitida',
    auditLog: [{ action: 'Receta adjuntada', user: 'mirta bineder (colaborador)', timestamp: '' }],
  });
  const roster = createSettlementRoster([patient, collaborator]);
  assert.equal(roster.attribute(historicalOrder).collaborator, collaborator);

  const ambiguous = createSettlementRoster([patient, collaborator, { ...collaborator, id: 'c2' }]);
  assert.equal(ambiguous.attribute(historicalOrder).collaborator, undefined);
});

test('attachment takes precedence over closure and later edits never transfer attribution', () => {
  const uploader = user('c1', 'Luis', 'Pérez', 'colaborador');
  const closer = user('c2', 'Ana', 'García', 'colaborador');
  const roster = createSettlementRoster([uploader, closer]);
  const creation = { action: 'Creada', user: 'Paciente (Autogestión)', timestamp: '' };
  const completion = { action: 'Cambio de estado: Emitida', user: 'Ana García (colaborador)', timestamp: '' };
  const attachment = { action: 'Receta adjuntada', user: 'Luis Apellido anterior (colaborador)', actorId: uploader.id, timestamp: '' };
  const edit = { action: 'Receta modificada', user: 'Ana García (colaborador)', actorId: closer.id, timestamp: '' };

  assert.equal(roster.attribute(order({ auditLog: [creation, completion] })).collaborator, closer);
  assert.equal(roster.attribute(order({ auditLog: [creation, completion, attachment, edit] })).collaborator, uploader);
  assert.equal(roster.attribute(order({ auditLog: [creation, edit] })).collaborator, undefined);
});
