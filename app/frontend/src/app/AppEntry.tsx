import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react';
import type { AppProps } from './App';
import { ReuiGlyph } from '@/components/blocks/app-shell/components/reui-mark';
import { QueryClientProvider } from '@tanstack/react-query';
import { WorkspaceRouteBoundary } from '@/components/common/WorkspaceRouteBoundary';
import { PageLoading } from '@/components/ui/spinner';
import { SignInPage } from '@/pages/sign-in/SignInPage';
import { readDemoSession, signIn, signOut } from '@/services/auth/demo-session';
import {
  readAccountSession,
  revokeAccountSession,
  signInToAccountApi,
  usesAccountApi,
} from '@/services/auth/account-session';
import { normalizeDataSource } from '@/config/data-source';
import { readLocalProfile } from '@/services/auth/local-profile';
import { VaultwardenOriginContext, VaultwardenOwnerContext, VaultwardenChangeEvent, VAULTWARDEN_CHANGED, VAULTWARDEN_SESSION_CLEAR, VAULTWARDEN_PEER_KEY } from '@/services/integrations/vaultwarden-capability';
import { isWorkspaceRoute, routeFromPath } from '@/config/navigation';
import {
  contactDetailFromPath,
  isSettingsSubpath,
  isToolPath,
  mailThreadIdFromPath,
  signInPath,
  toolPaths,
  workspacePaths,
  workspaceRoot,
  workspaceRedirectPath,
} from '@/config/page-paths';
import { movedSettingsPath, settingsSectionFromPath } from '@/pages/settings/settings-sections';
import { navigateTo, readPath, subscribeToPath } from '@/lib/browser-navigation';
import { resetSessionRuntimes } from '@/lib/session-runtime-reset';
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
  type DesktopBootstrapState,
} from '@/lib/platform';

const loadWorkspace = () => import('./App').then(({ App }) => ({ default: App }));
const App = lazy(loadWorkspace);

const workspaceLoading = <PageLoading fullScreen label="正在加载工作台" />;
const desktopLoading = (
  <PageLoading fullScreen label="正在启动搞钱办">
    <ReuiGlyph className="size-14" />
  </PageLoading>
);

interface AccountSession {
  email: string;
  isSuperAdmin?: boolean;
  vaultwardenOrigin?: string | null;
}

function getErrorStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

const isWorkspacePath = (path: string): boolean =>
  (Object.values(workspacePaths) as readonly string[]).includes(path) ||
  isToolPath(path) ||
  settingsSectionFromPath(path) !== null ||
  Boolean(mailThreadIdFromPath(path)) ||
  Boolean(contactDetailFromPath(path));
const landingPath = (email: string): string => {
  const { landing } = readLocalProfile(email) as { landing?: string };
  return landing &&
    landing !== 'settings' &&
    landing !== 'tools' &&
    isWorkspaceRoute(landing)
    ? workspacePaths[landing]
    : workspacePaths.home;
};
const replaceRoute = (path: string): void => navigateTo(path, { replace: true });

