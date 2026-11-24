import { whatsAppChatText } from './notification/WhatsAppMessageText.js';
import { OrderRepository } from '../repositories/OrderRepository.js';
import { PatientRepository } from '../repositories/PatientRepository.js';
import { UserRepository } from '../repositories/UserRepository.js';
import { notificationService } from './NotificationService.js';
import type { SendNotificationResult } from './notification/adapters/NotificationAdapter.js';
import { auditLogService } from './AuditLogService.js';
import { cleanDni } from '../utils/formatters.js';
import { generateMessageId } from '../utils/idGenerator.js';
import {
  compareActivityTimestampsDesc,
  getLatestActivityTimestamp,
} from '../../src/utils/activityOrdering.js';

export interface ChatMessageDto {
  id?: string;
  sender?: 'paciente' | 'medico' | 'colaborador' | 'admin' | 'sistema';
  senderName?: string;
  senderRole?: string;
  senderId?: string;
  text?: string;
  fileUrl?: string;
  fileName?: string;
  fileType?: 'image' | 'audio' | 'video' | 'document' | 'pdf' | 'sticker' | 'text';
  mimeType?: string;
  audioDuration?: number;
  timestamp?: string;
  status?: 'sent' | 'delivered' | 'read';
  replyTo?: {
    id: string;
    senderName: string;
    text: string;
  };
}

export class ChatService {
  private orderRepo: OrderRepository;
  private patientRepo: PatientRepository;
  private userRepo: UserRepository;
  private notificationService: typeof notificationService;

  constructor(customNotificationService: typeof notificationService = notificationService) {
    this.orderRepo = new OrderRepository();
    this.patientRepo = new PatientRepository();
    this.userRepo = new UserRepository();
    this.notificationService = customNotificationService;
  }

