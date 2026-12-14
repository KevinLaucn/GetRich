import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { SignInPage } from '@/pages/sign-in/SignInPage';
import { readDemoSession, signIn, signOut } from '@/services/auth/demo-session';
import {
  readAccountSession,
  revokeAccountSession,
  signInToAccountApi,
  usesLocalAccountApi,
} from '@/services/auth/account-session';
import { readLocalProfile } from '@/services/auth/local-profile';
import { isWorkspaceRoute, routeFromPath } from '@/config/navigation';
import {
  isSettingsSubpath,
  mailThreadIdFromPath,
  signInPath,
  workspacePaths,
  workspaceRoot,
  workspaceRedirectPath,
} from '@/config/page-paths';
import { movedSettingsPath, settingsSectionFromPath } from '@/pages/settings/settings-sections';
import { navigateTo, readPath, subscribeToPath } from '@/lib/browser-navigation';
import { MailSyncProvider } from '@/features/mail/MailSyncProvider';
import { invalidateMailAccountDirectory } from '@/services/integrations/nylas';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { subscribeAccountSessionRejected } from '@/services/http-client';
import { App } from './App';

const isWorkspacePath = (path) =>
  Object.values(workspacePaths).includes(path) || settingsSectionFromPath(path) !== null || Boolean(mailThreadIdFromPath(path));
const landingPath = (email) => {
  const { landing } = readLocalProfile(email);
  return landing !== 'settings' && isWorkspaceRoute(landing)
    ? workspacePaths[landing]
    : workspacePaths.home;
};
const replaceRoute = (path) => navigateTo(path, { replace: true });

export function AppEntry() {
  const [session, setSession] = useState(() => usesLocalAccountApi ? null : readDemoSession());
  const [sessionPending, setSessionPending] = useState(usesLocalAccountApi);
  const path = useSyncExternalStore(subscribeToPath, readPath);
  const resume = useRef(null);
  const sessionCheck = useRef(null);
  useLayoutEffect(() => {
    function clearSessionData() {
      integrationStatuses.reset();
      invalidateMailAccountDirectory();
    }
    clearSessionData();
    return clearSessionData;
  }, [session?.email, session?.isSuperAdmin]);

  useEffect(() => {
    if (!usesLocalAccountApi) return;
    function verifySession() {
      if (sessionCheck.current) return;
      const controller = new AbortController();
      sessionCheck.current = controller;
      readAccountSession(controller.signal).then(
        (account) => {
          if (!controller.signal.aborted) setSession(account);
        },
        (error) => {
          if (!controller.signal.aborted && error.status === 401) {
            signOut();
            setSession(null);
          }
        },
      ).finally(() => {
        if (sessionCheck.current !== controller) return;
        sessionCheck.current = null;
        setSessionPending(false);
      });
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') verifySession();
    };
    verifySession();
    const unsubscribe = subscribeAccountSessionRejected(verifySession);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
      sessionCheck.current?.abort();
      sessionCheck.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (sessionPending && !session) return;
    const canonical = workspaceRedirectPath(path) ?? path;
    const moved = movedSettingsPath(canonical);
    const target = moved ?? canonical;
    if (!session && path !== signInPath) {
      if (isWorkspacePath(target)) resume.current = target + location.search;
      replaceRoute(signInPath);
    } else if (session && path === signInPath && resume.current) {
      const target = resume.current;
      resume.current = null;
      replaceRoute(target);
    } else if (session && target !== path) {
      replaceRoute(target + location.search);
    } else if (session && !isWorkspacePath(path)) {
      const fallback = isSettingsSubpath(path) ? workspacePaths.settings : workspacePaths.home;
      replaceRoute(
        path === '/' || path === workspaceRoot || path === signInPath
          ? landingPath(session.email)
          : fallback,
      );
    }
  }, [path, session, sessionPending]);

  if (sessionPending && !session && path !== signInPath) {
    return (
      <main aria-label="正在恢复工作台会话" aria-busy="true" className="grid min-h-svh place-items-center">
        <Skeleton className="h-4 w-36 motion-reduce:animate-none" aria-hidden="true" />
      </main>
    );
  }

  if (!session) {
    return (
      <SignInPage
        authenticate={async (email, password) => {
          const next = usesLocalAccountApi
            ? await signInToAccountApi(email, password)
            : await signIn(email, password);
          if (!next) return false;
          sessionCheck.current?.abort();
          sessionCheck.current = null;
          setSessionPending(false);
          setSession(next);
          replaceRoute(resume.current ?? landingPath(next.email));
          resume.current = null;
          return true;
        }}
      />
    );
  }

  return (
    <MailSyncProvider key={session.email}>
      <App
        route={routeFromPath(path)}
        accountEmail={session.email}
        isSuperAdmin={usesLocalAccountApi && session.isSuperAdmin === true}
        onSignOut={async () => {
          if (usesLocalAccountApi) {
            try { await revokeAccountSession(); } catch (error) { if (error.status !== 401) return; }
          }
          sessionCheck.current?.abort();
          sessionCheck.current = null;
          signOut();
          resume.current = null;
          setSession(null);
          replaceRoute(signInPath);
        }}
      />
    </MailSyncProvider>
  );
}
