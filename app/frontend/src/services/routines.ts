import type {
  RoutineDefinition,
  RoutineRecord,
  RoutineSave,
  RoutineStart,
  RoutinesHistoryData,
} from '@/generated/api/types.gen';
import { getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { requestAccountOperation } from './http-client';

export function listRoutines(signal: AbortSignal) {
  return requestAccountOperation('routinesList', { signal });
}

export function getRoutineHistory(query: RoutinesHistoryData['query'], signal: AbortSignal) {
  return requestAccountOperation('routinesHistory', { query, signal });
}

// React Query owns read signals. Retire in-flight commands too on account/server changes.
async function command<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const scope = getMemoryCacheScope();
  const controller = new AbortController();
  const unsubscribe = subscribeCacheScope(() => {
    if (scope !== getMemoryCacheScope()) controller.abort();
  });
  try {
    const result = await send(controller.signal);
    controller.signal.throwIfAborted();
    return result;
  } finally {
    unsubscribe();
  }
}

export function previewRoutine(definition: RoutineDefinition, sample: string) {
  return command((signal) =>
    requestAccountOperation('routinesPreview', { signal, body: { definition, sample } }),
  ).catch((error: unknown) => {
    throw new Error(routineError(error, '试运行失败，请检查输入和节点设置'));
  });
}

export function saveRoutine(body: RoutineSave) {
  return command((signal) => requestAccountOperation('routinesSave', { signal, body })).catch(
    (error: unknown) => {
      throw new Error(routineError(error, '保存失败，请检查规则设置'));
    },
  );
}

export function toggleRoutine(rule: RoutineRecord, enabled: boolean) {
  return command((signal) =>
    requestAccountOperation('routinesToggle', {
      signal,
      path: { id: rule.id },
      body: { enabled, revision: rule.revision },
    }),
  );
}

export function startRoutine(id: string, body: RoutineStart) {
  return command((signal) =>
    requestAccountOperation('routinesRun', { signal, path: { id }, body }),
  );
}

export function retryRoutine(runId: string) {
  return command((signal) => requestAccountOperation('routinesRetry', { signal, path: { runId } }));
}

export function rotateRoutineKey(id: string) {
  return command((signal) =>
    requestAccountOperation('routinesRotateKey', { signal, path: { id } }),
  );
}

export function webhookUrl(path: string) {
  const server = isDesktopRuntime() ? getActiveDesktopServer() : null;
  return new URL(path, server ?? window.location.origin).href;
}

export function routineError(error: unknown, fallback: string) {
  if (typeof error === 'object' && error !== null) {
    if ('status' in error && error.status === 409) return '记录已变化，请刷新后再试';
    if ('code' in error && typeof error.code === 'string' && /[\u4e00-\u9fff]/u.test(error.code)) {
      return error.code;
    }
  }
  return fallback;
}
