import type { SendNotificationResult } from './adapters/NotificationAdapter.js';

export function whatsAppChatText(result: SendNotificationResult | undefined, localText: string): string {
  if (!result) return localText;
  if (!result.success) return `No se pudo enviar el mensaje por WhatsApp.\n\n${localText}`;
  return result.messageText ?? localText;
}
