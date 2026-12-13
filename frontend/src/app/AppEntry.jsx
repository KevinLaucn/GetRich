import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { SignInPage } from '@/pages/sign-in/SignInPage';
import { readDemoSession, signIn, signOut } from '@/services/auth/demo-session';
import { readLocalProfile } from '@/services/auth/local-profile';
import { isWorkspaceRoute, routeFromPath } from '@/config/navigation';
import { isSettingsSubpath, signInPath, workspacePaths } from '@/config/page-paths';
import { movedSettingsPath, settingsSectionFromPath } from '@/pages/settings/settings-sections';
import { navigateTo, readPath, subscribeToPath } from '@/lib/browser-navigation';
import { App } from './App';

const isWorkspacePath = (path) =>
  Object.values(workspacePaths).includes(path) || settingsSectionFromPath(path) !== null;
const landingPath = (email) => {
  const { landing } = readLocalProfile(email);
  return landing !== 'settings' && isWorkspaceRoute(landing)
    ? workspacePaths[landing]
    : workspacePaths.home;
};
const replaceRoute = (path) => navigateTo(path, { replace: true });

export function AppEntry() {
  const [session, setSession] = useState(readDemoSession);
  const path = useSyncExternalStore(subscribeToPath, readPath);
  const resume = useRef(null);

  useLayoutEffect(() => {
    const moved = movedSettingsPath(path);
    if (!session && path !== signInPath) {
      if (moved || isWorkspacePath(path)) resume.current = (moved ?? path) + location.search;
      replaceRoute(signInPath);
    } else if (session && moved) {
      replaceRoute(moved + location.search);
    } else if (session && !isWorkspacePath(path)) {
      const fallback = isSettingsSubpath(path) ? workspacePaths.settings : workspacePaths.home;
      replaceRoute(path === '/' || path === signInPath ? landingPath(session.email) : fallback);
    }
  }, [path, session]);

  if (!session) {
    return (
      <SignInPage
        authenticate={async (email, password) => {
          const next = await signIn(email, password);
          if (!next) return false;
          setSession(next);
          replaceRoute(resume.current ?? landingPath(next.email));
          resume.current = null;
          return true;
        }}
      />
    );
  }

  return (
    <App
      key={session.email}
      route={routeFromPath(path)}
      accountEmail={session.email}
      onSignOut={() => {
        signOut();
        resume.current = null;
        setSession(null);
        replaceRoute(signInPath);
      }}
    />
  );
}
