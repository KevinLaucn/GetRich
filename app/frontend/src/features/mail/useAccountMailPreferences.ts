import { useCallback, useEffect, useRef, useState } from 'react';
import {
  readAccountMailPreferences,
  updateAccountMailPreferences,
  readAccountSession,
  usesLocalAccountApi,
} from '@/services/auth/account-session';
import type { MailPreferences, MailPreferencesPatch } from '@/services/http-client';
export type { MailPreferences, MailPreferencesPatch };

const defaults: MailPreferences = {
  mailRemoteImagesEnabled: false,
  mailRemoteImagesMode: 'manual',
  mailOpenTrackingEnabled: false,
  mailBlockTrackersEnabled: true,
  mailNotificationsEnabled: true,
  mailNotificationScope: 'all',
  mailNotificationPreview: true,
  mailNotificationSound: false,
  quietHoursEnabled: false,
  quietHoursStart: '22:00',
  quietHoursEnd: '08:00',
  browserNotificationsEnabled: false,
  mailDefaultSendAccount: 'primary',
  mailDefaultReplyMode: 'reply',
  mailUndoSendSeconds: 5,
  mailAutoArchiveOnSend: true,
  mailBlockedSenders: [],
};

const loginRequired = '请退出后重新登录，再管理账号的邮件偏好。';

export function useAccountMailPreferences(accountEmail: string | null | undefined) {
  const [preferences, setPreferences] = useState<MailPreferences>(defaults);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(usesLocalAccountApi);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const saving = useRef(false);

  const reload = useCallback(() => {
    setReloadToken((current) => current + 1);
  }, []);

  useEffect(() => {
    if (!usesLocalAccountApi) return;
    const controller = new AbortController();
    setReady(false);
    setLoading(true);
    setPreferences(defaults);
    setError('');
    async function load(): Promise<void> {
      try {
        const session = await readAccountSession(controller.signal);
        if (session?.email !== accountEmail) {
          throw Object.assign(new Error(loginRequired), { status: 401 });
        }
        const stored = (await readAccountMailPreferences(controller.signal)) as MailPreferences;
        if (controller.signal.aborted) return;
        setPreferences(stored);
        setReady(true);
      } catch (reason: unknown) {
        if (controller.signal.aborted) return;
        const status =
          typeof reason === 'object' && reason !== null && 'status' in reason
            ? (reason as { status?: number }).status
            : undefined;
        setError(
          status === 401 ? loginRequired : '无法读取邮件偏好，请检查连接状态后重试。',
        );
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [accountEmail, reloadToken]);

  async function update(patch: MailPreferencesPatch): Promise<boolean> {
    if (!ready || saving.current) return false;
    saving.current = true;
    setPending(true);
    setError('');
    try {
      const session = await readAccountSession();
      if (session?.email !== accountEmail) {
        throw Object.assign(new Error(loginRequired), { status: 401 });
      }
      setPreferences((await updateAccountMailPreferences(patch)) as MailPreferences);
      return true;
    } catch (reason: unknown) {
      const status =
        typeof reason === 'object' && reason !== null && 'status' in reason
          ? (reason as { status?: number }).status
          : undefined;
      if (status === 401) {
        setPreferences(defaults);
        setReady(false);
        setError(loginRequired);
      } else {
        setError('未能保存邮件偏好，请重试。');
      }
      return false;
    } finally {
      setPending(false);
      saving.current = false;
    }
  }

  return { preferences, ready, loading, pending, error, update, reload };
}
