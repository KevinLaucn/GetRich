import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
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
import { invalidateMailAccountDirectory } from '@/services/integrations/nylas';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { subscribeAccountSessionRejected } from '@/services/http-client';
import { appQueryClient, clearSessionQueryCache } from '@/lib/query-client';

const App = lazy(() => import('./App').then(({ App }) => ({ default: App })));

const workspaceLoading = (
  <main aria-label="正在加载工作台" aria-busy="true" className="grid min-h-svh place-items-center">
    <Skeleton className="h-4 w-36 motion-reduce:animate-none" aria-hidden="true" />
  </main>
);

interface AccountSession {
  email: string;
  isSuperAdmin?: boolean;
}

function getErrorStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

const isWorkspacePath = (path: string): boolean =>
  (Object.values(workspacePaths) as readonly string[]).includes(path) ||
  settingsSectionFromPath(path) !== null ||
  Boolean(mailThreadIdFromPath(path));
const landingPath = (email: string): string => {
  const { landing } = readLocalProfile(email) as { landing?: string };
  return landing && landing !== 'settings' && isWorkspaceRoute(landing)
    ? workspacePaths[landing]
    : workspacePaths.home;
};
const replaceRoute = (path: string): void => navigateTo(path, { replace: true });

export function AppEntry() {
  const [session, setSession] = useState<AccountSession | null>(() =>
    usesLocalAccountApi ? null : (readDemoSession() as AccountSession | null),
  );
  const [sessionPending, setSessionPending] = useState<boolean>(usesLocalAccountApi);
  const path = useSyncExternalStore(subscribeToPath, readPath);
  const resume = useRef<string | null>(null);
  const sessionCheck = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    function clearSessionData() {
      integrationStatuses.reset();
      invalidateMailAccountDirectory();
      clearSessionQueryCache();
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
        (account: AccountSession | null) => {
          if (!controller.signal.aborted) setSession(account);
        },
        (error: unknown) => {
          if (!controller.signal.aborted && getErrorStatus(error) === 401) {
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

  if (sessionPending && !session && path !== '/' && path !== signInPath) {
    return workspaceLoading;
  }

  if (!session) {
    return (
      <SignInPage
        loading={sessionPending}
        authenticate={async (email: string, password: string): Promise<boolean> => {
          const next = (usesLocalAccountApi
            ? await signInToAccountApi(email, password)
            : await signIn(email, password)) as AccountSession | null;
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
    <QueryClientProvider client={appQueryClient}>
      <Suspense fallback={workspaceLoading}>
        <App
          key={session.email}
          route={routeFromPath(path)}
          accountEmail={session.email}
          isSuperAdmin={usesLocalAccountApi && session.isSuperAdmin === true}
          onSignOut={async (): Promise<void> => {
            if (usesLocalAccountApi) {
              try { await revokeAccountSession(); } catch (error: unknown) { if (getErrorStatus(error) !== 401) return; }
            }
            sessionCheck.current?.abort();
            sessionCheck.current = null;
            signOut();
            resume.current = null;
            clearSessionQueryCache(true);
            setSession(null);
            replaceRoute(signInPath);
          }}
        />
      </Suspense>
    </QueryClientProvider>
  );
}
