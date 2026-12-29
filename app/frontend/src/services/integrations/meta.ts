import {
  requestAccountOperation,
  type MetaIntegrationConfigurationUpdate,
} from '@/services/http-client';

export async function fetchMetaFacebookConfig(signal?: AbortSignal) {
  return requestAccountOperation('getMetaFacebookConfig', {
    signal,
  });
}

export async function saveMetaFacebookConfig(body: MetaIntegrationConfigurationUpdate) {
  return requestAccountOperation('putMetaFacebookConfig', {
    body,
  });
}

export async function startMetaFacebookOAuth() {
  return requestAccountOperation('startMetaFacebookOauth');
}

export function readFacebookWebhook(signal?: AbortSignal) {
  return requestAccountOperation('getMetaFacebookWebhook', { signal });
}

export function configureFacebookWebhook(expectedRevision: string) {
  return requestAccountOperation('configureMetaFacebookWebhook', { body: { expectedRevision } });
}

export async function fetchMetaInstagramConfig(signal?: AbortSignal) {
  return requestAccountOperation('getMetaInstagramConfig', {
    signal,
  });
}

export async function saveMetaInstagramConfig(body: MetaIntegrationConfigurationUpdate) {
  return requestAccountOperation('putMetaInstagramConfig', {
    body,
  });
}

export async function startMetaInstagramOAuth() {
  return requestAccountOperation('startMetaInstagramOauth');
}
