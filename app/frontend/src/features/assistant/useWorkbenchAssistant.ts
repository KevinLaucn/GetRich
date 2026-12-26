import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  abortableDelay,
  streamAssistantReply,
  type AssistantStreamEvent,
} from '@/services/assistant-demo';
import {
  cancelAgentRun,
  listAgentMessages,
  listAgentModels,
  listAgentProviders,
  listAgentSessions,
  readAgentPreferences,
  streamAgentRun,
  type AgentSessionRecord,
} from '@/services/agent';
import type { AgentMessageRecord, AiModel, ReasoningEffort } from '@/generated/api';
import { appQueryClient, cachePolicies, queryKeys } from '@/lib/query-client';
import { assistantContext, type AssistantContextInfo } from './context';

export interface AssistantFile {
  name: string;
  size: number;
  lastModified: number;
}

export type AssistantTurnStatus = 'thinking' | 'streaming' | 'complete' | 'stopped' | 'error';

export type AssistantTurnResult = Extract<AssistantStreamEvent, { type: 'result' }>;

export interface AssistantTurnItem {
  id: string;
  q: string;
  files: AssistantFile[];
  text: string;
  status: AssistantTurnStatus;
  steps: string[];
  currentStep?: number;
  result?: AssistantTurnResult | null;
  error?: string;
  attempt: number;
  startedAt: number;
  elapsed?: number;
  time: string;
}

export interface AssistantSession {
  thread: AssistantTurnItem[];
  prompt: string;
  files: AssistantFile[];
  dictating: boolean;
  notice: string;
}

interface ActiveRun {
  id: string;
  controller: AbortController;
  serverRunId?: string;
}

interface DictationRun {
  route: string;
  controller: AbortController;
}

export interface WorkbenchAssistantModel extends AssistantSession {
  context: AssistantContextInfo;
  route: string;
  dismissed: string[];
  busy: boolean;
  liveMode: boolean;
  aiConnected: boolean;
  providersLoading: boolean;
  models: AiModel[];
  selectedModelId: string;
  setSelectedModelId: (modelId: string) => void;
  selectedReasoning: ReasoningEffort;
  setSelectedReasoning: (effort: ReasoningEffort) => void;
  sessions: AgentSessionRecord[];
  hasMoreSessions: boolean;
  loadingMoreSessions: boolean;
  sessionPageLoadFailed: boolean;
  loadMoreSessions: () => void;
  activeSessionId: string | null;
  selectSession: (sessionId: string | null) => Promise<void>;
  hasMoreHistory: boolean;
  loadingMoreHistory: boolean;
  loadOlderMessages: () => Promise<void>;
  statusLabel: string;
  setPrompt: (value: string) => void;
  addFiles: (picked: FileList | File[]) => void;
  reply: (value?: string) => boolean;
  stop: () => void;
  retry: (id: string) => void;
  clear: () => void;
  simulateDictation: () => Promise<void>;
  stopDictation: () => void;
  removeFile: (index: number) => void;
  dismiss: (id: string) => void;
}

