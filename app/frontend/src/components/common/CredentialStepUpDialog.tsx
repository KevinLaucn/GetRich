import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { Modal } from '@/components/common/Modal';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';

type Pending = { scope: string; finish: (password: string | null) => void };
let pending: Pending | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const publish = () => listeners.forEach((listener) => listener());

/** No password cache or reusable authorization: a single explicit operation owns the response. */
export function requestCredentialPassword(signal?: AbortSignal): Promise<string | null> {
  if (pending || signal?.aborted || document.hidden || !listeners.size) return Promise.resolve(null);
  return new Promise((resolve) => {
    const abort = () => next.finish(null);
    const next: Pending = {
      scope: getMemoryCacheScope(),
      finish: (password) => {
        if (pending !== next) return;
        pending = null;
        signal?.removeEventListener('abort', abort);
        resolve(next.scope === getMemoryCacheScope() && !document.hidden && !signal?.aborted ? password : null);
        publish();
      },
    };
    pending = next;
    signal?.addEventListener('abort', abort, { once: true });
    publish();
  });
}

export function CredentialStepUpDialog() {
  const request = useSyncExternalStore(subscribe, () => pending);
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const [password, setPassword] = useState('');
  const formId = useId();
  useEffect(() => {
    setPassword('');
    if (request?.scope !== scope) request?.finish(null);
    const hide = () => { if (document.hidden) request?.finish(null); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      request?.finish(null);
    };
  }, [request, scope]);
  if (!request || request.scope !== scope) return null;
  const finish = (value: string | null) => { setPassword(''); request.finish(value); };
  return (
    <Modal title="验证搞钱办登录密码" close={() => finish(null)} width="default"
      footer={<DialogFooter>
        <Button type="button" variant="outline" onClick={() => finish(null)}>取消</Button>
        <Button type="submit" form={formId} disabled={!password}>确认验证</Button>
      </DialogFooter>}
    >
      <form id={formId} className="grid gap-4" onSubmit={(event) => {
        event.preventDefault();
        if (password) finish(password);
      }}>
        <p className="text-sm text-muted-foreground">为保护已保存的敏感凭据，请重新验证当前搞钱办账户密码。本次验证仅用于当前操作。</p>
        <WorkspaceSecretInput id="credential-step-up-password" label="搞钱办登录密码" autoComplete="current-password" value={password} required onChange={setPassword}/>
      </form>
    </Modal>
  );
}
