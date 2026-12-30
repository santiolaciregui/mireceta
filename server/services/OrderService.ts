import { whatsAppChatText } from './notification/WhatsAppMessageText.js';
import type { SendNotificationResult } from './notification/adapters/NotificationAdapter.js';
import { FirstRequestPromotionService, benefitAudit } from './FirstRequestPromotionService.js';
import { cancellableOrderStatuses } from '../../src/utils/orderCancellation.js';
import {observeAnalyticsOrder} from './analyticsStore.js';
import { OrderRepository } from '../repositories/OrderRepository.js';
import { PatientRepository } from '../repositories/PatientRepository.js';
import { TenantRepository } from '../repositories/TenantRepository.js';
import { auditLogService } from './AuditLogService.js';
import { notificationService } from './NotificationService.js';
import { chatService } from './ChatService.js';
import { storageService } from './storage/StorageService.js';
import { addAuditLogEntry } from '../utils/orderUtils.js';
import { cleanDni } from '../utils/formatters.js';
import { PricingService } from './PricingService.js';
import { PaymentService } from './PaymentService.js';
import { generateOrderId, generateMessageId } from '../utils/idGenerator.js';
import {
  hasPaymentInformationUpdate,
  normalizePaymentInformationUpdate,
  PaymentInformationUpdate,
} from './orderPaymentUpdate.js';
import {
  hasPatientInformationUpdate,
  validateAndNormalizePatientInformation,
  getPatientChangeSummary,
  isAuthorizedToEditPatient,
} from './patientInformationUpdate.js';
import { PatientService } from './PatientService.js';
import { getOrderRecipeFiles, validateRecipeFiles } from '../utils/recipeFiles.js';
import { coverageChange, coverageSnapshot, validateCoverageConfirmation } from './coverageAudit.js';
import { sanitizeFlowContext, writeFlowAudit } from './orderFlowAudit.js';
import { assertCheckoutAccess, assertCheckoutPayable } from './checkoutAccess.js';

export class OrderService {
  private orderRepo: OrderRepository;
  private patientRepo: PatientRepository;
  private tenantRepo: TenantRepository;
  private paymentService: PaymentService;
  private patientService: PatientService;

  constructor() {
    this.orderRepo = new OrderRepository();
    this.patientRepo = new PatientRepository();
    this.tenantRepo = new TenantRepository();
    this.paymentService = new PaymentService();
    this.patientService = new PatientService();
  }

  private async refreshPendingOrderLimitAlert(tenantId: string): Promise<void> {
    try {
      await notificationService.evaluatePendingOrderLimitAlert(tenantId);
    } catch (error) {
      console.error('[OrderService] Pending order limit evaluation failed:', error);
    }
  }

  private sanitizeOrderMessages(messages: any[]): any[] {
    if (!Array.isArray(messages)) return messages;
    return messages.map((msg) => {
      if (!msg || typeof msg !== 'object') return msg;
      if (msg.fileType === 'text') {
        const sanitized = { ...msg };
        delete sanitized.fileType;
        if (sanitized.fileUrl === 'PAMI' || sanitized.fileUrl === 'IOMA') {
          delete sanitized.fileUrl;
          delete sanitized.fileName;
        }
        return sanitized;
      }
      return msg;
    });
  }

  // US-017: Keep the same snapshot and ID in the order and patient conversation.
  private async appendConversationMessage(order: any, message: any): Promise<void> {
    order.messages = this.sanitizeOrderMessages([...(order.messages || []).filter((existing: any) => existing.id !== message.id), message]);
    if (!order.patientDni) return;
    try {
      const patient = await this.patientRepo.findByDni(cleanDni(order.patientDni), order.tenantId || 'TEN-0001');
      if (patient) {
        patient.messages = this.sanitizeOrderMessages([...(patient.messages || []).filter((existing: any) => existing.id !== message.id), message]);
        await patient.save();
      }
    } catch (error) {
      console.error('[OrderService] Unable to save the patient conversation snapshot:', error);
    }
  }

  async getOrdersForUser(currentUser: any, summaryOnly = false) {
    const tenantId = currentUser?.tenantId || 'TEN-0001';

    if (currentUser?.role === 'paciente') {
      const patientDniClean = cleanDni(currentUser.identifier);
      const rawPatientDni = (currentUser.identifier || '').trim();
      const dependentDnisClean = (currentUser.dependents || [])
        .map((d: any) => cleanDni(d.dni || d.identifier))
        .filter(Boolean);
      const rawDependentDnis = (currentUser.dependents || [])
        .flatMap((d: any) => [d.dni, d.identifier])
        .filter(Boolean)
        .map((s: string) => s.trim());

      const targetDnis = Array.from(
        new Set([patientDniClean, rawPatientDni, ...dependentDnisClean, ...rawDependentDnis])
      ).filter(Boolean);

      const candidateOrders = summaryOnly
        ? await this.orderRepo.findSummariesByPatientDnis(tenantId, targetDnis)
        : await this.orderRepo.findByPatientDnis(tenantId, targetDnis);

      return candidateOrders.filter((o: any) => {
        const orderDniClean = cleanDni(o.patientDni);
        const titularDniClean = cleanDni(o.requestedByTitularDni);
        return (
          orderDniClean === patientDniClean ||
          dependentDnisClean.includes(orderDniClean) ||
          titularDniClean === patientDniClean
        );
      });
    }

    return summaryOnly
      ? this.orderRepo.findSummariesByTenant(tenantId)
      : this.orderRepo.findByTenant(tenantId);
  }

  async getOrderForUser(id: string, currentUser: any, accessOnly = false) {
    const order: any = accessOnly
      ? await this.orderRepo.findAccessSnapshot(id)
      : await this.orderRepo.findById(id);
    if (!order) throw new Error('Pedido no encontrado.');

    const tenantId = currentUser?.tenantId || 'TEN-0001';
    if ((order.tenantId || 'TEN-0001') !== tenantId) {
      throw new Error('Acceso no autorizado a este pedido.');
    }

    if (currentUser?.role === 'paciente') {
      const patientDniClean = cleanDni(currentUser.identifier);
      const dependentDnisClean = (currentUser.dependents || [])
        .map((dependent: any) => cleanDni(dependent.dni || dependent.identifier))
        .filter(Boolean);
      const orderDniClean = cleanDni(order.patientDni);
      const titularDniClean = cleanDni(order.requestedByTitularDni);
      const canAccess =
        orderDniClean === patientDniClean ||
        dependentDnisClean.includes(orderDniClean) ||
        titularDniClean === patientDniClean;

      if (!canAccess) throw new Error('Acceso no autorizado a este pedido.');
    }

    return order;
  }

