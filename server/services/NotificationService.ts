import type { WhatsAppDeliveryEvent } from './notification/WhatsAppDelivery.js';
import { whatsAppChatText } from './notification/WhatsAppMessageText.js';
import { AdapterRegistry } from './notification/adapters/AdapterRegistry.js';
import { NotificationChannel, SendNotificationResult, TestConnectionResult } from './notification/adapters/NotificationAdapter.js';
import { NotificationConfigRepository } from '../repositories/NotificationConfigRepository.js';
import { NotificationTemplateRepository } from '../repositories/NotificationTemplateRepository.js';
import { NotificationLogRepository } from '../repositories/NotificationLogRepository.js';
import { OrderRepository } from '../repositories/OrderRepository.js';
import { PatientRepository } from '../repositories/PatientRepository.js';
import { auditLogService } from './AuditLogService.js';
import { generatePatientId, generateMessageId } from '../utils/idGenerator.js';
import { formatWhatsAppPhone } from '../utils/formatters.js';
import { describeInboundWhatsAppMessage } from './notification/InboundWhatsAppMessage.js';
import {
  getPendingOrderAlertTransition,
  normalizePendingOrderAlertSettings,
  PENDING_ORDER_ALERT_TEMPLATE_CODE,
  PENDING_ORDER_ALERT_TEMPLATE_LANGUAGE
} from './notification/PendingOrderAlert.js';

export interface SendDirectNotificationDto {
  tenantId: string;
  channel: NotificationChannel;
  to: string;
  subject?: string;
  body?: string;
  templateCode?: string;
  templateLanguage?: string;
  strictTemplate?: boolean;
  templateImageId?: string;
  variables?: Record<string, string | number | boolean>;
}

export interface ChatMediaPayload {
  dataUrl: string;
  fileName?: string;
  fileType?: 'image' | 'audio' | 'video' | 'document' | 'pdf' | 'sticker' | 'text';
  mimeType?: string;
}

const MAX_PERSISTED_CHAT_MEDIA_BYTES = 8 * 1024 * 1024;

export const DEFAULT_AUDIO_REJECTION_MESSAGE =
  'Hola, por el momento no podemos procesar mensajes ni notas de audio. Por favor, enviá tu consulta por escrito como texto para que podamos ayudarte.';
export const AUDIO_NOT_SUPPORTED_TEMPLATE_CODE = 'AUDIO_NOT_SUPPORTED';

export class NotificationService {
  private configRepo: NotificationConfigRepository;
  private templateRepo: NotificationTemplateRepository;
  private logRepo: NotificationLogRepository;
  private registry: AdapterRegistry;
  private orderRepo: OrderRepository;
  private patientRepo: PatientRepository;

  constructor() {
    this.configRepo = new NotificationConfigRepository();
    this.templateRepo = new NotificationTemplateRepository();
    this.logRepo = new NotificationLogRepository();
    this.orderRepo = new OrderRepository();
    this.patientRepo = new PatientRepository();
    this.registry = AdapterRegistry.getInstance();
  }

