import type { MedicalOrder, SystemUser } from '../types';

const patientSelf = 'Paciente (Autogestión)';

export function professionalName(user: Pick<SystemUser, 'name' | 'lastName'>) {
  return `${user.name} ${user.lastName}`.trim();
}

function normalizeName(name: string) {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function createSettlementRoster(users: SystemUser[]) {
  const byId = new Map(users.map(user => [user.id, user]));
  const byName = new Map<string, SystemUser | null>();
  for (const user of users) {
    const key = normalizeName(professionalName(user));
    if (key) byName.set(key, byName.has(key) ? null : user);
  }

  const activeUsers = users
    .filter(user => user.status === 'Activo')
    .sort((a, b) => professionalName(a).localeCompare(professionalName(b), 'es'));

  function resolve(role: 'medico' | 'colaborador', id?: string, name?: string) {
    const user = id ? byId.get(id) : name ? byName.get(normalizeName(name)) : undefined;
    return user?.role === role && user.status === 'Activo' ? user : undefined;
  }

  function attribute(order: MedicalOrder) {
    const creator = order.auditLog?.find(entry => entry.action === 'Creada')?.user;
    const patientManaged = !order.createdByOperatorId && !order.createdByOperatorName &&
      (!creator || creator === patientSelf || creator.startsWith('Titular '));
    const collaborator = patientManaged ? undefined : resolve(
      'colaborador',
      order.createdByOperatorId,
      order.createdByOperatorName || creator?.replace(/^Colaborador\s+/i, ''),
    );

    let doctor = resolve('medico', order.issuedByDoctorId, order.issuedByDoctorName);
    if (!order.issuedByDoctorId && !order.issuedByDoctorName) {
      // The physician mentioned in the last consultation may differ from the issuer.
      for (const entry of order.auditLog ?? []) {
        if (!entry.user || !/^(?:(?:Cambio de estado: )?(?:Emitida|Enviada|Aprobada)|Receta adjuntada)$/i.test(entry.action)) continue;
        const actor = entry.user.match(/^(.*?)\s+\(([^()]+)\)$/);
        if (actor && !/^m[eé]dico$/i.test(actor[2])) continue;
        const matched = resolve('medico', undefined, actor?.[1] ?? entry.user);
        if (matched) doctor = matched;
      }
    }

    return {
      collaborator,
      doctor,
      patientManaged,
      collaboratorName: collaborator ? professionalName(collaborator) : patientManaged ? patientSelf : 'Sin colaborador asignado',
      doctorName: doctor ? professionalName(doctor) : 'Sin médico asignado',
    };
  }

  return {
    doctors: activeUsers.filter(user => user.role === 'medico'),
    collaborators: activeUsers.filter(user => user.role === 'colaborador'),
    attribute,
  };
}
