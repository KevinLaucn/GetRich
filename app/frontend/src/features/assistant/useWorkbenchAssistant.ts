import { useEffect, useRef, useState } from 'react';
import {
  abortableDelay,
  streamAssistantReply,
  type AssistantStreamEvent,
} from '@/services/assistant-demo';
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
): WorkbenchAssistantModel {
  const [sessions, setSessions] = useState<Record<string, AssistantSession>>({});
  const [dismissed, setDismissed] = useState<string[]>([]);
  const controllers = useRef<Map<string, ActiveRun>>(new Map());
  const dictation = useRef<DictationRun | null>(null);
  const mounted = useRef<boolean>(true);
  const session = sessions[route] ?? emptySession();
  const context = assistantContext(route);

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
    } catch (error: unknown) {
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
      if (controllers.current.get(key) === run) controllers.current.delete(key);
    }
  }
  function reply(value = session.prompt) {
    if (!enabled || controllers.current.has(route)) return false;
    const q = value.trim();
    if (!q && !session.files.length) return false;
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
    patchTurn(route, run.id, (value) => ({ ...value, status: 'stopped' }), run);
  }
  function clear() {
    stopDictation();
    controllers.current.get(route)?.controller.abort();
    controllers.current.delete(route);
    patchSession(route, emptySession);
  }
  function retry(id: string) {
    if (!enabled || controllers.current.has(route)) return;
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
