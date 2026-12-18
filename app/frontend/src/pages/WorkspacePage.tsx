import { lazy, Suspense, type ComponentType, type Dispatch, type SetStateAction } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import type { WorkspaceRoute } from '@/config/navigation';
import type { AccountMailPreferencesState, LocalProfile, WorkspaceRecord } from '@/app/App';
import { normalizeDataSource } from '@/config/data-source';
import type { SocialInboxState } from '@/features/chat/useSocialInbox';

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
  open: (record: WorkspaceRecord) => void;
}

const pages: Record<WorkspaceRoute, ComponentType<WorkspacePageProps>> = {
  home: lazy(() => import('./dashboard/HomePage').then(({ HomePage }) => ({ default: HomePage }))),
  quotes: lazy(() =>
    import('./quotes/QuotesPage').then(({ QuotesPage }) => ({ default: QuotesPage })),
  ),
  contacts: lazy(() =>
    import('./contacts/ContactsPage').then(({ ContactsPage }) => ({ default: ContactsPage })),
  ),
  tasks: lazy(() =>
    import('./tasks/TasksPage').then(({ TasksPage }) => ({ default: TasksPage })),
  ),
  mail: lazy(() => import('./mail/MailPage').then(({ MailPage }) => ({ default: MailPage }))),
  chat: lazy(() => import('./chat/ChatPage').then(({ ChatPage }) => ({ default: ChatPage }))),
  settings: lazy(() =>
    import('./settings/SettingsPage').then(({ SettingsPage }) => ({ default: SettingsPage })),
  ),
};
const splitRoutes = new Set<WorkspaceRoute>(['mail', 'chat', 'settings', 'contacts', 'tasks', 'quotes']);

export function WorkspacePage(props: WorkspacePageProps) {
  const { route } = props;
  const Page = pages[route] ?? pages.home;
  return (
    <div
      className={`business-content workspace-content-width ${splitRoutes.has(route) ? 'split-workspace-surface' : ''}`}
      key={route + ':' + normalizeDataSource(props.profile?.dataSource)}
    >
      <Suspense
        fallback={
          <Skeleton
            className="m-4 h-8 w-36 motion-reduce:animate-none"
            aria-label="正在加载页面"
            aria-busy="true"
          />
        }
      >
        <Page {...props} />
      </Suspense>
    </div>
  );
}