  async getCheckoutAttempt(clientRequestId: string, currentUser: any) {
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(clientRequestId)) throw new Error('Identificador inválido.');
    const order = await this.orderRepo.findByClientRequestId(clientRequestId);
    if (!order) return { orderId: null };
    assertCheckoutAccess(order, currentUser);
    return { orderId: order.id };
  }

  async createOrder(orderData: any, currentUser: any) {
    const flowContext = sanitizeFlowContext(orderData.flowContext);
    const { flowContext: _discardedTrace, analyticsContext, ...businessData } = orderData;
    orderData = businessData;
    // Promotion metadata is server-owned, including on non-promotional requests.
    const promotionConfirmation = orderData.promotionConfirmation;
    delete orderData.firstRequestBenefit;
    delete orderData.checkoutEverStarted;
    delete orderData.promotionConfirmation;
    // Prescription metadata belongs to the staff workflow after request creation.
    delete orderData.recipeFiles;
    delete orderData.recipePdfUrl;
    delete orderData.recipePdfName;
    delete orderData.issuedByDoctorId;
    delete orderData.issuedByDoctorName;
    delete orderData.createdByOperatorId;
    delete orderData.createdByOperatorName;
    if (orderData.status === 'Emitida' || orderData.status === 'Enviada') {
      throw new Error('La receta se emite después de crear la solicitud.');
    }
    if (currentUser?.role === 'admin') {
      throw new Error('Los administradores no tienen permiso para crear solicitudes, solo pueden visualizarlas.');
    }

    const coverageConfirmation = validateCoverageConfirmation(orderData.coverageConfirmation, orderData);

    const newId = generateOrderId();

    const tenantIdToUse = currentUser?.role === 'paciente' ? (currentUser.tenantId || 'TEN-0001') : (currentUser?.tenantId || orderData.tenantId || 'TEN-0001');
    const clientRequestId = typeof orderData.clientRequestId === 'string'
      ? orderData.clientRequestId.trim()
      : '';

    if (clientRequestId) {
      const existingOrder: any = await this.orderRepo.findByClientRequestId(clientRequestId);
      if (existingOrder) {
        if (existingOrder.tenantId !== tenantIdToUse) {
          throw new Error('La solicitud no pertenece al centro médico actual.');
        }

        assertCheckoutAccess(existingOrder, currentUser);

        if (cleanDni(existingOrder.patientDni || '') !== cleanDni(orderData.patientDni || currentUser?.identifier || '')) {
          throw new Error('Este intento pertenece a otro paciente. Revisá la solicitud existente.');
        }

        if (coverageConfirmation && coverageChange(existingOrder, orderData)) {
          await auditLogService.log({
            tenantId: tenantIdToUse,
            currentUser,
            action: 'ORDER_COVERAGE_MISMATCH',
            entity: 'Order',
            entityId: existingOrder.id,
            details: `Se bloqueó un nuevo intento de pago porque la cobertura confirmada no coincide con la solicitud ${existingOrder.id}.`,
            changes: {
              persistedCoverage: coverageSnapshot(existingOrder),
              attemptedCoverage: coverageSnapshot(orderData),
              clientConfirmation: coverageConfirmation,
            },
          });
          throw new Error('La cobertura cambió después de crear esta solicitud. No se inició otro pago; solicitá la corrección de la solicitud existente.');
        }

        if (promotionConfirmation) {
          return new FirstRequestPromotionService().apply(currentUser, existingOrder.id, promotionConfirmation);
        }

        for (const field of ['obraSocial', 'obraSocialNumber', 'medicationText', 'diagnostic', 'comments']) {
          if (orderData[field] !== undefined && String(orderData[field] || '').trim() !== String(existingOrder[field] || '').trim()) {
            throw new Error(`Los datos cambiaron después de crear la solicitud ${existingOrder.id}. Revisá la solicitud existente o iniciá una nueva.`);
          }
        }

        const isReplacingRejectedCheckout =
          orderData.paymentRetryOrderId === existingOrder.id &&
          orderData.paymentMethod === 'transfer' &&
          existingOrder.paymentMethod === 'mp' &&
          !['approved', 'exempt', 'refunded'].includes(existingOrder.paymentStatus);

        if (isReplacingRejectedCheckout) {
          assertCheckoutPayable(existingOrder);
          if (!orderData.paymentReceiptUrl) {
            throw new Error('Debe adjuntar el comprobante de transferencia bancaria para continuar.');
          }

          let paymentReceiptUrl = orderData.paymentReceiptUrl;
          if (paymentReceiptUrl.startsWith('data:') || paymentReceiptUrl.length > 500) {
            try {
              const fileName = orderData.paymentReceiptName || `comprobante_${existingOrder.id}.pdf`;
              paymentReceiptUrl = await storageService.saveRecipePdf(fileName, paymentReceiptUrl);
            } catch (storageErr) {
              console.error('[OrderService] Failed to store replacement transfer receipt:', storageErr);
              throw new Error('No se pudo guardar el comprobante de transferencia. Intente nuevamente.');
            }
          }

          const checkoutSnapshot = { status: existingOrder.status, paymentStatus: existingOrder.paymentStatus,
            paymentId: existingOrder.paymentId, paymentAmount: existingOrder.paymentAmount };
          existingOrder.paymentMethod = 'transfer';
          existingOrder.paymentReceiptUrl = paymentReceiptUrl;
          existingOrder.paymentReceiptName = orderData.paymentReceiptName || 'comprobante_transferencia';
          existingOrder.paymentId = `TRANS-${Math.floor(100000 + Math.random() * 900000)}`;
          existingOrder.paymentStatus = 'pending';
          existingOrder.paymentStage = 'awaiting_validation';
          existingOrder.status = 'En revisión';
          existingOrder.paymentDate = new Date().toISOString();
          addAuditLogEntry(
            existingOrder,
            'Método de pago actualizado',
            'Paciente',
            'El intento de Mercado Pago fue reemplazado por una transferencia bancaria con comprobante adjunto. Pendiente de validación.'
          );

          const updatedOrder = await this.orderRepo.updateCheckoutPayment(existingOrder.id, checkoutSnapshot, {
            paymentMethod: 'transfer', paymentReceiptUrl: existingOrder.paymentReceiptUrl,
            paymentReceiptName: existingOrder.paymentReceiptName, paymentId: existingOrder.paymentId,
            paymentStatus: 'pending', paymentStage: 'awaiting_validation', status: 'En revisión',
            paymentDate: existingOrder.paymentDate,
          }, existingOrder.auditLog[existingOrder.auditLog.length - 1]);
          if (!updatedOrder) throw new Error('La solicitud cambió durante el reintento. Revisá su estado antes de continuar.');
          await observeAnalyticsOrder(updatedOrder, {}, analyticsContext, currentUser);
          await this.refreshPendingOrderLimitAlert(existingOrder.tenantId);
          return updatedOrder;
        }

        if (Object.keys(flowContext).length) await writeFlowAudit(tenantIdToUse, 'create_reused', existingOrder.id, {
          clientReported: flowContext, reason: 'same_client_request_id',
        }, currentUser);
        await observeAnalyticsOrder(existingOrder, {}, analyticsContext, currentUser);
        return existingOrder;
      }
    }

    if (currentUser?.role === 'paciente') {
      if (orderData.paymentMethod && !['mp', 'transfer'].includes(orderData.paymentMethod)) throw new Error('Método de pago no disponible para pacientes.');
      orderData.paymentStatus = 'pending';
      orderData.status = 'Pendiente';
    }

    if (orderData.paymentMethod === 'transfer' && !orderData.paymentReceiptUrl) {
      throw new Error('Debe adjuntar el comprobante de transferencia bancaria para continuar.');
    }
    let basePricePerPrescription = 10000;
    try {
      const tenant = await this.tenantRepo.findById(tenantIdToUse);
      if (tenant && tenant.pricePerPrescription) {
         basePricePerPrescription = tenant.pricePerPrescription;
      }
    } catch(err) {
      console.error('Error fetching tenant pricing:', err);
    }

    // Calculate official price in backend
    const pricing = PricingService.calculatePrice({
      medicationItems: orderData.medicationItems,
      medicationPhotos: orderData.medicationPhotos,
      obraSocial: orderData.obraSocial,
      paymentMethod: orderData.paymentMethod,
      userRole: currentUser?.role,
      customAmount: orderData.paymentAmount,
      basePricePerPrescription,
    });

    let benefit;
    if (promotionConfirmation) {
      benefit = await new FirstRequestPromotionService().prepare(currentUser, { patientDni: orderData.patientDni || currentUser?.identifier, medicationMethod: orderData.medicationMethod, medicationItems: orderData.medicationItems, medicationPhotos: orderData.medicationPhotos, medicationPhotoUrl: orderData.medicationPhotoUrl }, promotionConfirmation);
      pricing.amount = benefit.finalAmount;
      pricing.amountFormatted = String(benefit.finalAmount);
      pricing.isExempt = benefit.finalAmount === 0;
      pricing.breakdown = 'Primera receta bonificada (hasta 2 medicamentos)';
    }
    const isExempt = pricing.isExempt;
    const calculatedPaymentStatus = isExempt
      ? 'exempt'
      : (orderData.paymentMethod === 'transfer' ? 'pending' : (orderData.paymentStatus || 'pending'));

    // Payment method & ID resolution
    let finalPaymentMethod = orderData.paymentMethod || 'mp';
    let finalPaymentId = orderData.paymentId;

    if (isExempt) {
      finalPaymentMethod = 'bonificado';
      finalPaymentId = orderData.paymentId && !orderData.paymentId.startsWith('MP-') ? orderData.paymentId : 'EXENTO';
    } else if (!finalPaymentId) {
      if (finalPaymentMethod === 'cash_desk') {
        finalPaymentId = `EFECTIVO-${Math.floor(100000 + Math.random() * 900000)}`;
      } else if (finalPaymentMethod === 'transfer') {
        finalPaymentId = `TRANS-${Math.floor(100000 + Math.random() * 900000)}`;
      } else {
        finalPaymentId = `MP-${Math.floor(10000000 + Math.random() * 90000000)}`;
      }
    }

    const isForDependent = Boolean(orderData.isForDependent);
    const dependentRelationship = orderData.dependentRelationship;
    const requestedByTitularName = orderData.requestedByTitularName || (isForDependent && currentUser?.role === 'paciente' ? `${currentUser.name || ''} ${currentUser.lastName || ''}`.trim() : undefined);
    const requestedByTitularDni = orderData.requestedByTitularDni || (isForDependent && currentUser?.role === 'paciente' ? currentUser.identifier : undefined);
    const requestedByTitularEmail = orderData.requestedByTitularEmail || (isForDependent && currentUser?.role === 'paciente' ? currentUser.email : undefined);
    const requestedByTitularPhone = orderData.requestedByTitularPhone || (isForDependent && currentUser?.role === 'paciente' ? currentUser.phone : undefined);

    // Process and save payment receipt if it's a base64 string
    let paymentReceiptUrl = orderData.paymentReceiptUrl;
    if (paymentReceiptUrl && (paymentReceiptUrl.startsWith('data:') || paymentReceiptUrl.length > 500)) {
      try {
        const fileName = orderData.paymentReceiptName || `comprobante_${newId}.pdf`;
        const savedUrl = await storageService.saveRecipePdf(fileName, paymentReceiptUrl);
        paymentReceiptUrl = savedUrl;
      } catch (storageErr) {
        console.error('[OrderService] Error guardando comprobante en almacenamiento, utilizando URL directa:', storageErr);
      }
    }

    // Process and save medication photos if they are base64 strings
    let medicationPhotos = orderData.medicationPhotos || [];
    if (Array.isArray(medicationPhotos) && medicationPhotos.length > 0) {
      const savedPhotos = [];
      for (let i = 0; i < medicationPhotos.length; i++) {
        const photo = medicationPhotos[i];
        if (photo.url && (photo.url.startsWith('data:') || photo.url.length > 500)) {
          try {
            const fileName = photo.name || `medica_${newId}_${i}.jpg`;
            const savedUrl = await storageService.saveRecipePdf(fileName, photo.url);
            savedPhotos.push({ ...photo, url: savedUrl, name: photo.name });
          } catch (storageErr) {
            console.error('[OrderService] Error guardando foto en almacenamiento, utilizando URL directa:', storageErr);
            savedPhotos.push(photo);
          }
        } else {
          savedPhotos.push(photo);
        }
      }
      medicationPhotos = savedPhotos;
    }

    const newOrder: any = {
      ...orderData,
      id: newId,
      clientRequestId: clientRequestId || undefined,
      firstRequestBenefit: benefit,
      checkoutEverStarted: false,
      paymentStage: orderData.paymentMethod === 'transfer' && !isExempt ? 'awaiting_validation' : 'not_started',
      patientName: orderData.patientName || currentUser?.name || 'Paciente',
      patientLastName: orderData.patientLastName || currentUser?.lastName || '',
      patientDni: orderData.patientDni || currentUser?.identifier || '',
      patientEmail: orderData.patientEmail || currentUser?.email || '',
      tenantId: tenantIdToUse,
      isForDependent,
      dependentRelationship,
      requestedByTitularName,
      requestedByTitularDni,
      requestedByTitularEmail,
      requestedByTitularPhone,
      paymentMethod: finalPaymentMethod,
      paymentId: finalPaymentId,
      paymentStatus: calculatedPaymentStatus,
      paymentAmount: pricing.amountFormatted,
      status: benefit && isExempt ? 'En revisión' : orderData.paymentMethod === 'transfer' ? 'En revisión' : (orderData.status || 'Pendiente'),
      createdAt: new Date().toISOString(),
      auditLog: [],
      notificationsSent: [],
      messages: orderData.messages || [],
      paymentReceiptUrl,
      medicationPhotos,
      medicationPhotoUrl: medicationPhotos.length > 0 ? medicationPhotos[0].url : null,
      medicationPhotoName: medicationPhotos.length > 0 ? medicationPhotos[0].name : null
    };

    let creatorName = 'Paciente';
    let auditLogCreationDetails = `Solicitud de renovación ingresada para paciente ${newOrder.patientName} ${newOrder.patientLastName}`;

    if (newOrder.isForDependent) {
      creatorName = `Titular ${newOrder.requestedByTitularName || currentUser?.name || 'Titular'} (${newOrder.dependentRelationship || 'A cargo'})`;
      auditLogCreationDetails = `Solicitud ingresada por el titular ${newOrder.requestedByTitularName || ''} para su familiar a cargo: ${newOrder.patientName} ${newOrder.patientLastName} (${newOrder.dependentRelationship || 'A cargo'})`;
    } else if (currentUser?.role === 'colaborador') {
      newOrder.createdByOperatorId = currentUser.id;
      newOrder.createdByOperatorName = `${currentUser.name || ''} ${currentUser.lastName || ''}`.trim();
      creatorName = `Colaborador ${currentUser.name || ''} ${currentUser.lastName || ''}`.trim();
    } else if (currentUser?.role === 'medico') {
      newOrder.createdByOperatorId = currentUser.id;
      newOrder.createdByOperatorName = `${currentUser.name || ''} ${currentUser.lastName || ''}`.trim();
      creatorName = `Médico ${currentUser.name || ''} ${currentUser.lastName || ''}`.trim();
    }

    addAuditLogEntry(
      newOrder,
      'Creada',
      creatorName,
      auditLogCreationDetails
    );

    addAuditLogEntry(
      newOrder,
      coverageConfirmation ? 'Cobertura confirmada antes del pago' : 'Cobertura recibida sin confirmación de formulario',
      creatorName,
      coverageConfirmation
        ? `El formulario informó que mostró y confirmó ${coverageConfirmation.obraSocial} (afiliado: ${coverageConfirmation.obraSocialNumber || 'sin número'}). Borrador restaurado: ${coverageConfirmation.draftRestored ? 'sí' : 'no'}. Confirmación informada: ${coverageConfirmation.confirmedAt}. Historial reciente informado: ${coverageConfirmation.history.slice(-8).map((entry) => `${entry.at} ${entry.event}: ${entry.obraSocial || 'sin cobertura'} (${entry.obraSocialNumber || 'sin número'})`).join('; ') || 'sin cambios previos registrados'}.`
        : `Cobertura enviada al crear la solicitud: ${newOrder.obraSocial || 'sin cobertura'} (afiliado: ${newOrder.obraSocialNumber || 'sin número'}). No se recibió constancia de confirmación del formulario.`,
    );

    if (newOrder.paymentStatus === 'approved') {
      addAuditLogEntry(
        newOrder,
        'Pago aprobado',
        'Sistema (Mercado Pago)',
        `Se acreditó el pago de $${newOrder.paymentAmount} con código de operación ${newOrder.paymentId}`
      );
    } else if (newOrder.paymentStatus === 'exempt') {
      addAuditLogEntry(
        newOrder,
        'Arancel exento',
        'Sistema (Convenio / Bonificado)',
        `Solicitud registrada como exenta / bonificada (arancel $0). Detalle: ${pricing.breakdown}.`
      );
    } else {
      if (newOrder.paymentStage === 'not_started') {
        addAuditLogEntry(
          newOrder,
          'Paso de pago alcanzado',
          'Paciente',
          'La solicitud completó los datos clínicos y llegó al paso de pago, pero todavía no se inició ningún medio de pago.'
        );
      }
      addAuditLogEntry(
        newOrder,
        'Arancel oficial fijado',
        'Sistema (Cálculo Oficial)',
        `Arancel calculado por el servidor: $${newOrder.paymentAmount} (${pricing.breakdown}).`
      );
    }

    if (benefit) newOrder.auditLog.push(benefitAudit(benefit));

    let createdOrder;
    try {
      createdOrder = await this.orderRepo.create(newOrder);
    } catch (error: any) {
      if (error?.code === 11000 && clientRequestId) {
        const existingOrder = await this.orderRepo.findByClientRequestId(clientRequestId);
        if (existingOrder) {
          assertCheckoutAccess(existingOrder, currentUser);
          if (cleanDni(existingOrder.patientDni || '') !== cleanDni(orderData.patientDni || currentUser?.identifier || '')) throw new Error('Este intento pertenece a otro paciente.');
          if (promotionConfirmation) return new FirstRequestPromotionService().apply(currentUser, existingOrder.id, promotionConfirmation);
          if (Object.keys(flowContext).length) await writeFlowAudit(tenantIdToUse, 'create_reused', existingOrder.id, {
            clientReported: flowContext, reason: 'unique_index_race',
          }, currentUser);
          return existingOrder;
        }
      }
      if (error?.code === 11000 && benefit) throw Object.assign(new Error('Ya utilizaste la bonificación en otra solicitud. Revisá el resumen.'), { status: 409 });
      throw error;
    }

    await observeAnalyticsOrder(createdOrder, {origin:currentUser?.role === 'paciente' ? 'patient' : 'staff',
      ...(createdOrder.paymentStatus === 'approved' ? {approvedAt:new Date(),source:'created_approved'} : {})}, analyticsContext, currentUser);
    await notificationService.sendNewOrderSecretaryWhatsApp(createdOrder.tenantId);

    await auditLogService.log({
      tenantId: newOrder.tenantId,
      currentUser,
      action: 'ORDER_CREATE',
      entity: 'Order',
      entityId: createdOrder.id,
      details: `Creada receta ${createdOrder.id} para paciente ${newOrder.patientName} ${newOrder.patientLastName}`,
      changes: {
        firstRequestBenefit: createdOrder.firstRequestBenefit,
        submittedCoverage: coverageSnapshot(orderData),
        persistedCoverage: coverageSnapshot(createdOrder),
        clientConfirmation: coverageConfirmation,
        clientSessionCoverage: coverageSnapshot(currentUser || {}),
        clientReportedFlow: flowContext,
        clientRequestId,
      },
    });

    await this.refreshPendingOrderLimitAlert(newOrder.tenantId);

    return createdOrder;
  }

  async getOrderById(id: string) {
    return this.orderRepo.findById(id);
  }

  async updateOrder(id: string, updateData: any, currentUser: any) {
    delete updateData.firstRequestBenefit;
    delete updateData.checkoutEverStarted;
    const writesPrescription = Array.isArray(updateData.recipeFiles) || Boolean(updateData.recipePdfUrl);
    const issuesPrescription = updateData.status === 'Emitida' || updateData.status === 'Enviada';
    if ((writesPrescription || issuesPrescription) && currentUser?.role !== 'medico' && currentUser?.role !== 'colaborador') {
      throw new Error('Solo médicos y colaboradores pueden cargar o emitir recetas.');
    }
    const order: any = await this.orderRepo.findById(id);
    if (!order) throw new Error('Pedido no encontrado.');
    const analyticsPreviousPaymentStatus = order.paymentStatus;

    // 1. Patient permissions and updates
    if (currentUser.role === 'paciente') {
      const patientDniClean = cleanDni(currentUser.identifier);
      const orderDniClean = cleanDni(order.patientDni);
      if (patientDniClean !== orderDniClean) throw new Error('Acceso no autorizado a este pedido.');

      if (updateData.status === 'Cancelada' && (order.status === 'Pendiente' || order.status === 'En revisión')) {
        order.status = 'Cancelada';
        
        if (order.paymentStatus === 'approved') {
          const refund = await this.paymentService.refundApprovedCheckoutPayment(order);
          if (refund.refunded) {
            order.paymentStatus = 'refunded';
            order.paymentRefundId = refund.refundId;
            addAuditLogEntry(order, 'Reembolso acreditado', 'Sistema (Mercado Pago)', `Cancelación de orden paga. Mercado Pago confirmó el reintegro de $${order.paymentAmount || '0'}${refund.refundId ? ` (ID ${refund.refundId})` : ''}.`);
          } else {
            addAuditLogEntry(order, 'Reembolso pendiente de gestión', 'Sistema', `Cancelación de orden paga. No se realizó un reintegro automático: ${refund.reason}`);
          }
        }

        addAuditLogEntry(order, 'Cancelada por paciente', 'Paciente', 'El paciente canceló la solicitud antes de su aprobación.');

        await auditLogService.log({
          tenantId: order.tenantId || 'TEN-0001',
          currentUser,
          action: 'ORDER_CANCEL',
          entity: 'Order',
          entityId: id,
          details: `Cancelada solicitud ${id} por el paciente`
        });

        const updatedOrder = await this.orderRepo.update(id, order);
        await observeAnalyticsOrder(updatedOrder || order);
        await this.refreshPendingOrderLimitAlert(order.tenantId || 'TEN-0001');
        return updatedOrder;
      } else if (updateData.messages) {
        order.messages = updateData.messages;
        order.lastPatientWhatsAppInteractionAt = new Date().toISOString();

        const lastMsg = updateData.messages[updateData.messages.length - 1];
        addAuditLogEntry(
          order,
          'Mensaje recibido del paciente',
          `${order.patientName} ${order.patientLastName} (Paciente)`,
          lastMsg?.text || (lastMsg?.fileType === 'audio' ? 'Nota de voz adjunta' : 'Foto adjunta')
        );

        await auditLogService.log({
          tenantId: order.tenantId || 'TEN-0001',
          currentUser,
          action: 'ORDER_CHAT_MESSAGE',
          entity: 'Order',
          entityId: id,
          details: `Mensaje del paciente en receta ${id}: "${(lastMsg?.text || '').substring(0, 50)}"`
        });

        return this.orderRepo.update(id, order);
      } else {
        throw new Error('Los pacientes solo pueden cancelar pedidos pendientes o enviar mensajes al equipo médico.');
      }
    }

    // 2. Admin restrictions
    if (currentUser?.role === 'admin') {
      if (updateData.messages) {
        order.messages = updateData.messages;
        const lastMsg = updateData.messages[updateData.messages.length - 1];
        addAuditLogEntry(
          order,
          'Mensaje del administrador',
          `${currentUser.name} ${currentUser.lastName} (Admin)`,
          lastMsg?.text || (lastMsg?.fileType === 'audio' ? 'Nota de voz' : 'Archivo adjunto')
        );
        return this.orderRepo.update(id, order);
      }
      if (updateData.status && updateData.status !== order.status) {
        throw new Error('Los administradores no tienen permiso para modificar el estado de solicitudes, solo pueden visualizarlas.');
      }
    }

    // US-004 / T-002: only collaborators may correct persisted payment information.
    const includesPaymentInformation = hasPaymentInformationUpdate(updateData);
    if (includesPaymentInformation && currentUser?.role !== 'colaborador') {
      throw new Error('Solo los colaboradores pueden editar la información de pago.');
    }

    const includesPatientInformation = hasPatientInformationUpdate(updateData);
    if (includesPatientInformation && !isAuthorizedToEditPatient(currentUser?.role)) {
      throw new Error('Solo los colaboradores, médicos y administradores pueden editar los datos del paciente.');
    }

    // Validate external links before changing status or recording emission side effects.
    if (Array.isArray(updateData.recipeFiles) && updateData.recipeFiles.some(file => file?.kind === 'link')) {
      validateRecipeFiles(updateData.recipeFiles);
    }

    // 3. Medic & Collaborator modifications
    const operatorName = `${currentUser.name} ${currentUser.lastName} (${currentUser.role})`;
    const wasAlreadyIssued = order.status === 'Emitida' || order.status === 'Enviada';
    const isFileUpdated = writesPrescription && (Array.isArray(updateData.recipeFiles) || updateData.recipePdfUrl !== order.recipePdfUrl);

    if (updateData.status && updateData.status !== order.status) {
      const isBeingRejected = updateData.status === 'Rechazada';
      if (isBeingRejected && order.paymentStatus === 'approved') {
        const refund = await this.paymentService.refundApprovedCheckoutPayment(order);
        if (refund.refunded) {
          order.paymentStatus = 'refunded';
          order.paymentRefundId = refund.refundId;
          addAuditLogEntry(order, 'Reembolso acreditado', 'Sistema (Mercado Pago)', `Solicitud rechazada. Mercado Pago confirmó el reintegro de $${order.paymentAmount || '0'}${refund.refundId ? ` (ID ${refund.refundId})` : ''}.`);
        } else {
          addAuditLogEntry(order, 'Reembolso pendiente de gestión', operatorName, `Solicitud rechazada. No se realizó un reintegro automático: ${refund.reason}`);
        }
      }

      addAuditLogEntry(order, `Cambio de estado: ${updateData.status}`, operatorName, updateData.doctorNotes, currentUser.id);
      order.status = updateData.status;

      if (currentUser?.role === 'medico' && (updateData.status === 'Emitida' || updateData.status === 'Enviada' || updateData.status === 'Aprobada')) {
        order.issuedByDoctorId = currentUser.id;
        order.issuedByDoctorName = `${currentUser.name || ''} ${currentUser.lastName || ''}`.trim();
      }

      await auditLogService.log({
        tenantId: order.tenantId || 'TEN-0001',
        currentUser,
        action: 'ORDER_STATUS_UPDATE',
        entity: 'Order',
        entityId: id,
        details: `Cambio de estado a "${updateData.status}" por ${operatorName}`
      });
    }

    if (includesPaymentInformation) {
      const normalizedPayment = normalizePaymentInformationUpdate(updateData, order);
      const changedFields = Object.entries(normalizedPayment).filter(
        ([field, value]) => String(order[field] ?? '') !== String(value ?? '')
      );

      if (changedFields.length > 0) {
        Object.assign(order, normalizedPayment as PaymentInformationUpdate);
        if (order.status === 'Pendiente' && (order.paymentStatus === 'approved' || order.paymentStatus === 'exempt')) {
          order.status = 'En revisión';
          addAuditLogEntry(
            order,
            'Cambio de estado: En revisión',
            operatorName,
            'Solicitud habilitada para revisión médica tras la aprobación o exención del pago.'
          );
        }
        const changeSummary = changedFields
          .map(([field, value]) => `${field}: ${String(value || 'vacío')}`)
          .join(', ');

        addAuditLogEntry(
          order,
          'Información de pago actualizada',
          operatorName,
          `Corrección administrativa: ${changeSummary}. No se ejecutaron operaciones en el proveedor de pagos.`
        );

        await auditLogService.log({
          tenantId: order.tenantId || 'TEN-0001',
          currentUser,
          action: 'ORDER_PAYMENT_UPDATE',
          entity: 'Order',
          entityId: id,
          details: `Información de pago corregida por ${operatorName}: ${changeSummary}`,
        });
      }
    }

    if (includesPatientInformation) {
      const normalizedPatient = validateAndNormalizePatientInformation(updateData, order);
      const patientChangeSummary = getPatientChangeSummary(order, normalizedPatient);

      const patientOrderFields: Record<string, unknown> = {
        patientName: normalizedPatient.name,
        patientLastName: normalizedPatient.lastName,
        patientDni: normalizedPatient.dni,
        patientBirthDate: normalizedPatient.birthDate || order.patientBirthDate,
        patientPhone: normalizedPatient.phone || order.patientPhone,
        patientEmail: normalizedPatient.email || order.patientEmail,
        patientCity: normalizedPatient.city || order.patientCity,
        patientProvince: normalizedPatient.province || order.patientProvince,
        obraSocial: normalizedPatient.obraSocial,
        obraSocialNumber: normalizedPatient.obraSocialNumber || order.obraSocialNumber,
      };
      const coverageFieldsChanged = coverageChange(order, patientOrderFields);
      if (normalizedPatient.deliveryMethod) {
        patientOrderFields.deliveryMethod = normalizedPatient.deliveryMethod;
      }

      const changedPatientFields = Object.entries(patientOrderFields).filter(
        ([field, value]) => String(order[field] ?? '') !== String(value ?? '')
      );

      if (changedPatientFields.length > 0) {
        Object.assign(order, patientOrderFields);

        addAuditLogEntry(
          order,
          'Datos del paciente actualizados',
          operatorName,
          `Corrección administrativa: ${patientChangeSummary}`
        );

        await auditLogService.log({
          tenantId: order.tenantId || 'TEN-0001',
          currentUser,
          action: 'ORDER_PATIENT_UPDATE',
          entity: 'Order',
          entityId: id,
          details: `Datos del paciente corregidos en solicitud ${id} por ${operatorName}: ${patientChangeSummary}`,
          changes: coverageFieldsChanged ? { coverage: coverageFieldsChanged } : undefined,
        });

        try {
          await this.patientService.createOrUpdatePatient({
            dni: normalizedPatient.dni,
            name: normalizedPatient.name,
            lastName: normalizedPatient.lastName,
            birthDate: normalizedPatient.birthDate,
            phone: normalizedPatient.phone,
            email: normalizedPatient.email,
            city: normalizedPatient.city,
            province: normalizedPatient.province,
            obraSocial: normalizedPatient.obraSocial,
            obraSocialNumber: normalizedPatient.obraSocialNumber,
            tenantId: order.tenantId || 'TEN-0001',
          }, currentUser);
        } catch (syncErr) {
          console.error('[OrderService] Error sincronizando ficha de paciente:', syncErr);
        }
      }
    }

    if (updateData.doctorNotes) order.doctorNotes = updateData.doctorNotes;
    if (writesPrescription) {
      const oldRecipeFiles = getOrderRecipeFiles(order);
      const isReplacingRecipe = oldRecipeFiles.length > 0 || Boolean(order.recipePdfUrl);
      const isElectronicRecipe = !Array.isArray(updateData.recipeFiles)
        && (updateData.recipePdfUrl === 'PAMI' || updateData.recipePdfUrl === 'IOMA');

      if (isElectronicRecipe) {
        order.recipeFiles = [];
        order.recipePdfUrl = updateData.recipePdfUrl;
        order.recipePdfName = updateData.recipePdfName || order.recipePdfName;
      } else {
        const incomingRecipeFiles = Array.isArray(updateData.recipeFiles)
          ? validateRecipeFiles(updateData.recipeFiles)
          : validateRecipeFiles([{
              url: updateData.recipePdfUrl,
              name: updateData.recipePdfName || `receta_${order.id}.pdf`,
            }]);

        const savedRecipeFiles = await Promise.all(incomingRecipeFiles.map(async (file) => {
          if (file.kind === 'link' || (!file.url.startsWith('data:') && file.url.length <= 500)) return file;

          try {
            const savedUrl = await storageService.saveRecipePdf(file.name, file.url);
            return { ...file, url: savedUrl };
          } catch (storageErr) {
            console.error('[OrderService] Error guardando receta en almacenamiento, utilizando URL directa:', storageErr);
            return file;
          }
        }));

        order.recipeFiles = savedRecipeFiles;
        order.recipePdfUrl = savedRecipeFiles[0].url;
        order.recipePdfName = savedRecipeFiles[0].name;

        const savedUrls = new Set(savedRecipeFiles.map((file) => file.url));
        await Promise.all(oldRecipeFiles
          .filter((file) => file.url.startsWith('/uploads/recipes/') && !savedUrls.has(file.url))
          .map((file) => storageService.deleteRecipeFile(file.url).catch(() => {})));
      }

      const recipeNames = isElectronicRecipe
        ? [order.recipePdfName]
        : getOrderRecipeFiles(order).map((file) => file.name);
      const logAction = isReplacingRecipe ? 'Receta modificada' : 'Receta adjuntada';
      const logDetails = isReplacingRecipe
        ? `Se modificaron ${recipeNames.length} archivos adjuntos: ${recipeNames.join(', ')}. El enlace público principal se mantiene idéntico.`
        : `Se adjuntaron ${recipeNames.length} documentos: ${recipeNames.join(', ')}`;

      addAuditLogEntry(order, logAction, operatorName, logDetails, currentUser.id);

      await auditLogService.log({
        tenantId: order.tenantId || 'TEN-0001',
        currentUser,
        action: isReplacingRecipe ? 'ORDER_PDF_UPDATE' : 'ORDER_PDF_ATTACH',
        entity: 'Order',
        entityId: id,
        details: `${logAction}: ${recipeNames.join(', ')}`
      });
    }

    if (updateData.messages) order.messages = updateData.messages;

    // 4. Auto-dispatch notifications & chat message when recipe is first issued
    const host = process.env.PUBLIC_URL || 'https://mireceta.online';
    const recipeLink = `${host}/api/orders/public/${order.id}/pdf`;
    const deliveryMethod = order.deliveryMethod || 'whatsapp';

    const isFirstTimeEmission = !wasAlreadyIssued && (updateData.status === 'Emitida' || updateData.status === 'Enviada');
    const shouldNotifyUpdatedFile = wasAlreadyIssued && isFileUpdated && Boolean(updateData.notifyPatient);

    if (isFirstTimeEmission || shouldNotifyUpdatedFile) {
      let emissionDispatch: SendNotificationResult | undefined;
      if ((deliveryMethod === 'whatsapp' || deliveryMethod === 'both' || !order.patientEmail) && order.patientPhone) {
        emissionDispatch = await notificationService.sendRecipeIssuedWhatsApp({
          tenantId: order.tenantId || 'TEN-0001',
          patientPhone: order.patientPhone,
          patientName: order.patientName,
          orderId: order.id,
          recipeLink,
          interactionRecord: order,
          recipePdfUrl: order.recipePdfUrl,
          obraSocial: order.obraSocial,
          obraSocialNumber: order.obraSocialNumber
        }).catch(() => ({ success: false, error: 'WhatsApp dispatch failed.' }));
      }

      if ((deliveryMethod === 'email' || deliveryMethod === 'both' || !order.patientPhone) && order.patientEmail) {
        notificationService.sendRecipeIssuedEmail({
          tenantId: order.tenantId || 'TEN-0001',
          patientEmail: order.patientEmail,
          patientName: order.patientName,
          orderId: order.id,
          recipeLink,
          recipePdfUrl: order.recipePdfUrl,
          obraSocial: order.obraSocial,
          obraSocialNumber: order.obraSocialNumber
        }).catch((err) => console.error('Error enviando Email de receta:', err));
      }

      // Persist recipe link message in patient conversation
      const doctorDisplayName = currentUser?.name
        ? `${currentUser.name} ${currentUser.lastName || ''}`.trim()
        : 'Equipo Médico';

      const isExternalLink = getOrderRecipeFiles(order)[0]?.kind === 'link';
      const isElectronic = order.recipePdfUrl === 'PAMI' || order.recipePdfUrl === 'IOMA';
      let chatText = '';
      if (isExternalLink) {
        chatText = `¡Hola ${order.patientName}! Tu receta digital #${order.id} está disponible. Podés abrirla aquí:\n${recipeLink}`;
      } else if (shouldNotifyUpdatedFile) {
        chatText = `¡Hola ${order.patientName}! Tu profesional médico ha actualizado el archivo de tu receta digital #${order.id}.\n\nPuedes acceder y descargar la versión actualizada en el mismo enlace:\n${recipeLink}`;
      } else {
        chatText = isElectronic
          ? `¡Hola ${order.patientName}! Tu solicitud #${order.id} ha sido aprobada por el profesional médico.\n\nSu receta ya ha sido emitida y transmitida a la red de farmacias.\nPodrá retirarla con su DNI o Carnet de obra social que lo acredite.`
          : `¡Hola ${order.patientName}! Tu receta digital #${order.id} ha sido emitida y aprobada por el profesional médico.\n\nPuedes acceder y descargar tu receta en formato PDF directamente aquí:\n${recipeLink}`;
      }

      const emissionChatMessage: any = {
        id: generateMessageId(),
        sender: currentUser?.role === 'medico' ? 'medico' : (currentUser?.role === 'admin' ? 'admin' : (currentUser?.role === 'colaborador' ? 'colaborador' : 'sistema')),
        senderName: doctorDisplayName,
        senderRole: currentUser?.role || 'medico',
        timestamp: new Date().toISOString(),
        status: 'sent',
        text: whatsAppChatText(emissionDispatch, chatText),
        ...(!isElectronic && !isExternalLink ? {
          fileUrl: order.recipePdfUrl || recipeLink,
          fileName: order.recipePdfName || `receta_${order.id}.pdf`,
          fileType: 'pdf'
        } : {})
      };

      await this.appendConversationMessage(order, emissionChatMessage);
    }

    // 4b. Auto-dispatch WhatsApp notification when recipe is rejected (coordinating full refund)
    if (updateData.status === 'Rechazada' && order.patientPhone) {
      const rejectionDispatch = await notificationService.sendRecipeRejectedWhatsApp({
        tenantId: order.tenantId || 'TEN-0001',
        patientPhone: order.patientPhone,
        patientName: order.patientName,
        orderId: order.id,
        reason: updateData.doctorNotes || order.doctorNotes || 'No cumple con los criterios clínicos requeridos para la prescripción.',
        refundAmount: order.paymentAmount,
        interactionRecord: order
      }).catch(() => ({ success: false, error: 'WhatsApp dispatch failed.' }));
      await this.appendConversationMessage(order, {
        id: generateMessageId(), sender: 'sistema', senderName: 'Sistema', senderRole: 'sistema',
        timestamp: new Date().toISOString(), status: 'sent',
        text: whatsAppChatText(rejectionDispatch, `La solicitud #${order.id} fue rechazada.`),
      });
    }

    // 5. If messages are updated by doctor, dispatch WhatsApp notification
    if (updateData.messages) {
      const lastMsg = updateData.messages[updateData.messages.length - 1];

      if (lastMsg && (lastMsg.sender === 'medico' || lastMsg.sender === 'colaborador' || lastMsg.sender === 'admin') && order.patientPhone) {
        const inquiryDispatch = await notificationService.sendDoctorInquiryWhatsApp({
          tenantId: order.tenantId || 'TEN-0001',
          patientPhone: order.patientPhone,
          patientName: `${order.patientName} ${order.patientLastName}`.trim(),
          doctorName: lastMsg.senderName || `${currentUser.name} ${currentUser.lastName}`.trim(),
          orderId: order.id,
          messageText: lastMsg.text || 'Nuevo archivo adjunto en la consulta',
          interactionRecord: order
        }).catch(() => ({ success: false, error: 'WhatsApp dispatch failed.' }));
        await this.appendConversationMessage(order, {
          ...lastMsg, id: lastMsg.id || generateMessageId(),
          text: whatsAppChatText(inquiryDispatch, lastMsg.text || ''),
        });
      }
    }

    if (Array.isArray(order.messages)) {
      order.messages = this.sanitizeOrderMessages(order.messages);
    }

    const updatedOrder = await this.orderRepo.update(id, order);
    await observeAnalyticsOrder(updatedOrder || order, order.paymentStatus === 'approved' && analyticsPreviousPaymentStatus !== 'approved'
      ? {approvedAt:new Date(),source:'administrative'} : {});
    await this.refreshPendingOrderLimitAlert(order.tenantId || 'TEN-0001');
    return updatedOrder;
  }

  /**
   * Delegates chat messages directly to unified chatService.
   */
  async addChatMessage(id: string, messageData: any, currentUser: any) {
    return chatService.sendMessage(id, messageData, currentUser);
  }

  async deleteOrder(id: string, currentUser: any) {
    const order: any = await this.orderRepo.findById(id);
    if (!order) {
      throw new Error('Solicitud no encontrada.');
    }

    const statuses = cancellableOrderStatuses(currentUser?.role);
    if (statuses.length === 0) throw new Error('No tiene permisos para cancelar solicitudes.');

    if (currentUser?.role !== 'superadmin' && (order.tenantId || 'TEN-0001') !== (currentUser?.tenantId || 'TEN-0001')) {
      throw new Error('No tiene permisos para cancelar solicitudes de otro centro médico.');
    }

    // Patient check: can only delete/cancel their own order
    if (currentUser?.role === 'paciente') {
      const patientDniClean = cleanDni(currentUser.identifier);
      const dependentDnis = (currentUser.dependents || [])
        .map((d: any) => cleanDni(d.dni || d.identifier))
        .filter(Boolean);
      const orderDniClean = cleanDni(order.patientDni);
      const titularDniClean = cleanDni(order.requestedByTitularDni);

      const isOwner = Boolean(
        (patientDniClean && (orderDniClean === patientDniClean || titularDniClean === patientDniClean)) ||
        dependentDnis.includes(orderDniClean) ||
        (order.patientEmail && currentUser.email && order.patientEmail === currentUser.email)
      );
      if (!isOwner) {
        throw new Error('No tiene permiso para cancelar esta solicitud.');
      }
    }

    if (order.status === 'Cancelada') return { success: true, id, order };
    if (!statuses.includes(order.status)) {
      throw new Error('Esta solicitud ya no admite cancelación. Se conserva en el historial.');
    }

    const previousStatus = order.status;
    const updatedOrder = await this.orderRepo.cancelIfActive(id, statuses, {
      action: 'Cancelada',
      user: `${currentUser.name || ''} ${currentUser.lastName || ''}`.trim() || currentUser.role,
      timestamp: new Date().toISOString(),
      notes: 'Solicitud cancelada conservando sus datos e historial. Los pagos se gestionan por separado.',
    });
    if (!updatedOrder) throw new Error('La solicitud cambió de estado. Actualizá la bandeja antes de continuar.');
    await observeAnalyticsOrder(updatedOrder);

    await auditLogService.log({
      tenantId: order.tenantId || currentUser?.tenantId || 'TEN-0001',
      currentUser,
      action: 'ORDER_CANCEL',
      entity: 'Order',
      entityId: id,
      details: `Canceló la solicitud ${id} conservando sus datos e historial.`,
      changes: { status: { from: previousStatus, to: 'Cancelada' } },
    });
    await this.refreshPendingOrderLimitAlert(order.tenantId || currentUser?.tenantId || 'TEN-0001');
    return { success: true, id, order: updatedOrder };
  }

  async sendRecipeLink(
    id: string,
    channel: 'whatsapp' | 'email' | 'both',
    currentUser: any
  ): Promise<{
    success: boolean;
    channel: 'whatsapp' | 'email' | 'both';
    whatsapp?: { success: boolean; error?: string };
    email?: { success: boolean; error?: string };
    message: string;
  }> {
    const order: any = await this.orderRepo.findById(id);
    if (!order) throw new Error('Pedido no encontrado.');

    if (order.status !== 'Emitida' && order.status !== 'Enviada') {
      throw new Error('Solo se puede enviar el link de recetas que hayan sido emitidas.');
    }

    const host = process.env.PUBLIC_URL || 'https://mireceta.online';
    const recipeLink = `${host}/api/orders/public/${order.id}/pdf`;
    const tenantId = order.tenantId || 'TEN-0001';
    const operatorName = currentUser?.name ? `${currentUser.name} ${currentUser.lastName || ''} (${currentUser.role || 'Usuario'})`.trim() : 'Sistema';

    let waResult: SendNotificationResult | undefined;
    let emailResult: { success: boolean; error?: string } | undefined;

    const shouldSendWa = channel === 'whatsapp' || channel === 'both';
    const shouldSendEmail = channel === 'email' || channel === 'both';

    if (shouldSendWa) {
      if (!order.patientPhone) {
        waResult = { success: false, error: 'El paciente no tiene número de teléfono registrado.' };
      } else {
        const res = await notificationService.sendRecipeIssuedWhatsApp({
          tenantId,
          patientPhone: order.patientPhone,
          patientName: order.patientName,
          orderId: order.id,
          recipeLink,
          interactionRecord: order,
          recipePdfUrl: order.recipePdfUrl,
          obraSocial: order.obraSocial,
          obraSocialNumber: order.obraSocialNumber
        });
        waResult = res;
      }
    }

    if (shouldSendEmail) {
      if (!order.patientEmail) {
        emailResult = { success: false, error: 'El paciente no tiene correo electrónico registrado.' };
      } else {
        const res = await notificationService.sendRecipeIssuedEmail({
          tenantId,
          patientEmail: order.patientEmail,
          patientName: order.patientName,
          orderId: order.id,
          recipeLink,
          recipePdfUrl: order.recipePdfUrl,
          obraSocial: order.obraSocial,
          obraSocialNumber: order.obraSocialNumber
        });
        emailResult = { success: res.success, error: res.error };
      }
    }

    const isOverallSuccess =
      (shouldSendWa && shouldSendEmail)
        ? Boolean(waResult?.success || emailResult?.success)
        : shouldSendWa
        ? Boolean(waResult?.success)
        : Boolean(emailResult?.success);

    const channelsSent: string[] = [];
    if (waResult?.success) channelsSent.push('WhatsApp');
    if (emailResult?.success) channelsSent.push('Email');
    const channelsFailed: string[] = [];
    if (waResult && !waResult.success) channelsFailed.push(`WhatsApp (${waResult.error})`);
    if (emailResult && !emailResult.success) channelsFailed.push(`Email (${emailResult.error})`);

    const logDetails = `Reenvío de link de receta solicitado por ${operatorName}. Exitosos: [${channelsSent.join(', ') || 'ninguno'}]. Fallidos: [${channelsFailed.join(', ') || 'ninguno'}].`;

    // Persist resend event as chat message in patient conversation
    const channelText = channelsSent.map(sentChannel => sentChannel === 'Email' ? 'Correo electrónico' : sentChannel).join(' y ') || 'los canales solicitados';
    const isExternalLinkResend = getOrderRecipeFiles(order)[0]?.kind === 'link';
    const isElectronicResend = order.recipePdfUrl === 'PAMI' || order.recipePdfUrl === 'IOMA';
    const resendText = isElectronicResend
      ? `Se han enviado los detalles de tu receta electrónica #${order.id} mediante ${channelText}.\n\nLos medicamentos están listos para ser retirados en la farmacia bajo la cobertura de ${order.recipePdfUrl} con tu número de obra social: ${order.obraSocialNumber || 'No ingresado'}.`
      : `Se ha enviado el enlace de tu receta digital #${order.id} mediante ${channelText}.\n\n${isExternalLinkResend ? 'Abrir receta:' : 'Enlace de descarga directa del PDF:'}\n${recipeLink}`;

    const resendChatMessage: any = {
      id: generateMessageId(),
      sender: currentUser?.role === 'medico' ? 'medico' : (currentUser?.role === 'admin' ? 'admin' : (currentUser?.role === 'colaborador' ? 'colaborador' : 'sistema')),
      senderName: operatorName,
      senderRole: currentUser?.role || 'medico',
      timestamp: new Date().toISOString(),
      status: 'sent',
      text: whatsAppChatText(waResult, !isOverallSuccess
        ? 'No se pudo enviar la receta por los canales solicitados.'
        : resendText),
      ...(!isElectronicResend && !isExternalLinkResend ? {
        fileUrl: order.recipePdfUrl || recipeLink,
        fileName: order.recipePdfName || `receta_${order.id}.pdf`,
        fileType: 'pdf'
      } : {})
    };

    const currentOrderMsgs = Array.isArray(order.messages) ? order.messages : [];
    order.messages = this.sanitizeOrderMessages([...currentOrderMsgs, resendChatMessage]);

    if (order.patientDni) {
      const cleanPatientDni = cleanDni(order.patientDni);
      const patientDoc = await this.patientRepo.findByDni(cleanPatientDni, tenantId);
      if (patientDoc) {
        const currentPatientMsgs = Array.isArray(patientDoc.messages) ? patientDoc.messages : [];
        patientDoc.messages = this.sanitizeOrderMessages([...currentPatientMsgs, resendChatMessage]);
        await patientDoc.save();
      }
    }

    addAuditLogEntry(order, 'Reenvío de link de receta', operatorName, logDetails);
    await this.orderRepo.update(id, order);

    await auditLogService.log({
      tenantId,
      currentUser,
      action: 'ORDER_RESEND_LINK',
      entity: 'Order',
      entityId: id,
      details: logDetails
    });

    let message = 'Link de receta procesado correctamente.';
    if (channel === 'both') {
      if (waResult?.success && emailResult?.success) {
        message = 'Link enviado con éxito por WhatsApp y Correo electrónico.';
      } else if (waResult?.success) {
        message = `Link enviado por WhatsApp. Falló el envío por correo: ${emailResult?.error}`;
      } else if (emailResult?.success) {
        message = `Link enviado por Correo. Falló el envío por WhatsApp: ${waResult?.error}`;
      } else {
        message = `No se pudo enviar el link. WhatsApp: ${waResult?.error || 'error'}. Email: ${emailResult?.error || 'error'}.`;
      }
    } else if (channel === 'whatsapp') {
      message = waResult?.success ? 'Link enviado con éxito por WhatsApp.' : `Error al enviar WhatsApp: ${waResult?.error}`;
    } else if (channel === 'email') {
      message = emailResult?.success ? 'Link enviado con éxito por Correo electrónico.' : `Error al enviar Correo: ${emailResult?.error}`;
    }

    return {
      success: isOverallSuccess,
      channel,
      whatsapp: waResult,
      email: emailResult,
      message
    };
  }
}
