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
  assert.equal(attributed.collaborator, collaborator);

  const invalid = roster.attribute(order({
    issuedByDoctorId: collaborator.id,
    issuedByDoctorName: 'Ana García',
    createdByOperatorId: 'c2',
    createdByOperatorName: 'Luis Pérez',
  }));
  assert.equal(invalid.doctor, undefined);
  assert.equal(invalid.collaborator, undefined);
  assert.equal(invalid.patientManaged, false);
});

test('historical orders only attribute verified names and keep family requests in self-service', () => {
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
  assert.equal(family.patientManaged, true);
  assert.equal(family.collaborator, undefined);
  assert.equal(family.doctor, undefined);

  const legacy = roster.attribute(order({
    auditLog: [
      entry('Creada', 'Colaborador Luis Pérez'),
      entry('Cambio de estado: Emitida', 'Ana García (medico)'),
    ],
  }));
  assert.equal(legacy.collaborator, collaborator);
  assert.equal(legacy.doctor, doctor);

  const homonyms = createSettlementRoster([doctor, user('p1', 'Ana', 'García', 'paciente')]);
  assert.equal(homonyms.attribute(order({ issuedByDoctorName: 'Ana García' })).doctor, undefined);
});
