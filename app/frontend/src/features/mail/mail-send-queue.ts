export interface MailSendJobConfig<TDraft = unknown, TResult = unknown> {
  key: string;
  delay: number;
  send: () => Promise<TResult>;
  draft: TDraft;
  onStart?: () => void;
  onSuccess?: (result: TResult) => void;
  onFailure?: (
    error: unknown,
    restore: (replacement?: TDraft) => void,
    dismiss: () => void,
  ) => void;
  onFinish?: () => void;
}

interface InternalJob<TDraft> {
  state: 'waiting' | 'sending';
  onFinish?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  draft?: TDraft;
}

export interface MailSendQueue<TDraft = unknown> {
  subscribe: (notify: () => void) => () => void;
  snapshot: () => TDraft[];
  hasPending: (requestKey?: string) => boolean;
  takeDraft: () => TDraft | undefined;
  activate: () => void;
  deactivate: () => void;
  schedule: <TResult = unknown>(config: MailSendJobConfig<TDraft, TResult>) => ((serverCancelled?: boolean) => boolean) | null;
}

// Owned by the signed-in workspace, not by the mail route.
export function createMailSendQueue<TDraft = unknown>({
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}: {
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
} = {}): MailSendQueue<TDraft> {
  const jobs = new Map<string, InternalJob<TDraft>>();
  const failures = new Map<string, (() => void) | undefined>();
  const listeners = new Set<() => void>();
  let drafts: TDraft[] = [];
  let active = true;

  function publish(next: TDraft[]): void {
    drafts = next;
    for (const notify of listeners) notify();
  }

  return {
    subscribe(notify) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    snapshot: () => drafts,
    hasPending: (requestKey) => requestKey === undefined ? jobs.size > 0 : jobs.has(requestKey),
    takeDraft() {
      const [draft, ...remaining] = drafts;
      if (draft !== undefined) publish(remaining);
      return draft;
    },
    activate() {
      active = true;
    },
    deactivate() {
      active = false;
      for (const job of jobs.values()) {
        if (job.timer !== undefined) clearTimer(job.timer);
        job.onFinish?.();
      }
      jobs.clear();
      for (const onFinish of failures.values()) onFinish?.();
      failures.clear();
      publish([]);
    },
    schedule({ key, delay, send, draft, onStart, onSuccess, onFailure, onFinish }) {
      if (!active || jobs.has(key) || failures.has(key)) return null;
      const job: InternalJob<TDraft> = { state: 'waiting', onFinish };
      jobs.set(key, job);
      job.timer = setTimer(async () => {
        if (jobs.get(key) !== job) return;
        job.state = 'sending';
        try {
          onStart?.();
          const result = await send();
          if (jobs.get(key) === job) onSuccess?.(result);
        } catch (error: unknown) {
          if (jobs.get(key) === job) {
            failures.set(key, onFinish);
            onFailure?.(
              error,
              (replacement = draft) => {
                if (!active || !failures.delete(key)) return;
                publish([...drafts, replacement]);
              },
              () => {
                failures.delete(key);
              },
            );
          }
        } finally {
          if (jobs.get(key) === job) jobs.delete(key);
        }
      }, delay);
      return (serverCancelled = false) => {
        if (jobs.get(key) !== job || (job.state !== 'waiting' && !serverCancelled)) return false;
        if (job.timer !== undefined) clearTimer(job.timer);
        jobs.delete(key);
        publish([...drafts, draft]);
        return true;
      };
    },
  };
}
