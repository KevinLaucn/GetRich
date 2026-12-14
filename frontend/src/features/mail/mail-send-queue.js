// Owned by the signed-in workspace, not by the mail route.
export function createMailSendQueue({
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const jobs = new Map();
  const failures = new Map();
  const listeners = new Set();
  let drafts = [];
  let active = true;

  function publish(next) {
    drafts = next;
    for (const notify of listeners) notify();
  }

  return {
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    snapshot: () => drafts,
    hasPending: () => jobs.size > 0,
    takeDraft() {
      const [draft, ...remaining] = drafts;
      if (draft) publish(remaining);
      return draft;
    },
    activate() { active = true; },
    deactivate() {
      active = false;
      for (const job of jobs.values()) {
        clearTimer(job.timer);
        job.onFinish?.();
      }
      jobs.clear();
      for (const onFinish of failures.values()) onFinish?.();
      failures.clear();
      publish([]);
    },
    schedule({ key, delay, send, draft, onStart, onSuccess, onFailure, onFinish }) {
      if (!active || jobs.has(key) || failures.has(key)) return null;
      const job = { state: 'waiting', onFinish };
      jobs.set(key, job);
      job.timer = setTimer(async () => {
        if (jobs.get(key) !== job) return;
        job.state = 'sending';
        try {
          onStart?.();
          const result = await send();
          if (jobs.get(key) === job) onSuccess?.(result);
        } catch (error) {
          if (jobs.get(key) === job) {
            failures.set(key, onFinish);
            onFailure?.(error, (replacement = draft) => {
              if (!active || !failures.delete(key)) return;
              publish([...drafts, replacement]);
            }, () => {
              failures.delete(key);
            });
          }
        } finally {
          if (jobs.get(key) === job) jobs.delete(key);
        }
      }, delay);
      return () => {
        if (jobs.get(key) !== job || job.state !== 'waiting') return false;
        clearTimer(job.timer);
        jobs.delete(key);
        publish([...drafts, draft]);
        return true;
      };
    },
  };
}
