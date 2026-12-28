import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { requestAccountOperation, type IntegrationCredential } from '@/services/http-client';
import { requestCredentialPassword } from '@/components/common/CredentialStepUpDialog';
import { createCredentialReveal } from './credential-reveal';

export function useCredentialReveal(
  credential: IntegrationCredential,
  revision: string | null | undefined,
  enabled: boolean,
  authorizationId?: string,
) {
  const accountScope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const [snapshot, setSnapshot] = useState({
    revealed: null as string | null, busy: false, revealError: '',
  });
  const [controller] = useState(() => createCredentialReveal(setSnapshot, getMemoryCacheScope));

  // Layout cleanup prevents a previously revealed key remaining visible when
  // reopening or switching accounts/configuration, even before passive effects.
  useLayoutEffect(() => {
    controller.activate(enabled && revision ? accountScope : null);
    const hideWhenBackgrounded = () => {
      if (document.hidden) controller.clear();
    };
    document.addEventListener('visibilitychange', hideWhenBackgrounded);
    return () => {
      document.removeEventListener('visibilitychange', hideWhenBackgrounded);
      controller.activate(null);
    };
  }, [controller, accountScope, credential, revision, enabled, authorizationId]);

  return {
    ...snapshot,
    accountScope,
    clear: controller.clear,
    toggle: () => controller.toggle(async (signal) => {
      if (!revision || !enabled || document.hidden) throw new Error('credential unavailable');
      const account_password = await requestCredentialPassword(signal);
      if (!account_password) throw new DOMException('Verification canceled', 'AbortError');
      const res = await requestAccountOperation('integrationCredentialReveal', {
        body: { credential, revision, account_password, authorization_id: authorizationId }, signal,
      });
      return res.value;
    }),
  };
}
