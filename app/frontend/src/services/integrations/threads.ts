import { requestAccountOperation, type ThreadsUpdate } from '@/services/http-client';

export function fetchThreadsConfig(signal: AbortSignal) {
  return requestAccountOperation('getMetaThreadsConfig', { signal });
}

export function saveThreadsConfig(body: ThreadsUpdate, signal?: AbortSignal) {
  return requestAccountOperation('putMetaThreadsConfig', { body, signal });
}

export function checkThreadsAccount(expectedRevision: string, signal: AbortSignal) {
  return requestAccountOperation('refreshMetaThreads', { body: { expectedRevision }, signal });
}

export function startThreadsOAuth(signal: AbortSignal) {
  return requestAccountOperation('startMetaThreadsOauth', { signal });
}