function uniqueAgentSessions(items: AgentSessionRecord[]): AgentSessionRecord[] {
  const seen = new Set<string>();
  return items.filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const emptySession = (): AssistantSession => ({
  thread: [],
  prompt: '',
  files: [],
  dictating: false,
  notice: '',
});

export function useWorkbenchAssistant(
  route = 'home',
  enabled = true,
  liveAccountEmail?: string | null,
  loadRemotePanelData = false,
): WorkbenchAssistantModel {
  const liveMode = Boolean(liveAccountEmail);
  const effectiveEnabled = enabled || liveMode;
  const scope = liveAccountEmail || 'demo';

  const [sessions, setSessions] = useState<Record<string, AssistantSession>>({});
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [activeSessionIdByRoute, setActiveSessionIdByRoute] = useState<
    Record<string, string | null>
  >({});
  const [historyMetaByRoute, setHistoryMetaByRoute] = useState<
    Record<string, { hasMore: boolean; nextCursor: string | null; loadingMore: boolean }>
  >({});
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [selectedReasoning, setSelectedReasoning] = useState<ReasoningEffort>('medium');
  const [statusLabel, setStatusLabel] = useState<string>('');
  const controllers = useRef<Map<string, ActiveRun>>(new Map());
  const sessionSelectSeqRef = useRef<number>(0);
  const dictation = useRef<DictationRun | null>(null);
  const mounted = useRef<boolean>(true);
  const session = sessions[route] ?? emptySession();
  const context = assistantContext(route);
  const activeSessionId = activeSessionIdByRoute[route] ?? null;

  const providersQuery = useQuery({
    queryKey: queryKeys.agent.providers(scope),
    queryFn: () => listAgentProviders(),
    enabled: liveMode && loadRemotePanelData,
    staleTime: cachePolicies.agent.staleTime,
  });

  const aiConnected = Boolean(
    providersQuery.data?.items.some((p) => p.enabled && p.state === 'connected'),
  );

  const modelsQuery = useQuery({
    queryKey: queryKeys.agent.models(scope, ''),
    queryFn: () => listAgentModels(),
    enabled: liveMode && loadRemotePanelData && aiConnected,
    staleTime: cachePolicies.agent.staleTime,
  });

  const prefsQuery = useQuery({
    queryKey: queryKeys.agent.preferences(scope),
    queryFn: () => readAgentPreferences(),
    enabled: liveMode && loadRemotePanelData,
    staleTime: cachePolicies.agent.staleTime,
  });

  const agentSessionsQuery = useInfiniteQuery({
    queryKey: queryKeys.agent.sessions(scope),
    queryFn: ({ pageParam }) => listAgentSessions(30, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: liveMode && loadRemotePanelData,
    staleTime: cachePolicies.agent.staleTime,
  });

  useEffect(() => {
    const models = modelsQuery.data?.items ?? [];
    if (!selectedModelId && models.length > 0) {
      const prefModel = prefsQuery.data?.defaultModelId;
      const matched = models.find((m) => m.modelId === prefModel) ?? models.find((m) => m.isDefault) ?? models[0];
      if (matched) setSelectedModelId(matched.modelId);
    }
    if (prefsQuery.data?.defaultReasoningEffort) {
      setSelectedReasoning(prefsQuery.data.defaultReasoningEffort);
    }
  }, [modelsQuery.data?.items, prefsQuery.data, selectedModelId]);

  function messagesToTurns(items: AgentMessageRecord[]): AssistantTurnItem[] {
    const turns: AssistantTurnItem[] = [];
    for (const msg of items) {
      if (msg.role === 'user') {
        turns.push({
          id: msg.id,
          q: msg.content,
          files: [],
          text: '',
          status: 'thinking',
          steps: [],
          attempt: 0,
          startedAt: Date.parse(msg.createdAt) || Date.now(),
          time: new Date(msg.createdAt).toLocaleTimeString('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }),
        });
      } else if (msg.role === 'assistant' && turns.length > 0) {
        const last = turns[turns.length - 1];
        last.text = msg.content;
        last.status =
          msg.status === 'completed'
            ? 'complete'
            : msg.status === 'cancelled' || msg.status === 'interrupted'
              ? 'stopped'
              : msg.status === 'failed'
                ? 'error'
                : 'streaming';
        last.error = msg.errorMessage ?? undefined;
      }
    }
    return turns;
  }

  async function selectSession(sessionId: string | null): Promise<void> {
    const seq = ++sessionSelectSeqRef.current;
    const running = controllers.current.get(route);
    if (running) {
      running.controller.abort();
      controllers.current.delete(route);
      if (running.serverRunId && liveMode) {
        void cancelAgentRun(running.serverRunId).catch(() => {});
      }
      setStatusLabel('');
    }
    setActiveSessionIdByRoute((prev) => ({ ...prev, [route]: sessionId }));
    setHistoryMetaByRoute((prev) => ({
      ...prev,
      [route]: { hasMore: false, nextCursor: null, loadingMore: false },
    }));
    if (!sessionId) {
      patchSession(route, emptySession);
      return;
    }
    try {
      const res = await listAgentMessages(sessionId, 100);
      if (seq !== sessionSelectSeqRef.current || controllers.current.has(route)) return;
      const turns = messagesToTurns(res.items);
      patchSession(route, (cur) => ({ ...cur, thread: turns, notice: '' }));
      setHistoryMetaByRoute((prev) => ({
        ...prev,
        [route]: {
          hasMore: Boolean(res.hasMore),
          nextCursor: res.nextCursor ?? null,
          loadingMore: false,
        },
      }));
    } catch {
      if (seq !== sessionSelectSeqRef.current) return;
      patchSession(route, (cur) => ({ ...cur, notice: '未能加载历史对话，请重试。' }));
    }
  }

  async function loadOlderMessages(): Promise<void> {
    const meta = historyMetaByRoute[route];
    if (!activeSessionId || !meta?.hasMore || !meta.nextCursor || meta.loadingMore) return;
    const seq = sessionSelectSeqRef.current;
    const targetRoute = route;
    const targetSessionId = activeSessionId;
    setHistoryMetaByRoute((prev) => ({
      ...prev,
      [targetRoute]: { ...meta, loadingMore: true },
    }));
    try {
      const res = await listAgentMessages(targetSessionId, 100, meta.nextCursor);
      if (seq !== sessionSelectSeqRef.current) return;
      const olderTurns = messagesToTurns(res.items);
      patchSession(targetRoute, (cur) => {
        const seen = new Set(cur.thread.map((t) => t.id));
        const uniqueOlder = olderTurns.filter((t) => !seen.has(t.id));
        return { ...cur, thread: [...uniqueOlder, ...cur.thread] };
      });
      setHistoryMetaByRoute((prev) => ({
        ...prev,
        [targetRoute]: {
          hasMore: Boolean(res.hasMore),
          nextCursor: res.nextCursor ?? null,
          loadingMore: false,
        },
      }));
    } catch {
      if (seq !== sessionSelectSeqRef.current) return;
      setHistoryMetaByRoute((prev) => ({
        ...prev,
        [targetRoute]: { ...meta, loadingMore: false },
      }));
      patchSession(targetRoute, (cur) => ({ ...cur, notice: '未能加载更早消息，请重试。' }));
    }
  }

  function patchSession(key: string, change: (current: AssistantSession) => AssistantSession) {
    if (!mounted.current) return;
    setSessions((current) => ({ ...current, [key]: change(current[key] ?? emptySession()) }));
  }
  function patchTurn(
    key: string,
    id: string,
    change: (turn: AssistantTurnItem) => AssistantTurnItem,
    run?: ActiveRun,
  ) {
    if (run && controllers.current.get(key) !== run) return;
    patchSession(key, (current) => ({
      ...current,
      thread: current.thread.map((turn) => (turn.id === id ? change(turn) : turn)),
    }));
  }
  function stopDictation() {
    const current = dictation.current;
    if (!current) return;
    dictation.current = null;
    current.controller.abort();
    patchSession(current.route, (state) => ({ ...state, dictating: false }));
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const run of controllers.current.values()) run.controller.abort();
      controllers.current.clear();
      dictation.current?.controller.abort();
    };
  }, []);
  useEffect(() => () => stopDictation(), [route]);
  useEffect(() => {
    if (!enabled) {
      for (const run of controllers.current.values()) run.controller.abort();
      stopDictation();
    }
  }, [enabled]);

  async function execute(key: string, turn: AssistantTurnItem) {
    const run: ActiveRun = { id: turn.id, controller: new AbortController() };
    controllers.current.set(key, run);
    patchTurn(
      key,
      turn.id,
      (value) => ({
        ...value,
        text: '',
        status: 'thinking',
        steps: [],
        currentStep: 0,
        result: null,
        error: '',
        startedAt: Date.now(),
      }),
      run,
    );
    try {
      if (liveMode) {
        setStatusLabel('正在连接 AI 服务…');
        const activeModel =
          (modelsQuery.data?.items ?? []).find((m) => m.modelId === selectedModelId) ??
          (modelsQuery.data?.items ?? [])[0];
        let terminalSeen = false;
        await streamAgentRun(
          {
            sessionId: activeSessionId ?? undefined,
            prompt: turn.q,
            purpose: 'assistant',
            providerId: activeModel?.providerId ?? 'openai-codex',
            modelId: activeModel?.modelId ?? (selectedModelId || undefined),
            reasoningEffort: selectedReasoning,
            routeContext: key,
            pageContextSummary: context.title,
            clientRequestId: turn.id,
          },
          (event) => {
            if (controllers.current.get(key) !== run) return;
            if (event.type === 'started') {
              run.serverRunId = event.runId;
              setActiveSessionIdByRoute((prev) => ({
                ...prev,
                [key]: prev[key] ?? event.sessionId,
              }));
              patchTurn(
                key,
                turn.id,
                (value) => ({ ...value, status: 'streaming' }),
                run,
              );
              setStatusLabel('正在生成回复…');
              return;
            }
            if (event.type === 'processing') {
              setStatusLabel(event.label);
              return;
            }
            if (event.type === 'text_delta') {
              patchTurn(
                key,
                turn.id,
                (value) => ({
                  ...value,
                  status: 'streaming',
                  text: value.text + event.text,
                }),
                run,
              );
              return;
            }
            if (event.type === 'completed') {
              terminalSeen = true;
              setStatusLabel('');
              patchTurn(
                key,
                turn.id,
                (value) => ({
                  ...value,
                  status: 'complete',
                  elapsed: Date.now() - value.startedAt,
                }),
                run,
              );
              void appQueryClient.invalidateQueries({
                queryKey: queryKeys.agent.sessions(scope),
              });
              return;
            }
            if (event.type === 'cancelled') {
              terminalSeen = true;
              setStatusLabel('');
              patchTurn(
                key,
                turn.id,
                (value) => ({ ...value, status: 'stopped' }),
                run,
              );
              return;
            }
            if (event.type === 'failed') {
              terminalSeen = true;
              setStatusLabel('');
              patchTurn(
                key,
                turn.id,
                (value) => ({
                  ...value,
                  status: 'error',
                  error: event.error.message,
                }),
                run,
              );
            }
          },
          run.controller.signal,
        );
        if (!terminalSeen && !run.controller.signal.aborted) {
          setStatusLabel('');
          patchTurn(
            key,
            turn.id,
            (value) => ({
              ...value,
              status: 'error',
              error: '流式连接意外结束，未收到完整回复，请重试。',
            }),
            run,
          );
        }
      } else {
        for await (const event of streamAssistantReply({
          question: turn.q,
          route: key,
          files: turn.files,
          attempt: turn.attempt,
          signal: run.controller.signal,
        })) {
          patchTurn(
            key,
            turn.id,
            (value) => {
              if (event.type === 'step')
                return { ...value, steps: event.steps, currentStep: event.index };
              if (event.type === 'start')
                return { ...value, steps: event.steps, status: 'streaming' };
              if (event.type === 'delta') return { ...value, text: value.text + event.text };
              return {
                ...value,
                status: 'complete',
                result: event,
                elapsed: Date.now() - value.startedAt,
              };
            },
            run,
          );
        }
      }
    } catch (error: unknown) {
      setStatusLabel('');
      const isAbort = error instanceof Error && error.name === 'AbortError';
      const message = error instanceof Error ? error.message : String(error);
      patchTurn(
        key,
        turn.id,
        (value) => ({
          ...value,
          status: isAbort ? 'stopped' : 'error',
          error: isAbort ? '' : message,
        }),
        run,
      );
    } finally {
      setStatusLabel('');
      if (controllers.current.get(key) === run) controllers.current.delete(key);
    }
  }
  function reply(value = session.prompt) {
    if (!effectiveEnabled || controllers.current.has(route)) return false;
    const q = value.trim();
    if (!q && !session.files.length) return false;
    sessionSelectSeqRef.current += 1;
    stopDictation();
    const turn: AssistantTurnItem = {
      id: crypto.randomUUID(),
      q,
      files: [...session.files],
      text: '',
      status: 'thinking',
      steps: [],
      attempt: 0,
      startedAt: Date.now(),
      time: new Date().toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }),
    };
    patchSession(route, (current) => ({
      ...current,
      prompt: '',
      files: [],
      notice: '',
      thread: [...current.thread, turn],
    }));
    void execute(route, turn);
    return true;
  }
  function stop() {
    const run = controllers.current.get(route);
    if (!run) return;
    run.controller.abort();
    if (liveMode && run.serverRunId) {
      void cancelAgentRun(run.serverRunId).catch(() => {});
    }
    patchTurn(route, run.id, (value) => ({ ...value, status: 'stopped' }), run);
  }
  function clear() {
    sessionSelectSeqRef.current += 1;
    stopDictation();
    const active = controllers.current.get(route);
    if (active) {
      active.controller.abort();
      if (liveMode && active.serverRunId) {
        void cancelAgentRun(active.serverRunId).catch(() => {});
      }
    }
    controllers.current.delete(route);
    setActiveSessionIdByRoute((prev) => ({ ...prev, [route]: null }));
    patchSession(route, emptySession);
  }
  function retry(id: string) {
    if (!effectiveEnabled || controllers.current.has(route)) return;
    const found = session.thread.find((turn) => turn.id === id);
    if (!found || !['error', 'stopped'].includes(found.status)) return;
    const next: AssistantTurnItem = { ...found, attempt: found.attempt + 1 };
    patchTurn(route, id, () => next);
    void execute(route, next);
  }
  function setPrompt(value: string) {
    stopDictation();
    patchSession(route, (current) => ({ ...current, prompt: value.slice(0, 8000), notice: '' }));
  }
  function addFiles(picked: FileList | File[]) {
    const files = Array.from(picked);
    const valid = files
      .filter((file) => file.size <= 10 * 1024 * 1024)
      .map(({ name, size, lastModified }) => ({ name, size, lastModified }));
    patchSession(route, (current) => {
      const merged = [...current.files, ...valid].filter(
        (file, index, list) =>
          list.findIndex((other) => other.name === file.name && other.size === file.size) === index,
      );
      return {
        ...current,
        files: merged.slice(0, 5),
        notice:
          valid.length !== files.length
            ? '单个附件不能超过 10 MB。'
            : merged.length > 5
              ? '一次最多附加 5 个文件。'
              : '',
      };
    });
  }
  async function simulateDictation() {
    if (!enabled) return;
    if (dictation.current) return stopDictation();
    const run = { route, controller: new AbortController() };
    dictation.current = run;
    const heard = context.suggestions[0];
    const prefix = session.prompt.trim() ? session.prompt.trim() + ' ' : '';
    patchSession(route, (current) => ({ ...current, dictating: true, notice: '' }));
    try {
      for (let end = 0; end < heard.length; end += 2) {
        await abortableDelay(100, run.controller.signal);
        if (dictation.current !== run) return;
        patchSession(route, (current) => ({
          ...current,
          prompt: prefix + heard.slice(0, end + 2),
        }));
      }
    } catch (error: unknown) {
      if (!(error instanceof Error && error.name === 'AbortError'))
        patchSession(route, (current) => ({ ...current, notice: '模拟听写已结束，请直接输入。' }));
    } finally {
      if (dictation.current === run) {
        dictation.current = null;
        patchSession(route, (current) => ({ ...current, dictating: false }));
      }
    }
  }
  return {
    ...session,
    context,
    route,
    dismissed,
    busy: session.thread.some((turn) => ['thinking', 'streaming'].includes(turn.status)),
    liveMode,
    aiConnected,
    providersLoading: liveMode && (!loadRemotePanelData || providersQuery.isLoading),
    models: modelsQuery.data?.items ?? [],
    selectedModelId,
    setSelectedModelId,
    selectedReasoning,
    setSelectedReasoning,
    sessions: uniqueAgentSessions(agentSessionsQuery.data?.pages.flatMap((page) => page.items) ?? []),
    hasMoreSessions: agentSessionsQuery.hasNextPage,
    loadingMoreSessions: agentSessionsQuery.isFetching,
    sessionPageLoadFailed: agentSessionsQuery.isFetchNextPageError,
    loadMoreSessions: () => {
      if (agentSessionsQuery.hasNextPage && !agentSessionsQuery.isFetching) {
        void agentSessionsQuery.fetchNextPage({ cancelRefetch: false });
      }
    },
    activeSessionId,
    selectSession,
    hasMoreHistory: Boolean(historyMetaByRoute[route]?.hasMore),
    loadingMoreHistory: Boolean(historyMetaByRoute[route]?.loadingMore),
    loadOlderMessages,
    statusLabel,
    setPrompt,
    addFiles,
    reply,
    stop,
    retry,
    clear,
    simulateDictation,
    stopDictation,
    removeFile: (index: number) =>
      patchSession(route, (current) => ({
        ...current,
        files: current.files.filter((_, i) => i !== index),
      })),
    dismiss: (id: string) => setDismissed((current) => [...new Set([...current, id])]),
  };
}