  /**
   * Aggregates and returns unique patient conversations for doctors/admins.
   */
  async getConversations(currentUser: any, summary = false) {
    const tenantId = currentUser?.tenantId || 'TEN-0001';
    const isPatient = currentUser?.role === 'paciente';

    if (isPatient) {
      const patientDniClean = cleanDni(currentUser.identifier);
      const dependentDnis = (currentUser.dependents || [])
        .map((d: any) => cleanDni(d.dni || d.identifier))
        .filter(Boolean);
      
      const allDnis = [patientDniClean, ...dependentDnis].filter(Boolean);
      const convos = [];
      for (const d of allDnis) {
        try {
          const c = await this.getPatientChat(d, currentUser, summary);
          if (c) convos.push(c);
        } catch (e) {
          // ignore if no conversation yet
        }
      }
      return convos.length > 0 ? convos : [await this.getPatientChat(patientDniClean, currentUser, summary)];
    }

    // Staff view: Fetch lightweight order and patient summaries (excluding large base64 attachments)
    const orders = typeof this.orderRepo.findSummariesByTenant === 'function'
      ? await this.orderRepo.findSummariesByTenant(tenantId)
      : await this.orderRepo.findByTenant(tenantId);
    const patients = typeof this.patientRepo.findSummariesByTenant === 'function'
      ? await this.patientRepo.findSummariesByTenant(tenantId)
      : await this.patientRepo.findByTenant(tenantId);

    const patientMap = new Map<string, any>();

    // 1. Index registered patients
    for (const p of patients) {
      const clean = cleanDni(p.dni);
      if (!clean) continue;
      patientMap.set(clean, {
        patientDni: p.dni,
        cleanDni: clean,
        patientName: p.name,
        patientLastName: p.lastName,
        patientPhone: p.phone || '',
        patientEmail: p.email || '',
        obraSocial: p.obraSocial || '',
        obraSocialNumber: p.obraSocialNumber || '',
        ordersCount: 0,
        orders: [],
        latestOrderId: '',
        latestMedicationText: '',
        messages: Array.isArray(p.messages) ? [...p.messages] : [],
        lastPatientWhatsAppInteractionAt: p.lastPatientWhatsAppInteractionAt || '',
        createdAt: p.createdAt ? new Date(p.createdAt).toISOString() : null
      });
    }

    // 2. Index & merge orders
    for (const o of orders) {
      const clean = cleanDni(o.patientDni);
      if (!clean) continue;

      let entry = patientMap.get(clean);
      if (!entry) {
        entry = {
          patientDni: o.patientDni,
          cleanDni: clean,
          patientName: o.patientName,
          patientLastName: o.patientLastName,
          patientPhone: o.patientPhone || '',
          patientEmail: o.patientEmail || '',
          obraSocial: o.obraSocial || '',
          obraSocialNumber: o.obraSocialNumber || '',
          ordersCount: 0,
          orders: [],
          latestOrderId: o.id,
          latestMedicationText: o.medicationText || '',
          messages: [],
          lastPatientWhatsAppInteractionAt: o.lastPatientWhatsAppInteractionAt || '',
          createdAt: o.createdAt ? new Date(o.createdAt).toISOString() : null
        };
        patientMap.set(clean, entry);
      }

      entry.ordersCount++;
      entry.orders.push({
        id: o.id,
        status: o.status,
        medicationText: o.medicationText,
        createdAt: o.createdAt
      });

      if (!entry.patientPhone && o.patientPhone) entry.patientPhone = o.patientPhone;
      if (!entry.patientEmail && o.patientEmail) entry.patientEmail = o.patientEmail;
      if (!entry.obraSocial && o.obraSocial) entry.obraSocial = o.obraSocial;
      if (o.id && (!entry.latestOrderId || o.id > entry.latestOrderId)) {
        entry.latestOrderId = o.id;
        entry.latestMedicationText = o.medicationText || '';
      }

      if (Array.isArray(o.messages)) {
        entry.messages.push(...o.messages);
      }

      if (o.lastPatientWhatsAppInteractionAt) {
        if (!entry.lastPatientWhatsAppInteractionAt || o.lastPatientWhatsAppInteractionAt > entry.lastPatientWhatsAppInteractionAt) {
          entry.lastPatientWhatsAppInteractionAt = o.lastPatientWhatsAppInteractionAt;
        }
      }
    }

    // 3. Normalize messages per patient
    const conversations = Array.from(patientMap.values()).map((conv) => {
      const dedupedMessages = this.dedupeAndSortMessages(conv.messages);
      const lastMsg = dedupedMessages.length > 0 ? dedupedMessages[dedupedMessages.length - 1] : null;
      const isFromPatient = lastMsg?.sender === 'paciente';

      let latestOrderAt = '';
      for (const order of conv.orders || []) {
        latestOrderAt = getLatestActivityTimestamp(latestOrderAt, order.createdAt);
      }

      const lastMessageAt = getLatestActivityTimestamp(
        lastMsg?.timestamp,
        conv.lastPatientWhatsAppInteractionAt,
        latestOrderAt,
        conv.createdAt
      );

      return {
        ...conv,
        messages: dedupedMessages,
        messagesCount: dedupedMessages.length,
        lastMessage: lastMsg,
        hasPatientReplied: isFromPatient,
        lastMessageAt
      };
    });

    conversations.sort((a, b) => {
      const activityOrder = compareActivityTimestampsDesc(a.lastMessageAt, b.lastMessageAt);
      if (activityOrder !== 0) return activityOrder;

      // Deterministic fallback for equal or missing activity timestamps.
      const aName = `${a.patientLastName || ''} ${a.patientName || ''}`.trim();
      const bName = `${b.patientLastName || ''} ${b.patientName || ''}`.trim();
      return aName.localeCompare(bName, 'es-AR');
    });
    return conversations;
  }

