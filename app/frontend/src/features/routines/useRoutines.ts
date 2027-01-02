import { useEffect, useRef } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { RoutineRun } from '@/generated/api/types.gen';
import {
  appQueryClient,
  broadcastQueryInvalidation,
  getMemoryCacheScope,
} from '@/lib/query-client';
import { invalidateTaskQueries } from '@/lib/task-cache';
import { getRoutineHistory, listRoutines } from '@/services/routines';

const routineKey = (scope: string) => ['routines', scope] as const;
const running = (run: RoutineRun) => run.status === 'pending' || run.status === 'running';

export function refreshRoutines(scope: string) {
  if (scope !== getMemoryCacheScope()) return;
  const queryKey = routineKey(scope);
  broadcastQueryInvalidation(queryKey);
  return appQueryClient.invalidateQueries({ queryKey });
}

export function useRoutines(enabled: boolean) {
  const scope = getMemoryCacheScope();
  const query = useQuery({
    enabled,
    queryKey: [...routineKey(scope), 'list'],
    queryFn: ({ signal }) => listRoutines(signal),
    refetchOnWindowFocus: 'always',
    refetchInterval: ({ state }) => (state.data?.runs.some(running) ? 2_000 : 30_000),
  });
  const latest = query.data?.lastTaskId;
  const previous = useRef(latest);
  useEffect(() => {
    if (!enabled || !query.data) return;
    if (latest && latest !== previous.current) invalidateTaskQueries(scope);
    previous.current = latest;
  }, [enabled, latest, query.data, scope]);

  const rules = query.data?.rules ?? [];
  const active = rules.filter((rule) => rule.enabled).length;
  const draft = rules.filter((rule) => !rule.publishedRevision).length;
  return {
    query,
    rules,
    runs: query.data?.runs ?? [],
    counts: { all: rules.length, enabled: active, disabled: rules.length - active - draft, draft },
  };
}

export function useRoutineHistory(taskId?: string, ruleId?: string) {
  return useInfiniteQuery({
    queryKey: [...routineKey(getMemoryCacheScope()), 'history', taskId ?? '', ruleId ?? ''],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) =>
      getRoutineHistory({ taskId, ruleId, before: pageParam }, signal),
    getNextPageParam: (page) => (page.runs.length === 50 ? page.runs.at(-1)?.createdAt : undefined),
    refetchOnWindowFocus: 'always',
    refetchInterval: ({ state }) =>
      state.data?.pages.some((page) => page.runs.some(running)) ? 2_000 : 15_000,
  });
}
