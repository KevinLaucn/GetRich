import {
  requestAccountOperation,
  type MailTranslationMessageGetData,
  type MailTranslationMessageRequest,
  type MailTranslationPreferences,
} from './http-client.ts';

export type { MailTranslationPreferences };
export type MailTranslationMessageIdentity = MailTranslationMessageGetData['query'];

export function readMailTranslationPreferences(signal?: AbortSignal) {
  return requestAccountOperation('mailTranslationPreferencesGet', { signal });
}

export function saveMailTranslationPreferences(
  body: MailTranslationPreferences,
  signal?: AbortSignal,
) {
  return requestAccountOperation('mailTranslationPreferencesUpdate', { body, signal });
}

export function readMailTranslation(query: MailTranslationMessageIdentity, signal?: AbortSignal) {
  return requestAccountOperation('mailTranslationMessageGet', { query, signal });
}

export function runMailTranslation(body: MailTranslationMessageRequest, signal?: AbortSignal) {
  return requestAccountOperation('mailTranslationMessageRun', { body, signal });
}