  /**
   * Retrieves unified chat history for a specific patient DNI.
   */
  async getPatientChat(dni: string, currentUser: any, summary = false) {
    const clean = cleanDni(dni);
    if (!clean) throw new Error('DNI del paciente es requerido');

    if (currentUser?.role === 'paciente') {
      const userDniClean = cleanDni(currentUser.identifier);
      const dependentDnis = (currentUser.dependents || [])
        .map((d: any) => cleanDni(d.dni || d.identifier))
        .filter(Boolean);

      if (userDniClean !== clean && !dependentDnis.includes(clean)) {
        throw new Error('No tienes autorización para acceder a la conversación de otro paciente.');
      }
    }

    const tenantId = currentUser?.tenantId || 'TEN-0001';
    const patientDoc = summary
      ? await this.patientRepo.findSummaryByDni(clean, tenantId)
      : await this.patientRepo.findByDni(clean, tenantId);
    const candidateDnis = Array.from(new Set([clean, dni].filter(Boolean)));
    const orders = summary
      ? await this.orderRepo.findSummariesByPatientDnis(tenantId, candidateDnis)
      : await this.orderRepo.findByPatientDnis(tenantId, candidateDnis);
    const patientOrders = orders.filter((o) => cleanDni(o.patientDni) === clean);

    let allMessages: any[] = [];
    if (patientDoc && Array.isArray(patientDoc.messages)) {
      allMessages.push(...patientDoc.messages);
    }
    for (const o of patientOrders) {
      if (Array.isArray(o.messages)) {
        allMessages.push(...o.messages);
      }
    }

    const dedupedMessages = this.dedupeAndSortMessages(allMessages);
    const latestOrder = patientOrders[0];

    const maskedMessages = dedupedMessages.map((message) => {
      // Mongoose subdocuments carry references to their parent and sibling messages.
      // Spreading one into a response makes JSON serialization grow quadratically.
      const m = typeof message.toObject === 'function' ? message.toObject() : message;
      const isFromPatient = m.sender === 'paciente';
      const maskSender = currentUser?.role === 'paciente' && !isFromPatient;
      const replyTo = m.replyTo
        ? {
            id: m.replyTo.id,
            senderName: currentUser?.role === 'paciente' && m.replyTo.senderName !== 'Paciente' && m.replyTo.senderName !== 'paciente'
              ? 'mireceta.online'
              : m.replyTo.senderName,
            text: m.replyTo.text
          }
        : undefined;

      const result: ChatMessageDto = {
        id: m.id,
        sender: m.sender,
        senderName: maskSender ? 'mireceta.online' : m.senderName,
        senderRole: maskSender ? 'mireceta.online' : m.senderRole,
        senderId: maskSender ? 'mireceta.online' : m.senderId,
        text: m.text,
        fileUrl: summary ? undefined : m.fileUrl,
        fileName: m.fileName,
        fileType: m.fileType,
        mimeType: m.mimeType,
        audioDuration: m.audioDuration,
        timestamp: m.timestamp,
        status: m.status,
        replyTo
      };
      return result;
    });

    return {
      patientDni: dni,
      cleanDni: clean,
      patientName: patientDoc?.name || latestOrder?.patientName || 'Paciente',
      patientLastName: patientDoc?.lastName || latestOrder?.patientLastName || '',
      patientPhone: patientDoc?.phone || latestOrder?.patientPhone || '',
      patientEmail: patientDoc?.email || latestOrder?.patientEmail || '',
      obraSocial: patientDoc?.obraSocial || latestOrder?.obraSocial || '',
      obraSocialNumber: patientDoc?.obraSocialNumber || latestOrder?.obraSocialNumber || '',
      ordersCount: patientOrders.length,
      latestOrderId: latestOrder?.id || '',
      latestMedicationText: latestOrder?.medicationText || '',
      orders: patientOrders.map((o) => ({ id: o.id, status: o.status, medicationText: o.medicationText, createdAt: o.createdAt })),
      messages: maskedMessages,
      lastPatientWhatsAppInteractionAt: patientDoc?.lastPatientWhatsAppInteractionAt || latestOrder?.lastPatientWhatsAppInteractionAt || ''
    };
  }

