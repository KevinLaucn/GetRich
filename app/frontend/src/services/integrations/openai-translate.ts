import { requestAccountOperation, type OpenAiTranslateUpdate } from '../http-client.ts';

export const openAiTranslate = {
  read: (signal?: AbortSignal) => requestAccountOperation('openAiTranslateConfigGet', { signal }),
  save: (body: OpenAiTranslateUpdate, signal?: AbortSignal) =>
    requestAccountOperation('openAiTranslateConfigUpdate', { body, signal }),
  test: (signal?: AbortSignal) => requestAccountOperation('openAiTranslateConfigTest', { signal }),
  reveal: (revision: string, signal?: AbortSignal) =>
    requestAccountOperation('integrationCredentialReveal', {
      body: { credential: 'openai_translate_api_key', revision },
      signal,
    }),
};
