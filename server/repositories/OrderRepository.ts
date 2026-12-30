import type { ClientSession, QueryFilter, UpdateQuery } from 'mongoose';
import { Order, IMedicalOrder, IAuditLogEntry } from '../models/Order.js';
import { cleanDni, cleanPhone } from '../utils/formatters.js';
import { generateOrderId } from '../utils/idGenerator.js';

const MAX_ORDER_INSERT_ATTEMPTS = 3;

export class OrderRepository {
  async findAccessSnapshot(id: string) {
    return Order.findOne({ id }).select('id tenantId patientDni requestedByTitularDni').lean();
  }

  async findById(id: string, session?: ClientSession): Promise<IMedicalOrder | null> {
    return Order.findOne({ id }).session(session || null);
  }

  async findByClientRequestId(clientRequestId: string): Promise<IMedicalOrder | null> {
    return Order.findOne({ clientRequestId });
  }

  async findByTenant(tenantId: string): Promise<IMedicalOrder[]> {
    return Order.find({ tenantId }).sort({ createdAt: -1 }).lean() as unknown as IMedicalOrder[];
  }

  async findSummariesByTenant(tenantId: string): Promise<IMedicalOrder[]> {
    return this.findSummaries({ tenantId });
  }

  async findByPatientDnis(tenantId: string, dnis: string[], session?: ClientSession): Promise<IMedicalOrder[]> {
    if (!dnis || dnis.length === 0) return [];
    const patterns = dnis.map(cleanDni).filter(Boolean).map(dni =>
      new RegExp(`^[.\\s-]*${dni.split('').join('[.\\s-]*')}[.\\s-]*$`));
    if (!patterns.length) return [];
    return Order.find({
      tenantId,
      $or: [
        { patientDni: { $in: patterns } },
        { requestedByTitularDni: { $in: patterns } }
      ]
    })
      .session(session || null)
      .sort({ createdAt: -1 })
      .lean() as unknown as IMedicalOrder[];
  }

  async findSummariesByPatientDnis(tenantId: string, dnis: string[]): Promise<IMedicalOrder[]> {
    if (!dnis || dnis.length === 0) return [];
    return this.findSummaries({
      tenantId,
      $or: [
        { patientDni: { $in: dnis } },
        { requestedByTitularDni: { $in: dnis } }
      ]
    });
  }

  private async findSummaries(match: Record<string, unknown>): Promise<IMedicalOrder[]> {
    return Order.aggregate([
      { $match: match },
      { $sort: { createdAt: -1 } },
      {
        $set: {
          _isSummary: true,
          _hasRecipePdf: {
            $or: [
              { $gt: [{ $strLenBytes: { $ifNull: ['$recipePdfUrl', ''] } }, 0] },
              { $gt: [{ $size: { $ifNull: ['$recipeFiles', []] } }, 0] }
            ]
          },
          recipePdfUrl: {
            $cond: [
              { $regexMatch: { input: { $ifNull: ['$recipePdfUrl', ''] }, regex: '^data:' } },
              '$$REMOVE',
              '$recipePdfUrl'
            ]
          }
        }
      },
      {
        $unset: [
          'medicationPhotos.url',
          'medicationPhotoUrl',
          'paymentReceiptUrl',
          'recipeFiles.url',
          'messages.fileUrl'
        ]
      }
    ]) as unknown as IMedicalOrder[];
  }

  async findByPatientId(patientId: string): Promise<IMedicalOrder[]> {
    return Order.find({ patientId }).sort({ createdAt: -1 });
  }

  async findByPatientPhone(phone: string): Promise<IMedicalOrder[]> {
    let clean = cleanPhone(phone);
    if (clean.startsWith('549')) clean = clean.slice(3);
    else if (clean.startsWith('54')) clean = clean.slice(2);
    if (clean.startsWith('0')) clean = clean.slice(1);
    const last8Digits = clean.slice(-8);

    const orders = await Order.find().sort({ createdAt: -1 });
    return orders.filter((o: IMedicalOrder) => {
      let orderPhoneClean = cleanPhone(o.patientPhone);
      if (orderPhoneClean.startsWith('549')) orderPhoneClean = orderPhoneClean.slice(3);
      else if (orderPhoneClean.startsWith('54')) orderPhoneClean = orderPhoneClean.slice(2);
      if (orderPhoneClean.startsWith('0')) orderPhoneClean = orderPhoneClean.slice(1);

      if (orderPhoneClean.length < 6 || last8Digits.length < 6) return false;
      const orderLast8 = orderPhoneClean.slice(-8);
      return orderLast8 === last8Digits;
    });
  }

