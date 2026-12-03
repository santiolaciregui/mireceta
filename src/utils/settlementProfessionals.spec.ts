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

test('settlement recognizes only active users with the correct role', () => {
  const doctor = user('d1', 'Ana', 'García', 'medico');
  const collaborator = user('c1', 'Luis', 'Pérez', 'colaborador');
  const roster = createSettlementRoster([
    doctor, collaborator, user('c2', 'Inés', 'Pérez', 'colaborador', 'Inactivo'),
  ]);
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
  assert.equal(invalid.collaborator, undefined);
  assert.equal(invalid.patientManaged, false);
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
  assert.equal(family.patientManaged, false);
  assert.equal(family.collaborator, collaborator);
  assert.equal(family.doctor, undefined);

  const selfService = roster.attribute(order({ auditLog: [entry('Creada', 'Titular Persona (Hijo/a)')] }));
  assert.equal(selfService.patientManaged, true);
  assert.equal(roster.attribute(order({})).patientManaged, false);

  const legacy = roster.attribute(order({
    auditLog: [
      entry('Creada', 'Colaborador Luis Pérez'),
      entry('Cambio de estado: Emitida', 'Ana García (medico)'),
    ],
  }));
  assert.equal(legacy.collaborator, undefined);
  assert.equal(legacy.doctor, doctor);

  const homonyms = createSettlementRoster([doctor, user('p1', 'Ana', 'García', 'paciente')]);
  assert.equal(homonyms.attribute(order({ issuedByDoctorName: 'Ana García' })).doctor, undefined);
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
