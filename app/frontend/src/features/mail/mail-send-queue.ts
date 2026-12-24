import type { MailConfirmationReason } from './mail-send-confirmation.ts';
export interface MailSendJobConfig<TDraft = unknown, TResult = unknown> {
  key: string;
  delay: number;
  send: (background: (reason: MailConfirmationReason) => void) => Promise<TResult>;
  draft: TDraft;
  onStart?: () => void;
  onBackground?: (reason: MailConfirmationReason) => void;
  adoptExisting?: boolean;
  wake?: () => void;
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
  background?: MailConfirmationReason;
  wake?: () => void;
  adopt?: (callbacks: MailSendJobConfig<TDraft, never>) => void;
  onFinish?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  draft?: TDraft;
}

export interface MailSendQueue<TDraft = unknown> {
  subscribe: (notify: () => void) => () => void;
  snapshot: () => TDraft[];
  hasPending: (requestKey?: string) => boolean;
  isBackground: (requestKey: string) => boolean;
  takeDraft: () => TDraft | undefined;
  wake: (requestKey: string) => boolean;
  retire: (requestKey: string) => void;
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
    hasPending: (requestKey) => requestKey === undefined ? [...jobs.values()].some(job => !job.background) : jobs.has(requestKey),
    isBackground: (key) => Boolean(jobs.get(key)?.background),
    wake(key) { const job = jobs.get(key); if (!job?.wake) return false; job.wake(); return true; },
    retire(key) {
      const job = jobs.get(key);
      if (!job) return;
      jobs.delete(key);
      if (job.timer !== undefined) clearTimer(job.timer);
      job.onFinish?.();
    },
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
    schedule<TResult>(config: MailSendJobConfig<TDraft, TResult>) {
      const { key, delay, send, draft, onFinish, wake } = config;
      let callbacks = config;
      const existing = jobs.get(key);
      if (existing && config.adoptExisting) {
        existing.adopt?.(config as unknown as MailSendJobConfig<TDraft, never>);
        if (existing.background) config.onBackground?.(existing.background);
        return null;
      }
      if (!active || existing || failures.has(key)) return null;
      const job: InternalJob<TDraft> = {
        state: 'waiting', onFinish, wake,
        adopt: (next) => { callbacks = next as unknown as MailSendJobConfig<TDraft, TResult>; },
      };
      jobs.set(key, job);
      job.timer = setTimer(async () => {
        if (jobs.get(key) !== job) return;
        job.state = 'sending';
        try {
          callbacks.onStart?.();
          const result = await send((reason) => {
            if (jobs.get(key) !== job || job.background === reason) return;
            job.background = reason;
            callbacks.onBackground?.(reason);
          });
          if (jobs.get(key) === job) callbacks.onSuccess?.(result);
        } catch (error: unknown) {
          if (jobs.get(key) === job) {
            failures.set(key, onFinish);
            callbacks.onFailure?.(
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