  /**
   * Sends a message to a patient, persisting it in the patient conversation and dispatching to WhatsApp.
   */
  async sendMessage(dniOrOrderId: string, messageData: ChatMessageDto, currentUser: any) {
    let clean = cleanDni(dniOrOrderId);
    const tenantId = currentUser?.tenantId || 'TEN-0001';
    let targetOrder: any = null;

    if (dniOrOrderId.toUpperCase().startsWith('REC-') || !clean || clean.length < 5) {
      targetOrder = await this.orderRepo.findById(dniOrOrderId);
      if (targetOrder) {
        clean = cleanDni(targetOrder.patientDni);
      }
    }

    if (!clean) {
      throw new Error('DNI o Pedido de paciente no válido');
    }

    if (currentUser.role === 'paciente') {
      const userDniClean = cleanDni(currentUser.identifier);
      const dependentDnis = (currentUser.dependents || [])
        .map((d: any) => cleanDni(d.dni || d.identifier))
        .filter(Boolean);

      if (userDniClean !== clean && !dependentDnis.includes(clean)) {
        throw new Error('Acceso no autorizado.');
      }
    }

    const newMessage: any = {
      id: messageData.id || generateMessageId(),
      sender: currentUser.role === 'paciente' ? 'paciente' : (currentUser.role === 'medico' ? 'medico' : (currentUser.role === 'admin' ? 'admin' : 'colaborador')),
      senderName: `${currentUser.name || ''} ${currentUser.lastName || ''}`.trim() || (currentUser.role === 'paciente' ? 'Paciente' : 'Equipo Médico'),
      senderId: currentUser.id || currentUser.identifier,
      senderRole: currentUser.role,
      timestamp: messageData.timestamp || new Date().toISOString(),
      status: 'sent',
      ...(messageData.text ? { text: messageData.text } : {}),
      ...(messageData.fileUrl ? { fileUrl: messageData.fileUrl } : {}),
      ...(messageData.fileName ? { fileName: messageData.fileName } : {}),
      ...(messageData.fileType ? { fileType: messageData.fileType } : (messageData.fileUrl?.startsWith('data:audio') || messageData.fileUrl?.includes('AUDIO_NOTE') ? { fileType: 'audio' } : (messageData.fileUrl ? { fileType: 'image' } : {}))),
      ...(messageData.mimeType ? { mimeType: messageData.mimeType } : {}),
      ...(messageData.audioDuration ? { audioDuration: messageData.audioDuration } : {}),
      ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {})
    };

    const nowIso = new Date().toISOString();

    // 1. Update/Create Patient document
    let patientDoc = await this.patientRepo.findByDni(clean, tenantId);
    if (patientDoc) {
      const currentMessages = Array.isArray(patientDoc.messages) ? patientDoc.messages : [];
      patientDoc.messages = [...currentMessages, newMessage];
      if (currentUser.role === 'paciente') {
        patientDoc.lastPatientWhatsAppInteractionAt = nowIso;
      }
      if (currentUser.role === 'paciente') await patientDoc.save();
    }

    // 2. Update all orders belonging to this patient
    const candidateDnis = Array.from(new Set([clean, dniOrOrderId].filter(Boolean)));
    const orders = typeof this.orderRepo.findByPatientDnis === 'function'
      ? await this.orderRepo.findByPatientDnis(tenantId, candidateDnis)
      : await this.orderRepo.findByTenant(tenantId);
    const patientOrders = orders.filter((o) => cleanDni(o.patientDni) === clean);

    for (const ord of patientOrders) {
      const currentMessages = Array.isArray(ord.messages) ? ord.messages : [];
      ord.messages = [...currentMessages, newMessage];
      if (currentUser.role === 'paciente') {
        ord.lastPatientWhatsAppInteractionAt = nowIso;
      }
      if (currentUser.role === 'paciente') await this.orderRepo.update(ord.id, {
        messages: ord.messages,
        lastPatientWhatsAppInteractionAt: ord.lastPatientWhatsAppInteractionAt
      });
    }

