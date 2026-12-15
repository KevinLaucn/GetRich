import { useEffect, useRef, useState } from 'react';
import {
  readAccountMailPreferences,
  updateAccountMailPreferences,
  readAccountSession,
  usesLocalAccountApi,
} from '@/services/auth/account-session';

const defaults = {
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

export function useAccountMailPreferences(accountEmail) {
  const [preferences, setPreferences] = useState(defaults);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(usesLocalAccountApi);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const saving = useRef(false);

  useEffect(() => {
    if (!usesLocalAccountApi) return;
    const controller = new AbortController();
    setReady(false);
    setLoading(true);
    setPreferences(defaults);
    setError('');
    async function load() {
      try {
        const session = await readAccountSession(controller.signal);
        if (session.email !== accountEmail)
          throw Object.assign(new Error(loginRequired), { status: 401 });
        const stored = await readAccountMailPreferences(controller.signal);
        if (controller.signal.aborted) return;
        setPreferences(stored);
        setReady(true);
      } catch {
        // Leave controls disabled when preferences could not be verified.
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [accountEmail]);

  async function update(patch) {
    if (!ready || saving.current) return false;
    saving.current = true;
    setPending(true);
    setError('');
    try {
      const session = await readAccountSession();
      if (session.email !== accountEmail)
        throw Object.assign(new Error(loginRequired), { status: 401 });
      setPreferences(await updateAccountMailPreferences(patch));
      return true;
    } catch (reason) {
      if (reason.status === 401) {
        setPreferences(defaults);
        setReady(false);
        setError(loginRequired);
      } else setError('未能保存邮件偏好，请重试。');
      return false;
    } finally {
      setPending(false);
      saving.current = false;
    }
  }

  return { preferences, ready, loading, pending, error, update };
}
