import {
  requestAccountOperation,
  type MailTranslationMessageGetData,
  type MailTranslationMessageRequest,
  type MailTranslationPreferences,
} from './http-client.ts';

export type { MailTranslationPreferences };
export type MailTranslationMessageIdentity = MailTranslationMessageGetData['query'];

export {
  readTranslationPreferences as readMailTranslationPreferences,
  saveTranslationPreferences as saveMailTranslationPreferences,
} from './translation.ts';

export function readMailTranslation(query: MailTranslationMessageIdentity, signal?: AbortSignal) {
  return requestAccountOperation('mailTranslationMessageGet', { query, signal });
}

export function runMailTranslation(body: MailTranslationMessageRequest, signal?: AbortSignal) {
  return requestAccountOperation('mailTranslationMessageRun', { body, signal });
}