    let whatsAppDispatch: SendNotificationResult | undefined;
    // 3. WhatsApp dispatch logic via centralized NotificationService
    if (currentUser.role !== 'paciente') {
      const recipientPhone = patientDoc?.phone || patientOrders[0]?.patientPhone || targetOrder?.patientPhone;
      const patientFullName = `${patientDoc?.name || patientOrders[0]?.patientName || 'Paciente'} ${patientDoc?.lastName || patientOrders[0]?.patientLastName || ''}`.trim();
      const orderRef = patientOrders[0]?.id || targetOrder?.id || 'REC';

      if (recipientPhone) {
        const messageText = messageData.text || (messageData.fileType === 'audio' ? 'Nota de voz adjunta' : 'Archivo adjunto enviado');
        const waResult = await this.notificationService.sendDoctorInquiryWhatsApp({
          tenantId,
          patientPhone: recipientPhone,
          patientName: patientFullName,
          doctorName: `${currentUser.name || ''} ${currentUser.lastName || ''}`.trim(),
          orderId: orderRef,
          messageText,
          media: messageData.fileUrl ? {
            dataUrl: messageData.fileUrl,
            fileName: messageData.fileName,
            fileType: newMessage.fileType,
            mimeType: messageData.mimeType
          } : undefined,
          interactionRecord: patientDoc || patientOrders[0]
        });
        whatsAppDispatch = waResult;

        if (waResult && !waResult.success) {
          console.warn(`[ChatService] WhatsApp no pudo ser entregado a ${recipientPhone}: ${waResult.error}`);
          await auditLogService.log({
            tenantId,
            currentUser,
            action: 'WHATSAPP_SEND_FAILED',
            entity: 'Patient',
            entityId: clean,
            details: `Aviso: No se pudo enviar WhatsApp a ${recipientPhone} (${waResult.error}). Verifique las credenciales en Notificaciones.`
          });
        }
      } else {
        whatsAppDispatch = { success: false, error: 'El paciente no tiene un teléfono registrado.' };
        console.warn(`[ChatService] Paciente DNI ${clean} no tiene número de teléfono registrado.`);
        await auditLogService.log({
          tenantId,
          currentUser,
          action: 'WHATSAPP_SKIPPED',
          entity: 'Patient',
          entityId: clean,
          details: `Mensaje guardado en chat del sistema. No se despachó WhatsApp porque el paciente no tiene teléfono registrado.`
        });
      }

      // US-017: Store one snapshot after dispatch, preserving attachments and the message ID.
      newMessage.text = whatsAppChatText(whatsAppDispatch, newMessage.text || '');
      if (patientDoc) {
        patientDoc.messages = patientDoc.messages.map((message: any) => message.id === newMessage.id ? newMessage : message);
        await patientDoc.save();
      }
      for (const ord of patientOrders) {
        ord.messages = ord.messages.map((message: any) => message.id === newMessage.id ? newMessage : message);
        await this.orderRepo.update(ord.id, { messages: ord.messages });
      }

      await auditLogService.log({
        tenantId,
        currentUser,
        action: 'ORDER_CHAT_MESSAGE',
        entity: 'Patient',
        entityId: clean,
        details: `Médico ${currentUser.name} ${currentUser.lastName} envió mensaje a paciente DNI ${clean}: "${(newMessage.text || '').substring(0, 50)}"`
      });
    } else {
      await auditLogService.log({
        tenantId,
        currentUser,
        action: 'ORDER_CHAT_MESSAGE',
        entity: 'Patient',
        entityId: clean,
        details: `Mensaje recibido de paciente DNI ${clean}: "${(newMessage.text || '').substring(0, 50)}"`
      });

      // Si el paciente envió un audio o nota de voz, responder automáticamente que no se procesan audios
      if (newMessage.fileType === 'audio') {
        const patientName = currentUser.name || patientDoc?.name || 'Paciente';
        const rejectionText = await this.notificationService.getAudioRejectionMessage(tenantId, patientName);
        const systemReplyMessage: any = {
          id: generateMessageId(),
          sender: 'sistema',
          senderName: 'Sistema',
          senderRole: 'sistema',
          text: rejectionText,
          timestamp: new Date().toISOString(),
          status: 'delivered'
        };

        if (patientDoc) {
          const currentMsgs = Array.isArray(patientDoc.messages) ? patientDoc.messages : [];
          patientDoc.messages = [...currentMsgs, systemReplyMessage];
          await patientDoc.save();
        }

        for (const ord of patientOrders) {
          const currentOrdMsgs = Array.isArray(ord.messages) ? ord.messages : [];
          ord.messages = [...currentOrdMsgs, systemReplyMessage];
          await this.orderRepo.update(ord.id, {
            messages: ord.messages
          });
        }

        await auditLogService.log({
          tenantId,
          currentUser,
          action: 'AUDIO_MESSAGE_REJECTED',
          entity: 'Patient',
          entityId: clean,
          details: `Respuesta automática enviada en el chat a ${patientName} (DNI ${clean}): Aviso de audio no soportado.`
        });
      }
    }

    const conversation = await this.getPatientChat(clean, currentUser);
    return { ...conversation, ...(whatsAppDispatch ? { whatsAppDispatch } : {}) };
  }

  private dedupeAndSortMessages(messages: any[]): any[] {
    const seen = new Set<string>();
    const result: any[] = [];

    for (const msg of messages) {
      if (!msg) continue;
      const key = msg.id || `${msg.timestamp}-${msg.sender}-${msg.text || ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        result.push(msg);
      }
    }

    result.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    return result;
  }
}

export const chatService = new ChatService();
