import {
  requestAccountOperation,
  type GoogleTranslateTestRequest,
  type GoogleTranslateTextRequest,
  type GoogleTranslateUpdateRequest,
} from '../http-client.ts';

export function getGoogleTranslateConfig(signal?: AbortSignal) {
  return requestAccountOperation('googleTranslateConfigGet', {
    signal,
  });
}

export function saveGoogleTranslateConfig(body: GoogleTranslateUpdateRequest) {
  return requestAccountOperation('googleTranslateConfigUpdate', { body });
}

export function testGoogleTranslateConfig(body: GoogleTranslateTestRequest) {
  return requestAccountOperation('googleTranslateConfigTest', {
    body,
  });
}

export function translateTexts(body: GoogleTranslateTextRequest, signal?: AbortSignal) {
  return requestAccountOperation('googleTranslateTexts', {
    body,
    signal,
  });
}
