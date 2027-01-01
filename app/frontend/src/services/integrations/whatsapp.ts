import {
  requestAccountOperation, type WhatsAppCloudUpdate, type WhatsAppTemplatePageRequest,
  type WhatsAppTemplateCreate, type WhatsAppTemplateSend, type WhatsAppReconcileRequest,
} from '@/services/http-client';

export function fetchWhatsAppConfig(signal: AbortSignal) {
  return requestAccountOperation('getMetaWhatsappConfig', { signal });
}

export function verifyWhatsAppConfig(expectedRevision: string, signal: AbortSignal) {
  return requestAccountOperation('verifyMetaWhatsappConfig', { body: { expectedRevision }, signal });
}

export function saveWhatsAppConfig(body: WhatsAppCloudUpdate, signal?: AbortSignal) {
  return requestAccountOperation('putMetaWhatsappConfig', { body, signal });
}

export function listTemplates(body: WhatsAppTemplatePageRequest, signal: AbortSignal) {
  return requestAccountOperation('listWhatsappTemplates', { body, signal });
}

export function createTemplate(body: WhatsAppTemplateCreate, signal: AbortSignal) {
  return requestAccountOperation('createWhatsappTemplate', { body, signal });
}

export function sendTemplate(body: WhatsAppTemplateSend, signal: AbortSignal) {
  return requestAccountOperation('sendWhatsappTemplate', { body, signal });
}

export function reconcileTemplate(body: WhatsAppReconcileRequest, signal: AbortSignal) {
  return requestAccountOperation('reconcileWhatsappTemplate', { body, signal });
}
