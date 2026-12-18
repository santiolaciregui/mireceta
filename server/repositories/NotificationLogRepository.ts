import { NotificationLog, INotificationLog } from '../models/NotificationLog.js';
import {
  getWhatsAppDeliveryStatus,
  type WhatsAppDeliveryEvent,
  type WhatsAppDeliveryRecord
} from '../services/notification/WhatsAppDelivery.js';

function deliveryCollection() {
  return NotificationLog.db.db!.collection<WhatsAppDeliveryRecord>('whatsappdeliverystatuses');
}

export class NotificationLogRepository {
  async createLog(logData: Partial<INotificationLog>): Promise<INotificationLog> {
    const newLog = new NotificationLog(logData);
    return newLog.save();
  }

  async recordWhatsAppDelivery(events: WhatsAppDeliveryEvent[]): Promise<void> {
    // MongoDB keys the record by wamid so callbacks can arrive before the send log exists.
    await deliveryCollection().bulkWrite(events.map(event => ({
      updateOne: {
        filter: { _id: event.messageId },
        update: [{
          $set: {
            [event.status]: { $max: [`$${event.status}`, event.at] },
            ...(event.status === 'failed' && {
              errorCodes: {
                $cond: [{ $lt: [{ $ifNull: ['$failed', new Date(0)] }, event.at] }, event.errorCodes, '$errorCodes']
              }
            })
          }
        }],
        upsert: true
      }
    })));
  }

  async findLogsByTenant(tenantId: string, limit: number = 50) {
    const logs = await NotificationLog.find({ tenantId }).sort({ sentAt: -1 }).limit(limit).lean();
    const ids = logs.flatMap(log => log.channel === 'whatsapp' && log.messageId?.startsWith('wamid.') ? [log.messageId] : []);
    if (!ids.length) return logs;

    const records = await deliveryCollection().find({ _id: { $in: ids } }).toArray();
    const deliveries = new Map(records.map(record => [record._id, getWhatsAppDeliveryStatus(record)]));
    return logs.map(log => {
      const delivery = log.channel === 'whatsapp' && log.messageId ? deliveries.get(log.messageId) : undefined;
      return delivery ? { ...log, delivery } : log;
    });
  }
}