  async count(): Promise<number> {
    return Order.countDocuments();
  }

  async findPendingMercadoPago(limit = 100, afterId?: string): Promise<IMedicalOrder[]> {
    const safeLimit = Math.min(Math.max(Math.trunc(limit) || 1, 1), 500);
    return Order.find({
      paymentMethod: 'mp',
      paymentStatus: { $in: ['pending', 'rejected'] },
      ...(afterId ? { id: { $gt: afterId } } : {}),
    })
      .sort({ id: 1 })
      .limit(safeLimit) as unknown as IMedicalOrder[];
  }

  async countActionablePendingByTenant(tenantId: string): Promise<number> {
    return Order.countDocuments({
      tenantId,
      status: { $in: ['Pendiente', 'En revisión'] },
      paymentStatus: { $nin: ['pending', 'rejected', 'refunded'] }
    });
  }

  async create(orderData: Partial<IMedicalOrder>): Promise<IMedicalOrder> {
    let id = orderData.id;
    for (let attempt = 1; ; attempt++) {
      try {
        return await new Order({ ...orderData, id }).save();
      } catch (error) {
        const duplicate = error as { code?: number; keyPattern?: { id?: number }; keyValue?: { id?: string } };
        const isDuplicateOrderId = duplicate?.code === 11000
          && (duplicate.keyPattern?.id === 1 || (id !== undefined && duplicate.keyValue?.id === id));
        if (!isDuplicateOrderId) throw error;
        if (attempt === MAX_ORDER_INSERT_ATTEMPTS) {
          throw Object.assign(new Error('No pudimos asignar un número a la solicitud. Volvé a intentar.', { cause: error }), { status: 503 });
        }
        id = generateOrderId();
      }
    }
  }

  // US-016: claim checkout before contacting the provider; promotion uses the same snapshot.
  async markCheckoutStarted(order: IMedicalOrder): Promise<IMedicalOrder | null> {
    return Order.findOneAndUpdate({ id: order.id, tenantId: order.tenantId,
      status: order.status, paymentStatus: order.paymentStatus, paymentMethod: order.paymentMethod,
      paymentAmount: order.paymentAmount,
    }, { $set: { checkoutEverStarted: true, paymentStage: 'checkout_started' } }, { new: true });
  }

  // US-014: a checkout retry must not overwrite a concurrent clinical/payment update.
  async updateCheckoutPayment(id: string, expected: {
    status: IMedicalOrder['status']; paymentStatus: IMedicalOrder['paymentStatus']; paymentId?: string; paymentAmount: string;
    tenantId?: string; paymentMethod?: IMedicalOrder['paymentMethod'];
  }, changes: Partial<IMedicalOrder>, entry: IAuditLogEntry): Promise<IMedicalOrder | null> {
    const filter: QueryFilter<IMedicalOrder> = {
      id, status: expected.status, paymentStatus: expected.paymentStatus,
      paymentId: expected.paymentId ?? null, paymentAmount: expected.paymentAmount,
      ...(expected.tenantId ? { tenantId: expected.tenantId } : {}),
      ...(expected.paymentMethod ? { paymentMethod: expected.paymentMethod } : {}),
    };
    const update: UpdateQuery<IMedicalOrder> = { $set: changes, $push: { auditLog: { $each: [entry] } } };
    return Order.findOneAndUpdate(filter, update, { new: true, runValidators: true });
  }

  async update(id: string, updateData: Partial<IMedicalOrder>, session?: ClientSession): Promise<IMedicalOrder | null> {
    const order = await this.findById(id, session);
    if (!order) return null;
    Object.assign(order, updateData);
    return order.save({ session });
  }

  async cancelIfActive(id: string, statuses: IMedicalOrder['status'][], entry: IAuditLogEntry): Promise<IMedicalOrder | null> {
    return Order.findOneAndUpdate(
      { id, status: { $in: statuses } },
      { $set: { status: 'Cancelada', updatedAt: entry.timestamp }, $push: { auditLog: { $each: [entry] } } },
      { new: true, runValidators: true }
    );
  }
}
