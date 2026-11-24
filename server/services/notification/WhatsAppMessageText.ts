/** US-017, 2026-11-17: Snapshot the final dispatch rather than a local template copy. */
import type { SendNotificationResult } from './adapters/NotificationAdapter.js';

export interface SentTemplate {
  name: string;
  language: { code: string };
  components?: Array<{
    type: string;
    index?: string;
    parameters?: Array<{ type: string; text?: string; parameter_name?: string }>;
  }>;
}

interface MetaComponent {
  type: string;
  text?: string;
  buttons?: Array<{ text?: string }>;
}

export interface MetaTemplate {
  name: string;
  language: string;
  components: MetaComponent[];
}

/** Return null rather than displaying a partial or unresolved template as the sent message. */
export function renderMetaTemplate(template: MetaTemplate, sent: SentTemplate): string | null {
  if (template.name !== sent.name || template.language !== sent.language.code || !Array.isArray(template.components)) return null;
  let unresolved = false;
  let hasBody = false;
  const parts: string[] = [];
  for (const component of template.components) {
    const type = component.type?.toLowerCase();
    if (type === 'buttons') {
      for (const button of component.buttons || []) {
        if (button.text) parts.push(button.text);
      }
      continue;
    }
    if (!['header', 'body', 'footer'].includes(type)) return null;
    if (type === 'body' && component.text) hasBody = true;
    if (!component.text) continue;
    const parameters = sent.components?.find(c => c.type.toLowerCase() === type)?.parameters || [];
    const text = component.text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, key: string) => {
      const parameter = /^\d+$/.test(key)
        ? parameters[Number(key) - 1]
        : parameters.find(p => p.parameter_name === key);
      if (parameter?.type !== 'text' || parameter.text === undefined) {
        unresolved = true;
        return match;
      }
      return parameter.text;
    });
    parts.push(text);
  }
  return hasBody && !unresolved ? parts.join('\n\n') : null;
}

export function unavailableTemplateText(sent: SentTemplate): string {
  return `[Plantilla de WhatsApp: ${sent.name} (${sent.language.code}). No se pudo obtener su contenido desde Meta.]`;
}

export function whatsAppChatText(result: SendNotificationResult | undefined, localText: string): string {
  if (!result) return localText;
  if (!result.success) return `No se pudo enviar el mensaje por WhatsApp.\n\n${localText}`;
  return result.messageText ?? localText;
}
