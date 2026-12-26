import {
  requestAccountOperation,
  type GoogleTranslateTestRequestWritable,
  type GoogleTranslateTextRequest,
  type GoogleTranslateUpdateRequestWritable,
} from '../http-client.ts';

export function getGoogleTranslateConfig(signal?: AbortSignal) {
  return requestAccountOperation('googleTranslateConfigGet', {
    signal,
  });
}

export function saveGoogleTranslateConfig(body: GoogleTranslateUpdateRequestWritable) {
  return requestAccountOperation('googleTranslateConfigUpdate', { body });
}

export function testGoogleTranslateConfig(body: GoogleTranslateTestRequestWritable) {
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
