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
import { normalizeDataSource } from '@/config/data-source';
import { readLocalProfile } from '@/services/auth/local-profile';
import { isWorkspaceRoute, routeFromPath } from '@/config/navigation';
import {
  contactDetailFromPath,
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
import {
  appQueryClient,
  clearSessionQueryCache,
  setActiveCacheScope,
  subscribePeerSessionClear,
} from '@/lib/query-client';
import {
  desktopPlatform,
  getActiveDesktopServer,
  isDesktopRuntime,
  setActiveDesktopServer,
} from '@/lib/platform';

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
  Boolean(mailThreadIdFromPath(path)) ||
  Boolean(contactDetailFromPath(path));
const landingPath = (email: string): string => {
  const { landing } = readLocalProfile(email) as { landing?: string };
  return landing && landing !== 'settings' && isWorkspaceRoute(landing)
    ? workspacePaths[landing]
    : workspacePaths.home;
};
const replaceRoute = (path: string): void => navigateTo(path, { replace: true });

export function AppEntry() {
  const desktopMode = isDesktopRuntime();
  const useRemoteAccount = usesLocalAccountApi || desktopMode;
  const [session, setSession] = useState<AccountSession | null>(() =>
    useRemoteAccount ? null : (readDemoSession() as AccountSession | null),
  );
  const [sessionPending, setSessionPending] = useState<boolean>(useRemoteAccount);
  const path = useSyncExternalStore(subscribeToPath, readPath);
  const resume = useRef<string | null>(null);
  const sessionCheck = useRef<AbortController | null>(null);
  const previousIdentity = useRef<string | null>(null);
  useLayoutEffect(() => subscribePeerSessionClear(() => {
    // The sending tab has already cleared shared storage.
    integrationStatuses.reset({ clearPersisted: false });
    invalidateMailAccountDirectory();
  }), []);
  useLayoutEffect(() => {
    const serverOrigin = desktopMode
      ? getActiveDesktopServer() || 'desktop'
      : window.location.origin;
    const nextEmail = session?.email ?? null;
    const nextDataSource = nextEmail
      ? normalizeDataSource(readLocalProfile(nextEmail).dataSource)
      : 'live';
    setActiveCacheScope({
      serverOrigin,
      accountEmail: nextEmail,
      dataSource: nextDataSource,
    });
    const nextIdentity = nextEmail ? `${serverOrigin}::${nextEmail.toLowerCase()}` : null;
    if (previousIdentity.current && previousIdentity.current !== nextIdentity) {
      integrationStatuses.reset();
      invalidateMailAccountDirectory();
      clearSessionQueryCache(false, false);
    }
    previousIdentity.current = nextIdentity;
  }, [desktopMode, session?.email, session?.isSuperAdmin]);

  useEffect(() => {
    if (!useRemoteAccount) return;
    let cancelled = false;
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
            integrationStatuses.reset();
            invalidateMailAccountDirectory();
            clearSessionQueryCache(true, true);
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
    async function bootstrapAndVerify() {
      if (desktopMode) {
        try {
          const boot = await desktopPlatform.bootstrapState();
          if (cancelled) return;
          if (boot.activeServer) {
            setActiveDesktopServer(boot.activeServer);
          }
          if (boot.activeAccount) {
            const [srv, mail] = boot.activeAccount;
            const restored = await desktopPlatform.restoreSession(srv, mail);
            if (!restored) {
              setSessionPending(false);
              return;
            }
          } else {
            setSessionPending(false);
            return;
          }
        } catch {
          if (!cancelled) setSessionPending(false);
          return;
        }
      }
      verifySession();
    }
    void bootstrapAndVerify();
    const unsubscribe = subscribeAccountSessionRejected(verifySession);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
      sessionCheck.current?.abort();
      sessionCheck.current = null;
    };
  }, [desktopMode, useRemoteAccount]);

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
          const next = (useRemoteAccount
            ? await signInToAccountApi(email, password)
            : await signIn(email, password)) as AccountSession | null;
          if (!next) return false;
          if (desktopMode) {
            const serverUrl = getActiveDesktopServer();
            if (serverUrl) {
              await desktopPlatform.completeSignIn(serverUrl, next.email, true);
            }
          }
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
          isSuperAdmin={useRemoteAccount && session.isSuperAdmin === true}
          onSignOut={async (): Promise<void> => {
            if (useRemoteAccount) {
              try { await revokeAccountSession(); } catch (error: unknown) { if (getErrorStatus(error) !== 401) return; }
            }
            if (desktopMode) {
              await desktopPlatform.signOut(getActiveDesktopServer(), session.email).catch(() => {});
            }
            sessionCheck.current?.abort();
            sessionCheck.current = null;
            signOut();
            resume.current = null;
            integrationStatuses.reset();
            invalidateMailAccountDirectory();
            clearSessionQueryCache(true, true);
            setSession(null);
            replaceRoute(signInPath);
          }}
        />
      </Suspense>
    </QueryClientProvider>
  );
}
