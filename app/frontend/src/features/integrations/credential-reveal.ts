const visibilityMs = 30_000;
const empty = { revealed: null, busy: false, revealError: '' };
type Snapshot = { revealed: string | null; busy: boolean; revealError: string };

// Ephemeral only. A stale request must never publish its value or error.
export function createCredentialReveal(
  publish: (snapshot: Snapshot) => void,
  currentScope: () => string,
) {
  let scope: string | null = null;
  let snapshot: Snapshot = empty;
  let request: AbortController | null = null;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = (next: Snapshot) => {
    snapshot = next;
    publish(next);
  };
  const reset = () => {
    ++generation;
    request?.abort();
    request = null;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    update(empty);
  };
  return {
    activate(nextScope: string | null) {
      scope = nextScope;
      reset();
    },
    clear: reset,
    async toggle(load: (signal: AbortSignal) => Promise<string>) {
      if (scope === null || scope !== currentScope()) return;
      if (snapshot.revealed !== null || snapshot.busy) {
        reset();
        return;
      }
      const attempt = ++generation;
      const startedScope = scope;
      const controller = new AbortController();
      request = controller;
      const valid = () =>
        attempt === generation && startedScope === scope &&
        startedScope === currentScope() && !controller.signal.aborted;
      update({ ...empty, busy: true });
      try {
        const revealed = await load(controller.signal);
        if (!valid()) return;
        update({ ...empty, revealed });
        timer = setTimeout(() => { if (valid()) reset(); }, visibilityMs);
      } catch (error) {
        if (valid() && error instanceof DOMException && error.name === 'AbortError') update(empty);
        else if (valid()) update({
          ...empty,
          revealError: (error as {code?: string})?.code === 'credential_reauthentication_failed' ? '搞钱办登录密码验证失败。' :
            (error as {code?: string})?.code === 'too_many_attempts' ? '验证次数过多，请稍后重试。' :
            '无法回显密钥，请确认当前为 HTTPS 或本机可信地址，并重新验证登录密码。',
        });
      } finally {
        if (request === controller) request = null;
      }
    },
  };
}