  public interpolateVariables(template: string, variables: Record<string, string | number | boolean> = {}): string {
    return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
      if (Object.prototype.hasOwnProperty.call(variables, key) && variables[key] !== undefined && variables[key] !== null) {
        return String(variables[key]);
      }
      return match;
    });
  }

  /** Notify staff only for newly persisted orders; delivery failures must not block checkout. */
  public async sendNewOrderSecretaryWhatsApp(tenantId: string): Promise<void> {
    const rawPhone = process.env.SECRETARY_WHATSAPP_NUMBER?.trim();
    if (!rawPhone) return;

    try {
      const to = formatWhatsAppPhone(rawPhone, process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '54');
      if (!/^\d{8,15}$/.test(to) || rawPhone.replace(/\D/g, '').length < 8) {
        throw new Error('Invalid secretary WhatsApp number.');
      }
      const result = await this.sendNotification({
        tenantId,
        channel: 'whatsapp',
        to,
        body: 'Ingresó una nueva solicitud de receta. Revisala en el panel de Mi Receta.',
        templateCode: process.env.SECRETARY_WHATSAPP_TEMPLATE?.trim() || 'nueva_solicitud_receta',
        templateLanguage: process.env.SECRETARY_WHATSAPP_TEMPLATE_LANGUAGE?.trim() || 'es_AR',
        strictTemplate: true,
      });
      if (!result.success) console.error('[NotificationService] Secretary alert failed:', result.error);
    } catch (error) {
      console.error('[NotificationService] Secretary alert failed:', error);
    }
  }

  public async sendNotification(dto: SendDirectNotificationDto): Promise<SendNotificationResult> {
    const { tenantId, channel, to, variables = {} } = dto;
    let { subject, body, templateCode } = dto;

    if (templateCode) {
      const template = await this.templateRepo.findByTenantAndCode(tenantId, templateCode);
      if (template && template.isActive) {
        if (!subject && template.subject) subject = template.subject;
        body = template.body;
      }
    }

    if (!body) {
      throw new Error('El cuerpo del mensaje no puede estar vacío.');
    }

    const finalSubject = subject ? this.interpolateVariables(subject, variables) : undefined;
    const finalBody = this.interpolateVariables(body, variables);

    // Fetch channel config from database
    let configDoc = await this.configRepo.findByTenantAndChannel(tenantId, channel);
    let credentials = (configDoc?.credentials as Record<string, unknown>) || {};
    let isEnabled = configDoc ? configDoc.isEnabled : false;

    // Fallback to default tenant TEN-0001 if specific tenant is missing or not configured
    if (!configDoc && tenantId !== 'TEN-0001') {
      const defaultDoc = await this.configRepo.findByTenantAndChannel('TEN-0001', channel);
      if (defaultDoc) {
        configDoc = defaultDoc;
        credentials = (defaultDoc.credentials as Record<string, unknown>) || {};
        isEnabled = defaultDoc.isEnabled;
      }
    }

    // Auto-merge environment variables if credentials are empty or not configured
    if (channel === 'whatsapp') {
      if (!credentials.phoneNumberId && (process.env.WHATSAPP_PHONE_NUMBER_ID || process.env.META_PHONE_NUMBER_ID)) {
        credentials.phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || process.env.META_PHONE_NUMBER_ID;
      }
      if (!credentials.accessToken && (process.env.WHATSAPP_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN)) {
        credentials.accessToken = process.env.WHATSAPP_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN;
      }
      if (!credentials.defaultCountryCode && process.env.WHATSAPP_DEFAULT_COUNTRY_CODE) {
        credentials.defaultCountryCode = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE;
      }
      if (!credentials.webhookUrl && process.env.WHATSAPP_WEBHOOK_URL) {
        credentials.webhookUrl = process.env.WHATSAPP_WEBHOOK_URL;
      }
      if (credentials.phoneNumberId || credentials.accessToken || credentials.webhookUrl) {
        isEnabled = true;
      }
    }

    if (channel === 'email') {
      if (!credentials.host && process.env.SMTP_HOST) {
        credentials.host = process.env.SMTP_HOST;
        credentials.port = process.env.SMTP_PORT || 587;
        credentials.user = process.env.SMTP_USER || '';
        credentials.pass = process.env.SMTP_PASS || '';
        isEnabled = true;
      }
    }

    if (!isEnabled) {
      const errorMsg = `El canal ${channel.toUpperCase()} no está configurado o está deshabilitado para el tenant ${tenantId}.`;
      await this.logRepo.createLog({
        tenantId,
        recipient: to,
        channel,
        templateCode,
        subject: finalSubject,
        body: finalBody,
        status: 'failed',
        error: errorMsg,
        variablesUsed: variables
      });
      return { success: false, error: errorMsg };
    }

    const adapter = this.registry.getAdapter(channel);
    const result = await adapter.send(
      {
        to,
        subject: finalSubject,
        body: finalBody,
        templateCode,
        templateLanguage: dto.templateLanguage,
        strictTemplate: dto.strictTemplate,
        templateImageId: dto.templateImageId,
        variables
      },
      credentials
    );

    await this.logRepo.createLog({
      tenantId,
      recipient: to,
      channel,
      templateCode,
      subject: finalSubject,
      body: result.messageText ?? finalBody,
      status: result.success ? 'sent' : 'failed',
      messageId: result.messageId,
      error: result.error,
      variablesUsed: variables
    });

    return result;
  }

  public async testConnection(
    tenantId: string,
    channel: NotificationChannel,
    credentialsOverride?: Record<string, unknown>
  ): Promise<TestConnectionResult> {
    let credentials = credentialsOverride;

    if (!credentials) {
      const configDoc = await this.configRepo.findByTenantAndChannel(tenantId, channel);
      if (!configDoc) {
        return {
          success: false,
          message: `No existe configuración guardada para el canal ${channel.toUpperCase()}`
        };
      }
      credentials = configDoc.credentials;
    }

    const adapter = this.registry.getAdapter(channel);
    return adapter.testConnection(credentials);
  }

  public async getConfigs(tenantId: string) {
    const configs = await this.configRepo.findAllByTenant(tenantId);
    return configs.map((c) => ({
      channel: c.channel,
      isEnabled: c.isEnabled,
      credentials: this.sanitizeCredentials(c.channel, c.credentials),
      settings: c.settings,
      updatedAt: c.updatedAt
    }));
  }

  public async getConfig(tenantId: string, channel: NotificationChannel) {
    return this.configRepo.findByTenantAndChannel(tenantId, channel);
  }

  private sanitizeCredentials(channel: NotificationChannel, creds: Record<string, unknown> = {}) {
    const sanitized = { ...creds };
    if (channel === 'email' && sanitized.pass) {
      sanitized.pass = '********';
    }
    if (channel === 'whatsapp' && sanitized.accessToken) {
      const tokenStr = String(sanitized.accessToken);
      sanitized.accessToken = tokenStr.length > 8 ? `${tokenStr.substring(0, 4)}...${tokenStr.substring(tokenStr.length - 4)}` : '********';
    }
    return sanitized;
  }

  public async saveConfig(
    tenantId: string,
    channel: NotificationChannel,
    isEnabled: boolean,
    credentials: Record<string, unknown>,
    settings?: Record<string, unknown>
  ) {
    const existing = await this.configRepo.findByTenantAndChannel(tenantId, channel);
    if (existing) {
      if (channel === 'email' && credentials.pass === '********') {
        credentials.pass = existing.credentials.pass;
      }
      if (channel === 'whatsapp' && String(credentials.accessToken).includes('...')) {
        credentials.accessToken = existing.credentials.accessToken;
      }
    }

    let normalizedSettings = settings;
    if (channel === 'whatsapp' && settings) {
      const defaultCountryCode = String(credentials.defaultCountryCode || existing?.credentials.defaultCountryCode || '54');
      const parsed = normalizePendingOrderAlertSettings(settings, defaultCountryCode);
      const previousSettings = (existing?.settings || {}) as Record<string, unknown>;
      const sameConfiguration =
        JSON.stringify(parsed.administrativePhoneNumbers) === JSON.stringify(previousSettings.administrativePhoneNumbers || []) &&
        parsed.pendingOrderLimit === (previousSettings.pendingOrderLimit ?? null);

      normalizedSettings = {
        ...settings,
        administrativePhoneNumbers: parsed.administrativePhoneNumbers,
        pendingOrderLimit: parsed.pendingOrderLimit,
        pendingOrderAlertActive:
          sameConfiguration && parsed.pendingOrderLimit !== null
            ? Boolean(previousSettings.pendingOrderAlertActive)
            : false
      };
    }

    const saved = await this.configRepo.upsertConfig(tenantId, channel, isEnabled, credentials, normalizedSettings);

    if (channel === 'whatsapp') {
      await this.evaluatePendingOrderLimitAlert(tenantId);
    }

    return saved;
  }

  public async evaluatePendingOrderLimitAlert(tenantId: string): Promise<void> {
    const config = await this.configRepo.findByTenantAndChannel(tenantId, 'whatsapp');
    if (!config || !config.isEnabled) return;

    const defaultCountryCode = String(config.credentials.defaultCountryCode || '54');
    const alertSettings = normalizePendingOrderAlertSettings(
      (config.settings || {}) as Record<string, unknown>,
      defaultCountryCode
    );
    const pendingOrderCount = await this.orderRepo.countActionablePendingByTenant(tenantId);
    const transition = getPendingOrderAlertTransition(pendingOrderCount, alertSettings);

    if (transition === 'none') return;

    if (transition === 'reset') {
      await this.configRepo.resetPendingOrderAlert(tenantId);
      return;
    }

    const claimedConfig = await this.configRepo.claimPendingOrderAlert(tenantId);
    if (!claimedConfig) return;

    const fallbackBody = `Se supero el limite configurado de solicitudes pendientes. Pendientes: ${pendingOrderCount}. Limite: ${alertSettings.pendingOrderLimit}.`;

    await Promise.all(alertSettings.administrativePhoneNumbers.map(async (phone) => {
      try {
        await this.sendNotification({
          tenantId,
          channel: 'whatsapp',
          to: phone,
          body: fallbackBody,
          templateCode: PENDING_ORDER_ALERT_TEMPLATE_CODE,
          templateLanguage: PENDING_ORDER_ALERT_TEMPLATE_LANGUAGE,
          strictTemplate: true
        });
      } catch (error) {
        console.error('[NotificationService] Pending order limit alert failed:', error);
      }
    }));
  }

  public async ensureDefaultTemplates(tenantId: string) {
    const existing = await this.templateRepo.findAllByTenant(tenantId);
    if (existing.length === 0) {
      await this.templateRepo.upsertTemplate(tenantId, {
        code: 'RECIPE_READY',
        name: 'Receta Médica Lista',
        channel: 'all',
        subject: 'Tu Receta Médica #{{orderId}} está lista',
        body: 'Hola {{patientName}}, el Dr. {{doctorName}} ha emitido tu receta médica. Puedes descargarla o ver el estado en: {{recipeUrl}}',
        variables: ['patientName', 'doctorName', 'orderId', 'recipeUrl'],
        isActive: true
      });

      await this.templateRepo.upsertTemplate(tenantId, {
        code: 'ORDER_CREATED',
        name: 'Solicitud de Receta Recibida',
        channel: 'all',
        subject: 'Hemos recibido tu solicitud de receta #{{orderId}}',
        body: 'Hola {{patientName}}, confirmamos la recepción de tu pedido de receta. El equipo médico revisará tu solicitud a la brevedad.',
        variables: ['patientName', 'orderId'],
        isActive: true
      });
    }

    const resetTemplate = await this.templateRepo.findByTenantAndCode(tenantId, 'PASSWORD_RESETEO');
    if (!resetTemplate) {
      await this.templateRepo.upsertTemplate(tenantId, {
        code: 'PASSWORD_RESETEO',
        name: 'Restablecer Contraseña (Email)',
        channel: 'email',
        subject: 'Recuperación de Contraseña',
        body: 'Hola {{name}}, recibimos una solicitud para restablecer tu contraseña en Mi Receta. Para continuar, ingresá al siguiente enlace de uso único: {{resetUrl}} (Válido por 1 hora)',
        variables: ['name', 'resetUrl'],
        isActive: true
      });
    }

    const resetWhatsAppTemplate = await this.templateRepo.findByTenantAndCode(tenantId, 'PASSWORD_RESETEO_WHATSAPP');
    if (!resetWhatsAppTemplate) {
      await this.templateRepo.upsertTemplate(tenantId, {
        code: 'PASSWORD_RESETEO_WHATSAPP',
        name: 'Restablecer Contraseña (WhatsApp OTP)',
        channel: 'whatsapp',
        subject: 'Código de Verificación',
        body: '{{code}} es tu código de verificación de Mi Receta. (Válido por 15 minutos)',
        variables: ['code'],
        isActive: true
      });
    }

    const audioRejectTemplate = await this.templateRepo.findByTenantAndCode(tenantId, AUDIO_NOT_SUPPORTED_TEMPLATE_CODE);
    if (!audioRejectTemplate) {
      await this.templateRepo.upsertTemplate(tenantId, {
        code: AUDIO_NOT_SUPPORTED_TEMPLATE_CODE,
        name: 'Aviso de Audio No Soportado',
        channel: 'all',
        subject: 'No podemos procesar mensajes de audio',
        body: 'Hola {{patientName}}, por el momento no podemos procesar mensajes ni notas de audio. Por favor, enviá tu consulta por escrito como texto para que podamos ayudarte.',
        variables: ['patientName'],
        isActive: true
      });
    }
  }

  public async getAudioRejectionMessage(tenantId: string, patientName?: string): Promise<string> {
    const trimmedName = patientName?.trim();
    const fallbackMessage = trimmedName
      ? `Hola ${trimmedName}, por el momento no podemos procesar mensajes ni notas de audio. Por favor, enviá tu consulta por escrito como texto para que podamos ayudarte.`
      : DEFAULT_AUDIO_REJECTION_MESSAGE;

    try {
      const template = await this.templateRepo.findByTenantAndCode(tenantId, AUDIO_NOT_SUPPORTED_TEMPLATE_CODE);
      if (template && template.isActive && template.body) {
        return template.body.replace(/\{\{\s*patientName\s*\}\}/g, trimmedName || 'estimado/a');
      }

      const waConfig = await this.getConfig(tenantId, 'whatsapp');
      if (
        waConfig?.settings &&
        typeof waConfig.settings.audioRejectionMessage === 'string' &&
        waConfig.settings.audioRejectionMessage.trim()
      ) {
        return waConfig.settings.audioRejectionMessage.trim();
      }
    } catch (err) {
      console.warn('[NotificationService] No se pudo obtener plantilla personalizada de rechazo de audio, usando predeterminada:', err);
    }

    return fallbackMessage;
  }

  public async getTemplates(tenantId: string) {
    await this.ensureDefaultTemplates(tenantId);
    return this.templateRepo.findAllByTenant(tenantId);
  }

  public async saveTemplate(tenantId: string, templateData: any) {
    return this.templateRepo.upsertTemplate(tenantId, templateData);
  }

  public async getLogs(tenantId: string, limit: number = 50) {
    return this.logRepo.findLogsByTenant(tenantId, limit);
  }

  public async recordWhatsAppDelivery(events: WhatsAppDeliveryEvent[]): Promise<void> {
    await this.logRepo.recordWhatsAppDelivery(events);
  }

  /**
   * Processes inbound webhook from Meta WhatsApp Cloud API and persists incoming messages
   * into both Patient and Order chat histories.
   */
  public async processInboundWhatsAppPayload(body: any): Promise<{ success: boolean; processedMessages: number }> {
    try {
      const entries = body?.entry || [];
      let count = 0;
      const nowIso = new Date().toISOString();

      for (const entry of entries) {
        const changes = entry?.changes || [];
        for (const change of changes) {
          const value = change?.value;
          const messages = value?.messages || [];
          const contacts = value?.contacts || [];

          for (const msg of messages) {
            const senderPhone = String(msg.from || '').trim();
            if (!senderPhone) continue;

            const contactName = contacts.find((c: any) => c.wa_id === senderPhone)?.profile?.name || 'Paciente WhatsApp';
            const mediaType = this.getInboundMediaType(msg.type);
            const media = mediaType ? (msg[msg.type] || (mediaType === 'audio' ? (msg.audio || msg.voice) : undefined)) : undefined;
            const mediaData = media?.id ? await this.downloadInboundWhatsAppMedia(media.id, 'TEN-0001') : null;
            const { text: textContent, diagnostics } = describeInboundWhatsAppMessage(
              msg,
              mediaType ? this.getInboundMediaLabel(mediaType, media?.filename) : undefined,
              media?.caption
            );
            const inboundDiagnostics = {
              ...diagnostics,
              ...(mediaType ? {
                media: {
                  id: media?.id,
                  downloadStatus: mediaData ? 'downloaded' : media?.id ? 'unavailable' : 'missing_media_id'
                }
              } : {})
            };
            if (diagnostics.fallbackReason || (mediaType && !mediaData)) {
              console.warn('[WhatsApp Webhook Inbound] Content could not be fully interpreted', inboundDiagnostics);
            }

            console.log(`[WhatsApp Webhook Inbound] Mensaje recibido de ${senderPhone} (${contactName}): "${textContent}"`);

            const newMessage: any = {
              id: msg.id || generateMessageId(),
              sender: 'paciente',
              senderName: contactName,
              senderRole: 'paciente',
              text: textContent,
              ...(mediaType ? { fileType: mediaType } : {}),
              ...(mediaData ? {
                fileUrl: mediaData.dataUrl,
                fileName: media?.filename || mediaData.fileName || this.defaultMediaFileName(mediaType, mediaData.mimeType),
                mimeType: mediaData.mimeType
              } : {}),
              timestamp: nowIso,
              status: 'delivered'
            };

            // 1. Search existing patient by phone
            const matchingPatients = await this.patientRepo.findByPhone(senderPhone);
            let targetPatient = matchingPatients.length > 0 ? matchingPatients[0] : null;

            if (targetPatient) {
              const currentMessages = Array.isArray(targetPatient.messages) ? targetPatient.messages : [];
              targetPatient.messages = [...currentMessages, newMessage];
              targetPatient.lastPatientWhatsAppInteractionAt = nowIso;
              await targetPatient.save();
            } else {
              // Create new patient record so the conversation is never lost and is immediately visible in chat history
              const patientCount = (await this.patientRepo.findByTenant('TEN-0001')).length;
              const newPatientId = generatePatientId(patientCount);

              const nameParts = contactName.trim().split(/\s+/);
              const firstName = nameParts[0] || contactName;
              const parsedLastName = nameParts.slice(1).join(' ') || '';

              targetPatient = await this.patientRepo.create({
                id: newPatientId,
                dni: senderPhone,
                name: firstName,
                lastName: parsedLastName,
                phone: senderPhone,
                tenantId: 'TEN-0001',
                status: 'Activo',
                messages: [newMessage],
                lastPatientWhatsAppInteractionAt: nowIso
              });
            }

            // 2. Also update any active orders for this patient
            const matchingOrders = await this.orderRepo.findByPatientPhone(senderPhone);
            for (const order of matchingOrders) {
              const existingMessages = Array.isArray(order.messages) ? order.messages : [];
              order.messages = [...existingMessages, newMessage];
              order.lastPatientWhatsAppInteractionAt = nowIso;
              await this.orderRepo.update(order.id, {
                messages: order.messages,
                lastPatientWhatsAppInteractionAt: order.lastPatientWhatsAppInteractionAt
              });
            }

            // 3. Register in Audit Log
            await auditLogService.log({
              tenantId: targetPatient?.tenantId || 'TEN-0001',
              action: 'WHATSAPP_INBOUND_MESSAGE',
              entity: 'Patient',
              entityId: targetPatient?.id || senderPhone,
              details: `Mensaje de WhatsApp recibido de ${contactName} (${senderPhone}): "${textContent.substring(0, 80)}"`,
              changes: { inboundWhatsApp: inboundDiagnostics }
            });

            // 4. Si el mensaje recibido es un audio o nota de voz, responder automáticamente que no se procesan audios
            if (mediaType === 'audio') {
              const tenantId = targetPatient?.tenantId || 'TEN-0001';
              const patientName = targetPatient?.name || contactName;
              const rejectionText = await this.getAudioRejectionMessage(tenantId, patientName);
              const audioDispatch = await this.sendNotification({
                tenantId, channel: 'whatsapp', to: senderPhone, body: rejectionText,
              }).catch(() => ({ success: false, error: 'WhatsApp dispatch failed.' }));
              const replyTimestamp = new Date().toISOString();

              const autoReplyMessage: any = {
                id: generateMessageId(),
                sender: 'sistema',
                senderName: 'Sistema',
                senderRole: 'sistema',
                text: whatsAppChatText(audioDispatch, rejectionText),
                timestamp: replyTimestamp,
                status: 'sent'
              };

              // Persistir respuesta automática en el paciente
              const updatedPatientMessages = Array.isArray(targetPatient.messages) ? targetPatient.messages : [];
              targetPatient.messages = [...updatedPatientMessages, autoReplyMessage];
              await targetPatient.save();

              // Persistir respuesta en pedidos vinculados
              for (const order of matchingOrders) {
                const updatedOrderMessages = Array.isArray(order.messages) ? order.messages : [];
                order.messages = [...updatedOrderMessages, autoReplyMessage];
                await this.orderRepo.update(order.id, {
                  messages: order.messages
                });
              }

              // Registrar en auditoría
              await auditLogService.log({
                tenantId,
                action: 'WHATSAPP_AUDIO_REJECTED',
                entity: 'Patient',
                entityId: targetPatient?.id || senderPhone,
                details: `Respuesta automática enviada a ${contactName} (${senderPhone}): Aviso de audio no soportado.`
              });
            }

            count++;
          }
        }
      }

      return { success: true, processedMessages: count };
    } catch (err: any) {
      console.error('Error procesando webhook de WhatsApp:', err);
      return { success: false, processedMessages: 0 };
    }
  }

  public isWithinWhatsApp24hWindow(recordWithInteraction: { lastPatientWhatsAppInteractionAt?: string } | null | undefined): boolean {
    if (!recordWithInteraction || !recordWithInteraction.lastPatientWhatsAppInteractionAt) return false;
    const lastInteraction = new Date(recordWithInteraction.lastPatientWhatsAppInteractionAt).getTime();
    if (isNaN(lastInteraction)) return false;
    const hoursDifference = (Date.now() - lastInteraction) / (1000 * 60 * 60);
    return hoursDifference < 24;
  }

  /**
   * Dispatches WhatsApp notification to patient when a doctor/collaborator sends an inquiry or reply.
   */
  public async sendDoctorInquiryWhatsApp(params: {
    tenantId: string;
    patientPhone: string;
    patientName: string;
    doctorName: string;
    orderId: string;
    messageText: string;
    media?: ChatMediaPayload;
    interactionRecord?: { lastPatientWhatsAppInteractionAt?: string };
  }): Promise<SendNotificationResult> {
    const { tenantId, patientPhone, patientName, doctorName, orderId, messageText, interactionRecord, media } = params;
    if (!patientPhone) {
      return { success: false, error: 'Número de teléfono no disponible para este paciente.' };
    }

    try {
      const isWithin24h = this.isWithinWhatsApp24hWindow(interactionRecord);

      if (isWithin24h) {
        if (media) {
          return await this.sendWhatsAppMedia(tenantId, patientPhone, media, messageText);
        }
        return await this.sendNotification({
          tenantId,
          channel: 'whatsapp',
          to: patientPhone,
          body: `Receta #${orderId}\n${messageText}`
        });
      }

      const waConfig = await this.getConfig(tenantId, 'whatsapp');
      if (media) {
        if (media.fileType !== 'image') {
          return { success: false, error: 'Este tipo de archivo requiere una respuesta reciente del paciente en WhatsApp.' };
        }
        const imageId = await this.uploadWhatsAppMedia(tenantId, media);
        return await this.sendNotification({
          tenantId,
          channel: 'whatsapp',
          to: patientPhone,
          templateCode: String(waConfig?.credentials?.doctorInquiryImageTemplateCode || 'consulta_medica_imagen'),
          templateLanguage: String(waConfig?.credentials?.doctorInquiryImageTemplateLanguage || 'es_AR'),
          templateImageId: imageId,
          strictTemplate: true,
          variables: {
            messagePreview: messageText.length > 1000 ? `${messageText.substring(0, 997)}...` : messageText
          },
          body: messageText
        });
      }
      const templateCode = (waConfig?.credentials?.doctorInquiryTemplateCode || waConfig?.credentials?.templateCode || 'primer_mensaje') as string;

      return await this.sendNotification({
        tenantId,
        channel: 'whatsapp',
        to: patientPhone,
        templateCode,
        variables: {
          messagePreview: messageText.length > 1000 ? `${messageText.substring(0, 997)}...` : messageText
        },
        body: `Receta #${orderId}\n${messageText}`
      });
    } catch (err: any) {
      console.error('Error al despachar notificación de consulta médica WhatsApp:', err);
      return { success: false, error: err.message || 'Error al despachar WhatsApp' };
    }
  }

  private getInboundMediaType(type: string): ChatMediaPayload['fileType'] | null {
    if (type === 'audio' || type === 'voice') return 'audio';
    if (type === 'image' || type === 'video' || type === 'document' || type === 'sticker') return type;
    return null;
  }

  private getInboundMediaLabel(type: ChatMediaPayload['fileType'] | null, fileName?: string): string {
    if (type === 'image') return '[Imagen recibida por WhatsApp]';
    if (type === 'audio') return '[Nota de voz recibida por WhatsApp]';
    if (type === 'video') return '[Video recibido por WhatsApp]';
    if (type === 'sticker') return '[Sticker recibido por WhatsApp]';
    if (type === 'document') return `[Documento: ${fileName || 'archivo adjunto'}]`;
    return '[Mensaje de WhatsApp]';
  }

  private defaultMediaFileName(type: ChatMediaPayload['fileType'] | null, mimeType: string): string {
    const extension = mimeType.split('/')[1]?.split(';')[0] || 'bin';
    return `${type || 'archivo'}-${Date.now()}.${extension}`;
  }

  private async getWhatsAppAccessToken(tenantId: string): Promise<string> {
    const config = await this.getWhatsAppConfig(tenantId);
    return String(config?.credentials?.accessToken || process.env.WHATSAPP_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN || '').trim();
  }

  private async getWhatsAppConfig(tenantId: string) {
    return (await this.getConfig(tenantId, 'whatsapp')) ||
      (tenantId !== 'TEN-0001' ? await this.getConfig('TEN-0001', 'whatsapp') : null);
  }

  private async downloadInboundWhatsAppMedia(mediaId: string, tenantId: string): Promise<{ dataUrl: string; mimeType: string; fileName?: string } | null> {
    try {
      const accessToken = await this.getWhatsAppAccessToken(tenantId);
      if (!accessToken) return null;
      const apiVersion = process.env.WHATSAPP_API_VERSION || 'v21.0';
      const metadataResponse = await fetch(`https://graph.facebook.com/${apiVersion}/${encodeURIComponent(mediaId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!metadataResponse.ok) return null;
      const metadata = await metadataResponse.json() as { url?: string; mime_type?: string; file_size?: number };
      if (!metadata.url || (metadata.file_size && metadata.file_size > MAX_PERSISTED_CHAT_MEDIA_BYTES)) return null;
      const fileResponse = await fetch(metadata.url, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!fileResponse.ok) return null;
      const buffer = Buffer.from(await fileResponse.arrayBuffer());
      if (buffer.byteLength > MAX_PERSISTED_CHAT_MEDIA_BYTES) return null;
      const mimeType = metadata.mime_type || fileResponse.headers.get('content-type') || 'application/octet-stream';
      return { dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`, mimeType };
    } catch (error) {
      console.warn('[NotificationService] Unable to download inbound WhatsApp media:', error);
      return null;
    }
  }

  // US-012: Share the upload between direct media and approved IMAGE templates.
  private async uploadWhatsAppMedia(tenantId: string, media: ChatMediaPayload): Promise<string> {
    const accessToken = await this.getWhatsAppAccessToken(tenantId);
    const config = await this.getWhatsAppConfig(tenantId);
    const phoneNumberId = String(config?.credentials?.phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || process.env.META_PHONE_NUMBER_ID || '').trim();
    if (!accessToken || !phoneNumberId) throw new Error('WhatsApp no configurado para enviar archivos.');
    const match = media.dataUrl.match(/^data:([^;,]+);base64,(.+)$/s);
    if (!match) throw new Error('El archivo adjunto no tiene un formato válido.');
    const mimeType = match[1];
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.byteLength > MAX_PERSISTED_CHAT_MEDIA_BYTES) throw new Error('El archivo excede el límite de 8 MB.');
    const apiVersion = process.env.WHATSAPP_API_VERSION || 'v21.0';
    const uploadBody = new FormData();
    uploadBody.set('messaging_product', 'whatsapp');
    uploadBody.set('file', new Blob([buffer], { type: mimeType }), media.fileName || 'adjunto');
    const uploadResponse = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/media`, {
      method: 'POST', headers: { Authorization: `Bearer ${accessToken}` }, body: uploadBody
    });
    const upload = await uploadResponse.json() as { id?: string; error?: { message?: string } };
    if (!uploadResponse.ok || !upload.id) throw new Error(upload.error?.message || 'No se pudo cargar el archivo en WhatsApp.');
    return upload.id;
  }

  private async sendWhatsAppMedia(tenantId: string, patientPhone: string, media: ChatMediaPayload, caption: string): Promise<SendNotificationResult> {
    const accessToken = await this.getWhatsAppAccessToken(tenantId);
    const config = await this.getWhatsAppConfig(tenantId);
    const phoneNumberId = String(config?.credentials?.phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || process.env.META_PHONE_NUMBER_ID || '').trim();
    const apiVersion = process.env.WHATSAPP_API_VERSION || 'v21.0';
    const mediaId = await this.uploadWhatsAppMedia(tenantId, media);
    const type = media.fileType === 'pdf' ? 'document' : media.fileType;
    const recipient = formatWhatsAppPhone(patientPhone, String(config?.credentials?.defaultCountryCode || process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '54'));
    if (!recipient) return { success: false, error: 'Número de teléfono de destino inválido.' };
    const payload: any = { messaging_product: 'whatsapp', recipient_type: 'individual', to: recipient, type };
    payload[type || 'document'] = { id: mediaId };
    if (type === 'document' && media.fileName) payload.document.filename = media.fileName;
    if (caption && (type === 'image' || type === 'video' || type === 'document')) payload[type].caption = caption;
    const sendResponse = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    const sent = await sendResponse.json() as { messages?: Array<{ id?: string }>; error?: { message?: string } };
    const result: SendNotificationResult = sendResponse.ok
      ? { success: true, messageId: sent.messages?.[0]?.id, messageText: payload[type]?.caption || '' }
      : { success: false, error: sent.error?.message || 'WhatsApp rechazó el archivo.' };
    await this.logRepo.createLog({
      tenantId,
      recipient: patientPhone,
      channel: 'whatsapp',
      body: caption,
      status: result.success ? 'sent' : 'failed',
      messageId: result.messageId,
      error: result.error
    });
    return result;
  }

  /**
   * Dispatches WhatsApp notification when an order is issued/ready with PDF link.
   */
  public async sendRecipeIssuedWhatsApp(params: {
    tenantId: string;
    patientPhone: string;
    patientName: string;
    orderId: string;
    recipeLink: string;
    interactionRecord?: { lastPatientWhatsAppInteractionAt?: string };
    recipePdfUrl?: string | null;
    obraSocial?: string | null;
    obraSocialNumber?: string | null;
  }): Promise<SendNotificationResult> {
    const { tenantId, patientPhone, patientName, orderId, recipeLink, interactionRecord, recipePdfUrl, obraSocial, obraSocialNumber } = params;
    if (!patientPhone) {
      return { success: false, error: 'Número de teléfono no disponible para este paciente.' };
    }

    try {
      const isWithin24h = this.isWithinWhatsApp24hWindow(interactionRecord);
      const isElectronic = recipePdfUrl === 'PAMI' || recipePdfUrl === 'IOMA';

      if (isElectronic) {
        const osName = recipePdfUrl;
        const affiliateNumber = obraSocialNumber || 'No especificado';
        
        if (isWithin24h) {
          return await this.sendNotification({
            tenantId,
            channel: 'whatsapp',
            to: patientPhone,
            body: `¡Hola ${patientName}! Tu solicitud #${orderId} ha sido aprobada por el profesional médico.\n\nSu receta ya ha sido emitida y transmitida a la red de farmacias.\nPodrá retirarla con su DNI o Carnet de obra social que lo acredite.`
          });
        }

        const electronicTemplateCode = recipePdfUrl === 'IOMA'
          ? 'receta_ioma'
          : 'receta_pami_ioma';

        return await this.sendNotification({
          tenantId,
          channel: 'whatsapp',
          to: patientPhone,
          templateCode: electronicTemplateCode,
          variables: {
            patientName,
            orderId
          },
          body: recipePdfUrl === 'IOMA'
            ? `¡Hola ${patientName}! Tu receta médica #${orderId} ya ha sido emitida y transmitida a la red de farmacias.\nPara visualizarla y retirarla ya está  disponible en la aplicación de IOMA desde tu teléfono, opción: mis recetas para retirar.`
            : `¡Hola ${patientName}! Tu receta #${orderId} ya ha sido emitida y transmitida a la red de farmacias.\nPodrá retirarla con su DNI o Carnet de obra social que lo acredite.`
        });
      }

      if (isWithin24h) {
        return await this.sendNotification({
          tenantId,
          channel: 'whatsapp',
          to: patientPhone,
          body: `¡Hola ${patientName}! Tu receta #${orderId} ha sido emitida exitosamente por el profesional médico.\n\nPuedes acceder a tu receta aquí:\n${recipeLink}`
        });
      }

      const waConfig = await this.getConfig(tenantId, 'whatsapp');
      const templateCode = (waConfig?.credentials?.issuedTemplateCode || waConfig?.credentials?.templateCode || 'receta_emitida') as string;

      return await this.sendNotification({
        tenantId,
        channel: 'whatsapp',
        to: patientPhone,
        templateCode: templateCode || undefined,
        variables: {
          patientName,
          orderId,
          recipeLink
        },
        body: `¡Hola ${patientName}! Tu receta #${orderId} ha sido emitida por el profesional médico. Podés acceder a tu receta ingresando aquí: ${recipeLink}`
      });
    } catch (err: any) {
      console.error('Error enviando notificación de receta emitida:', err);
      return { success: false, error: err.message || 'Error al despachar WhatsApp' };
    }
  }

  /**
   * Dispatches Email notification when an order is issued/ready with PDF link.
   */
  public async sendRecipeIssuedEmail(params: {
    tenantId: string;
    patientEmail: string;
    patientName: string;
    orderId: string;
    recipeLink: string;
    recipePdfUrl?: string | null;
    obraSocial?: string | null;
    obraSocialNumber?: string | null;
  }): Promise<SendNotificationResult> {
    const { tenantId, patientEmail, patientName, orderId, recipeLink, recipePdfUrl, obraSocial, obraSocialNumber } = params;
    if (!patientEmail) {
      return { success: false, error: 'Correo electrónico no disponible para este paciente.' };
    }

    try {
      const isElectronic = recipePdfUrl === 'PAMI' || recipePdfUrl === 'IOMA';
      const osName = recipePdfUrl;
      const affiliateNumber = obraSocialNumber || 'No especificado';

      const htmlBody = isElectronic ? `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; margin: 0; padding: 24px; color: #1e293b;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 580px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 2px 4px -2px rgba(0, 0, 0, 0.05); border: 1px solid #e2e8f0;">
    <tr>
      <td style="background: linear-gradient(135deg, #10b981 0%, #059669 100%); padding: 32px 24px; text-align: center; color: #ffffff;">
        <div style="font-size: 28px; margin-bottom: 8px;">✅</div>
        <h1 style="margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.025em; color: #ffffff;">Prescripción Electrónica Lista</h1>
        <p style="margin: 6px 0 0 0; font-size: 13px; opacity: 0.9; color: #e0e7ff;">Mi Receta Digital • Emisión ${osName}</p>
      </td>
    </tr>
    <tr>
      <td style="padding: 32px 24px;">
        <p style="font-size: 15px; line-height: 1.6; margin: 0 0 16px 0;">Hola <strong style="color: #0f172a;">${patientName}</strong>,</p>
        <p style="font-size: 14px; line-height: 1.6; color: #475569; margin: 0 0 24px 0;">
          El profesional médico ha completado la auditoría clínica y ha emitido tu receta electrónica para la solicitud <strong>#${orderId}</strong>.
        </p>
        <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 12px; padding: 20px; margin: 20px 0; text-align: center;">
          <p style="margin: 0 0 8px 0; font-size: 14px; color: #166534; font-weight: bold;">
            Los medicamentos están listos para ser retirados en la farmacia
          </p>
          <p style="margin: 0 0 8px 0; font-size: 13px; color: #1e293b;">
            Se ha emitido la orden a través del sistema de <strong>${osName}</strong>.
          </p>
          <div style="display: inline-block; background-color: #ffffff; padding: 10px 20px; border-radius: 8px; border: 1px solid #bbf7d0; font-family: monospace; font-size: 16px; font-weight: bold; color: #166534;">
            Nro de Afiliado: ${affiliateNumber}
          </div>
          <p style="margin: 8px 0 0 0; font-size: 11px; color: #15803d; font-style: italic;">
            Presentando tu carnet de obra social en tu farmacia habitual podrás retirar la medicación.
          </p>
        </div>
      </td>
    </tr>
    <tr>
      <td style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 20px 24px; text-align: center; font-size: 11px; color: #94a3b8;">
        Este es un mensaje automático de notificación médica. Si tienes dudas, puedes consultar en el portal de pacientes.
      </td>
    </tr>
  </table>
</body>
</html>
      `.trim() : `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; margin: 0; padding: 24px; color: #1e293b;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 580px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 2px 4px -2px rgba(0, 0, 0, 0.05); border: 1px solid #e2e8f0;">
    <tr>
      <td style="background: linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%); padding: 32px 24px; text-align: center; color: #ffffff;">
        <div style="font-size: 28px; margin-bottom: 8px;">📋</div>
        <h1 style="margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.025em; color: #ffffff;">Tu Receta Digital está Lista</h1>
        <p style="margin: 6px 0 0 0; font-size: 13px; opacity: 0.9; color: #e0e7ff;">Mi Receta Digital • Prescripción Médica Electrónica</p>
      </td>
    </tr>
    <tr>
      <td style="padding: 32px 24px;">
        <p style="font-size: 15px; line-height: 1.6; margin: 0 0 16px 0;">Hola <strong style="color: #0f172a;">${patientName}</strong>,</p>
        <p style="font-size: 14px; line-height: 1.6; color: #475569; margin: 0 0 24px 0;">
          El profesional médico ha completado la auditoría clínica y emitido tu receta digital oficial correspondiente a la solicitud <strong>#${orderId}</strong>.
        </p>
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="margin: 28px 0; text-align: center;">
          <tr>
            <td align="center">
              <a href="${recipeLink}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #2563eb; color: #ffffff; text-decoration: none; font-size: 14px; font-weight: 700; padding: 14px 28px; border-radius: 12px; box-shadow: 0 4px 12px rgba(37, 99, 235, 0.25);">
                Abrir Receta 📄
              </a>
            </td>
          </tr>
        </table>
        <div style="background-color: #f1f5f9; border-radius: 10px; padding: 14px; margin-top: 24px; font-size: 12px; color: #64748b; line-height: 1.5;">
          <strong>¿Problemas con el botón?</strong><br/>
          También podés acceder directamente copiando y pegando el siguiente enlace en tu navegador:<br/>
          <a href="${recipeLink}" style="color: #2563eb; word-break: break-all;">${recipeLink}</a>
        </div>
      </td>
    </tr>
    <tr>
      <td style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 20px 24px; text-align: center; font-size: 11px; color: #94a3b8;">
        Este es un mensaje automático de notificación médica. Si tienes dudas, puedes consultar en el portal de pacientes.
      </td>
    </tr>
  </table>
</body>
</html>
      `.trim();

      return await this.sendNotification({
        tenantId,
        channel: 'email',
        to: patientEmail,
        subject: `Tu receta digital #${orderId} ha sido emitida`,
        body: htmlBody
      });
    } catch (err: any) {
      console.error('Error enviando notificación de receta emitida por Email:', err);
      return { success: false, error: err.message || 'Error al despachar Email' };
    }
  }

  /**
   * Dispatches WhatsApp notification when an order is rejected, notifying the patient that
   * the clinical audit did not approve it and that support will coordinate the full refund.
   */
  public async sendRecipeRejectedWhatsApp(params: {
    tenantId: string;
    patientPhone: string;
    patientName: string;
    orderId: string;
    reason?: string;
    refundAmount?: string;
    interactionRecord?: { lastPatientWhatsAppInteractionAt?: string };
  }): Promise<SendNotificationResult> {
    const { 
      tenantId, 
      patientPhone, 
      patientName, 
      orderId, 
      reason = 'Evaluación clínica del profesional médico', 
      interactionRecord 
    } = params;

    if (!patientPhone) {
      return { success: false, error: 'Número de teléfono no disponible para este paciente.' };
    }

    try {
      const isWithin24h = this.isWithinWhatsApp24hWindow(interactionRecord);

      if (isWithin24h) {
        return await this.sendNotification({
          tenantId,
          channel: 'whatsapp',
          to: patientPhone,
          body: `Hola ${patientName}, le informamos que su solicitud de receta #${orderId} no pudo ser aprobada tras la auditoría médica.\n\nMotivo clínico: ${reason}\n\nNuestro equipo se pondrá en contacto con usted a la brevedad para coordinar la devolución total del dinero abonado.`
        });
      }

      const waConfig = await this.getConfig(tenantId, 'whatsapp');
      const templateCode = (waConfig?.credentials?.rejectedTemplateCode || waConfig?.credentials?.templateCode || 'receta_rechazada') as string;

      return await this.sendNotification({
        tenantId,
        channel: 'whatsapp',
        to: patientPhone,
        templateCode: templateCode || undefined,
        variables: {
          patientName,
          orderId
        },
        body: `Hola ${patientName}, su solicitud #${orderId} no pudo ser aprobada (${reason}). Nos pondremos en contacto para coordinar la devolución del dinero.`
      });
    } catch (err: any) {
      console.error('Error enviando notificación de receta rechazada:', err);
      return { success: false, error: err.message || 'Error al despachar WhatsApp' };
    }
  }
}

export const notificationService = new NotificationService();
