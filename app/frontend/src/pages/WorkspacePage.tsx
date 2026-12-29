import { lazy, Suspense, useSyncExternalStore, type ComponentType, type Dispatch, type SetStateAction } from 'react';
import { WorkspaceRouteBoundary } from '@/components/common/WorkspaceRouteBoundary';
import { ToolsWorkspace, type WorkspaceTools } from './ToolsWorkspace';
import { PageLoading } from '@/components/ui/spinner';
import type { WorkspaceRoute } from '@/config/navigation';
import type { AccountMailPreferencesState, LocalProfile, WorkspaceRecord } from '@/app/App';
import { normalizeDataSource } from '@/config/data-source';
import type { SocialInboxState } from '@/hooks/useSocialInbox';
import { readLocation, subscribeToPath } from '@/lib/browser-navigation';
import {
  contactDetailFromPath,
  normalizeContactDetailTab,
  type ContactDetailTab,
} from '@/config/page-paths';

export interface WorkspacePageProps {
  route: WorkspaceRoute;
  tab: string;
  socialInbox: SocialInboxState;
  selectTab: (view: string) => void;
  go: (requestedPage: string, record?: WorkspaceRecord | null) => void;
  accountEmail: string;
  isSuperAdmin: boolean;
  onSignOut: () => Promise<void> | void;
  profile: LocalProfile;
  accountMailPreferences: AccountMailPreferencesState;
  suppressUnreadHints: boolean;
  updateProfile: (patch: Partial<LocalProfile>) => boolean;
  updateNotificationPreferences: (patch: Partial<LocalProfile>) => Promise<boolean> | boolean;
  focusId: string | null;
  onFocusHandled: Dispatch<SetStateAction<string | null>>;
  onContactChange: (contact: WorkspaceRecord | null) => void;
}

const pages: Record<Exclude<WorkspaceRoute, 'tools'>, ComponentType<WorkspacePageProps>> = {
  home: lazy(() => import('./dashboard/HomePage').then(({ HomePage }) => ({ default: HomePage }))),
  contacts: lazy(() =>
    import('./contacts/ContactsPage').then(({ ContactsPage }) => ({ default: ContactsPage })),
  ),
  tasks: lazy(() =>
    import('./tasks/TasksPage').then(({ TasksPage }) => ({ default: TasksPage })),
  ),
  mail: lazy(() => import('./mail/MailPage').then(({ MailPage }) => ({ default: MailPage }))),
  chat: lazy(() => import('./chat/ChatPage').then(({ ChatPage }) => ({ default: ChatPage }))),
  vault: lazy(() => import('./vault/VaultPage').then(({ VaultPage }) => ({ default: VaultPage }))),
  settings: lazy(() =>
    import('./settings/SettingsPage').then(({ SettingsPage }) => ({ default: SettingsPage })),
  ),
};
const ContactDetailPage = lazy(() =>
  import('./contacts/ContactDetailPage').then(({ ContactDetailPage }) => ({
    default: ContactDetailPage,
  })),
);
const splitRoutes = new Set<WorkspaceRoute>(['mail', 'chat', 'settings', 'contacts', 'tasks', 'vault']);

export function WorkspacePage({ tools, ...props }: WorkspacePageProps & { tools: WorkspaceTools }) {
  const { route } = props;
  const locationHref = useSyncExternalStore(subscribeToPath, readLocation);
  const [pathname, rawSearch = ''] = locationHref.split('?');
  const contactMatch =
    route === 'contacts'
      ? (contactDetailFromPath(pathname) as { kind: 'contact' | 'company'; id: string } | null)
      : null;
  const detailTab = normalizeContactDetailTab(
    new URLSearchParams(rawSearch).get('tab'),
  ) as ContactDetailTab;
  const isSplit = splitRoutes.has(route) && !contactMatch;
  const Page = route === 'tools' ? null : pages[route] ?? pages.home;
  const resetKey =
    route === 'tools'
      ? pathname
      : `${route}:${props.tab}:${contactMatch ? contactMatch.kind + ':' + contactMatch.id : ''}`;
  return (
    <div
      className={`business-content workspace-content-width ${isSplit ? 'split-workspace-surface' : ''}`}
    >
      <WorkspaceRouteBoundary
        key={normalizeDataSource(props.profile?.dataSource)}
        resetKey={resetKey}
        label="页面"
      >
        <Suspense fallback={<PageLoading />}>
          {contactMatch ? (
            <ContactDetailPage
              canChat={props.isSuperAdmin}
              kind={contactMatch.kind}
              id={contactMatch.id}
              tab={detailTab}
              accountEmail={props.accountEmail}
              profile={props.profile}
              onContactChange={props.onContactChange}
            />
          ) : Page ? (
            <Page {...props} />
          ) : (
            <ToolsWorkspace pathname={pathname} tools={tools} />
          )}
        </Suspense>
      </WorkspaceRouteBoundary>
    </div>
  );
}