export function AppEntry() {
  const desktopMode = isDesktopRuntime();
  const useRemoteAccount = usesAccountApi;
  const [session, setSession] = useState<AccountSession | null>(() =>
    useRemoteAccount ? null : (readDemoSession() as AccountSession | null),
  );
  const [sessionPending, setSessionPending] = useState<boolean>(useRemoteAccount);
  const [startup, setStartup] = useState<DesktopBootstrapState>();
  const [desktopShell, setDesktopShell] = useState<ComponentType<AppProps> | null>(null);
  const path = useSyncExternalStore(subscribeToPath, readPath);
  const sessionServerOrigin = desktopMode ? getActiveDesktopServer() || 'desktop' : window.location.origin;
  useEffect(() => {
    // On a direct workspace refresh, fetch the static shell concurrently with
    // session validation. Do not mount private pages or read account data until
    // the session has been verified.
    if (!desktopMode && useRemoteAccount && isWorkspacePath(path)) void loadWorkspace().catch(() => {
      // The lazy boundary owns the load error when an authenticated user enters.
    });
  }, [desktopMode, path, useRemoteAccount]);
  useEffect(() => {
    if (!desktopMode) return;
    // Load only the static shell in parallel with native restore. Keep the same
    // startup node until both are ready, even when the initial URL is "/".
    void loadWorkspace().then(
      ({ default: Shell }) => setDesktopShell(() => Shell),
      () => setDesktopShell(() => App), // Let the authenticated route boundary handle import errors.
    );
  }, [desktopMode]);
  const resume = useRef<string | null>(null);
  const sessionCheck = useRef<AbortController | null>(null);
  const previousIdentity = useRef<string | null>(null);
  const restoredDesktopIdentity = useRef<{ server: string; email: string } | null>(null);
  useLayoutEffect(() => subscribePeerSessionClear(() => {
    window.dispatchEvent(new Event(VAULTWARDEN_SESSION_CLEAR));
    // The sending tab has already cleared shared storage.
    resetSessionRuntimes({ clearPersisted: false });
  }), []);
  useLayoutEffect(() => {
    const serverOrigin = sessionServerOrigin;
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
      window.dispatchEvent(new Event(VAULTWARDEN_SESSION_CLEAR));
      resetSessionRuntimes();
      clearSessionQueryCache(false, false);
    }
    previousIdentity.current = nextIdentity;
  }, [sessionServerOrigin, session?.email, session?.isSuperAdmin]);

  useEffect(() => {
    if (!useRemoteAccount) return;
    let cancelled = false;
    let desktopTemporarilyUnavailable = false;
    let bootstrapped = !desktopMode;
    let verifyAgain = false;
    let requestedVault: string | null = null;
    function verifySession(recheckIfBusy = false) {
      if (cancelled || !bootstrapped) return;
      if (sessionCheck.current) {
        if (recheckIfBusy) verifyAgain = true;
        return;
      }
      const controller = new AbortController();
      sessionCheck.current = controller;
      readAccountSession(controller.signal).then(
        (account: AccountSession) => {
          if (controller.signal.aborted) return;
          const reconnect = desktopMode && desktopTemporarilyUnavailable;
          desktopTemporarilyUnavailable = false;
          setSession(account);
          if(requestedVault){
            const destination=requestedVault;requestedVault=null;
            if(account.vaultwardenOrigin?.replace(/\/$/,'')===destination){
              // Navigate only after the authoritative account response admits the capability.
              setTimeout(()=>{if(!cancelled&&readPath().startsWith(workspacePaths.settings))navigateTo(toolPaths.vault);},0);
            }else window.dispatchEvent(new Event(VAULTWARDEN_SESSION_CLEAR));
          }
          if (reconnect) {
            void appQueryClient.invalidateQueries();
            void desktopPlatform.triggerMailSync().catch(() => {});
          }
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if(requestedVault){requestedVault=null;window.dispatchEvent(new Event(VAULTWARDEN_SESSION_CLEAR));}
          const status = getErrorStatus(error);
          if (status === 401) {
            const identity = restoredDesktopIdentity.current;
            restoredDesktopIdentity.current = null;
            desktopTemporarilyUnavailable = false;
            if (desktopMode) {
              void desktopPlatform.signOut(identity?.server ?? getActiveDesktopServer(), identity?.email).catch(() => {});
            }
            signOut();
            resetSessionRuntimes();
            clearSessionQueryCache(true, true);
            setSession(null);
          } else if (desktopMode && (status === undefined || status === 429 || status >= 500)) {
            desktopTemporarilyUnavailable = true;
            const identity = restoredDesktopIdentity.current;
            // Only a previously authenticated native identity with a restored vault
            // credential may start in offline mode. Never grant admin access locally.
            if (identity) setSession((current) => current ?? { email: identity.email });
          }
        },
      ).finally(() => {
        if (sessionCheck.current !== controller) return;
        sessionCheck.current = null;
        setSessionPending(false);
        if (verifyAgain) {
          verifyAgain = false;
          verifySession();
        }
      });
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') verifySession(desktopMode);
    };
    const onDesktopResume = () => verifySession(true);
    const onDesktopOnline = () => {
      verifySession(true);
      void desktopPlatform.triggerMailSync().catch(() => {});
    };
    async function bootstrapAndVerify() {
      if (desktopMode) {
        try {
          const boot = await desktopPlatform.bootstrapState();
          if (cancelled) return;
          if (boot.activeServer) setActiveDesktopServer(boot.activeServer);
          setStartup(boot);
          if (boot.activeAccount) {
            const [server, email] = boot.activeAccount;
            const restored = await desktopPlatform.restoreSession(server, email);
            if (cancelled) return;
            if (!restored) {
              bootstrapped = true;
              setSessionPending(false);
              return;
            }
            restoredDesktopIdentity.current = { server, email };
            if (!navigator.onLine) {
              desktopTemporarilyUnavailable = true;
              setSession({ email });
              setSessionPending(false);
            }
          } else {
            bootstrapped = true;
            setSessionPending(false);
            return;
          }
        } catch {
          if (!cancelled) {
            bootstrapped = true;
            setSessionPending(false);
          }
          return;
        }
      }
      bootstrapped = true;
      verifySession();
    }
    void bootstrapAndVerify();
    const unsubscribe = subscribeAccountSessionRejected(() => verifySession());
    const onVaultChanged = (event: Event) => {
      requestedVault = event instanceof VaultwardenChangeEvent && event.openOrigin ? event.openOrigin.replace(/\/$/,'') : null;
      if(!requestedVault)window.dispatchEvent(new Event(VAULTWARDEN_SESSION_CLEAR));
      // Hide the old endpoint immediately; re-admit only the fresh verified capability.
      setSession(current => current ? { ...current, vaultwardenOrigin: null } : current);
      sessionCheck.current?.abort();
      sessionCheck.current = null;
      verifySession();
    };
    window.addEventListener(VAULTWARDEN_CHANGED, onVaultChanged);
    const onPeerVaultChange=(event:StorageEvent)=>{
      if(event.key===VAULTWARDEN_PEER_KEY&&event.newValue)onVaultChanged(new VaultwardenChangeEvent());
    };
    window.addEventListener('storage',onPeerVaultChange);

    document.addEventListener('visibilitychange', onVisible);
    if (desktopMode) {
      window.addEventListener('online', onDesktopOnline);
      window.addEventListener('focus', onDesktopResume);
    }
    return () => {
      cancelled = true;
      unsubscribe();
      window.removeEventListener(VAULTWARDEN_CHANGED, onVaultChanged);
      window.removeEventListener('storage',onPeerVaultChange);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onDesktopOnline);
      window.removeEventListener('focus', onDesktopResume);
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
    } else if (session && target === toolPaths.vault && !session.vaultwardenOrigin) {
      replaceRoute(workspacePaths.home);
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

  // Resolve landing preferences and legacy paths before mounting any workspace.
  if (desktopMode && (!session ? sessionPending : !desktopShell || !isWorkspacePath(path))) {
    return desktopLoading;
  }
  if (sessionPending && !session && path !== '/' && path !== signInPath) {
    return workspaceLoading;
  }

  if (!session) {
    return (
      <SignInPage
        startup={startup}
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
              restoredDesktopIdentity.current = { server: serverUrl, email: next.email };
            }
          }
          sessionCheck.current?.abort();
          sessionCheck.current = null;
          setStartup(undefined);
          setSessionPending(false);
          setSession(next);
          replaceRoute(resume.current ?? landingPath(next.email));
          resume.current = null;
          return true;
        }}
      />
    );
  }

  const Workspace = desktopShell ?? App;
  return (
    <VaultwardenOwnerContext.Provider value={sessionServerOrigin+'::'+session.email.toLowerCase()}>
    <VaultwardenOriginContext.Provider value={session.vaultwardenOrigin ?? null}>
    <QueryClientProvider client={appQueryClient}>
      <WorkspaceRouteBoundary resetKey={sessionServerOrigin+'::'+session.email.toLowerCase()} label="工作台">
      <Suspense fallback={desktopMode ? desktopLoading : workspaceLoading}>
        <Workspace
          startup={startup}
          key={sessionServerOrigin+'::'+session.email.toLowerCase()}
          route={path === toolPaths.vault && !session.vaultwardenOrigin ? 'home' : routeFromPath(path)}
          accountEmail={session.email}
          isSuperAdmin={useRemoteAccount && session.isSuperAdmin === true}
          onSignOut={async (): Promise<void> => {
            if (useRemoteAccount) {
              try { await revokeAccountSession(); } catch (error: unknown) { if (getErrorStatus(error) !== 401) return; }
            }
            if (desktopMode) {
              restoredDesktopIdentity.current = null;
              await desktopPlatform.signOut(getActiveDesktopServer(), session.email).catch(() => {});
              setStartup(undefined);
            }
            sessionCheck.current?.abort();
            sessionCheck.current = null;
            signOut();
            resume.current = null;
            resetSessionRuntimes();
            clearSessionQueryCache(true, true);
            setSession(null);
            replaceRoute(signInPath);
          }}
        />
      </Suspense>
      </WorkspaceRouteBoundary>
    </QueryClientProvider>
    </VaultwardenOriginContext.Provider>
    </VaultwardenOwnerContext.Provider>
  );
}
