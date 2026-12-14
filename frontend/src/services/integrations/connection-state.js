import { requestApi } from '../http-client.js';
import { checkZernioConnection, mapZernioStatus } from './zernio.js';

export function mapFrankfurterStatus(config) {
  if (!config || !config.enabled) return 'not_connected';
  if (config.lastStatus === 'healthy') return 'healthy';
  if (config.lastStatus === 'error') return 'error';
  return 'unverified';
}

async function fetchFrankfurterConfig(signal) {
  const { response, data } = await requestApi('frankfurterRead', { signal });
  if (!response.ok) throw new Error('无法读取 Frankfurter 配置');
  return data;
}

export const integrationRefreshInterval = 5 * 60 * 1000;

// All consumers observe the same immutable snapshots; a session reset invalidates in-flight reads.
export function createIntegrationStatusStore(readers, now = Date.now) {
  let snapshot = {};
  let generation = 0;
  const listeners = new Set();
  const requests = new Map();
  function publish(id, entry) {
    snapshot = { ...snapshot, [id]: entry };
    for (const listener of listeners) listener();
    return entry;
  }
  const store = {
    getSnapshot: () => snapshot,
    getGeneration: () => generation,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(id, data, expectedGeneration = generation) {
      if (expectedGeneration !== generation) return;
      requests.get(id)?.controller.abort();
      requests.delete(id);
      return publish(id, {
        data, status: readers[id].map(data), pending: false, checkedAt: now(), error: null,
      });
    },
    refresh(id, { force = false } = {}) {
      if (requests.has(id)) return requests.get(id).promise;
      const previous = snapshot[id];
      if (!force && previous && !previous.error && now() - previous.checkedAt < integrationRefreshInterval) {
        return Promise.resolve(previous);
      }
      const controller = new AbortController();
      const currentGeneration = generation;
      const current = { controller };
      // Defer the read so requests is populated even for synchronous adapters.
      current.promise = Promise.resolve().then(() => readers[id].read(controller.signal)).then(
        (data) => ({ data, status: readers[id].map(data), error: null }),
        (error) => ({ data: previous?.data ?? null, status: previous?.status ?? 'unverified', error }),
      ).then((entry) => {
        if (currentGeneration !== generation || requests.get(id) !== current) return;
        requests.delete(id);
        return publish(id, { ...entry, pending: false, checkedAt: now() });
      });
      requests.set(id, current);
      publish(id, {
        ...previous, status: previous?.status ?? 'unverified', pending: true,
      });
      return current.promise;
    },
    reset() {
      generation++;
      for (const { controller } of requests.values()) controller.abort();
      requests.clear();
      snapshot = {};
      for (const listener of listeners) listener();
    },
  };
  return store;
}

export const integrationStatuses = createIntegrationStatusStore({
  zernio: { read: checkZernioConnection, map: mapZernioStatus },
  frankfurter: { read: fetchFrankfurterConfig, map: mapFrankfurterStatus },
});

export function summarizeIntegration(app, entry) {
  const status = entry?.status ?? (app.id === 'zernio' || app.id === 'frankfurter' ? 'unverified' : 'not_connected');
  const result = entry?.data;
  const connected = app.id === 'frankfurter'
    ? result?.enabled === true
    : app.id === 'zernio' && result?.state === 'verified' &&
      result.connectedCount + result.reconnectCount > 0;
  return { ...app, connectionStatus: status, connected };
}

export async function readFrankfurterConfig(signal) {
  const generation = integrationStatuses.getGeneration();
  const refreshed = await integrationStatuses.refresh('frankfurter', { force: true });
  signal?.throwIfAborted();
  if (generation !== integrationStatuses.getGeneration()) throw new Error('会话已变更，请重新打开配置。');
  // A successful write can invalidate the GET while the dialog is opening.
  const entry = refreshed ?? integrationStatuses.getSnapshot().frankfurter;
  if (!entry?.data && !entry?.error) throw new Error('无法读取 Frankfurter 配置');
  if (entry.error) throw entry.error;
  return entry.data;
}

let frankfurterWrite;
export function updateFrankfurterConfig(patch, signal) {
  const generation = integrationStatuses.getGeneration();
  const previous = frankfurterWrite?.generation === generation ? frankfurterWrite.done : null;
  const operation = Promise.resolve(previous).then(async () => {
    signal?.throwIfAborted();
    if (generation !== integrationStatuses.getGeneration()) throw new Error('会话已变更，请重试。');
    const { response, data } = await requestApi('frankfurterUpdate', { payload: patch, signal });
    if (generation !== integrationStatuses.getGeneration()) throw new Error('会话已变更，请重试。');
    if (!response.ok) throw new Error(data?.error || '保存 Frankfurter 配置失败');
    integrationStatuses.set('frankfurter', data, generation);
    return data;
  });
  // Within a tab, keep card and dialog writes in click order; other tabs are guarded by the DB.
  frankfurterWrite = { generation, done: operation.catch(() => {}) };
  return operation;
}

export async function testFrankfurterConnection(payload, signal) {
  const { response, data } = await requestApi('frankfurterTest', { payload, signal });
  if (!response.ok) {
    throw new Error(data?.error || '无法测试 Frankfurter 连接');
  }
  return data;
}
