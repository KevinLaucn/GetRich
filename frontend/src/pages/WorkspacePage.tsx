import type { ComponentType, Dispatch, SetStateAction } from 'react';
import type { WorkspaceRoute } from '@/config/navigation';
import type { AccountMailPreferencesState, LocalProfile, WorkspaceRecord } from '@/app/App';
import { HomePage } from './dashboard/HomePage';
import { QuotesPage } from './quotes/QuotesPage';
import { ContactsPage } from './contacts/ContactsPage';
import { MailPage } from './mail/MailPage';
import { ChatPage } from './chat/ChatPage';
import { SettingsPage } from './settings/SettingsPage';
import { normalizeDataSource } from '@/config/data-source';

export interface WorkspacePageProps {
  route: WorkspaceRoute;
  tab: string;
  selectTab: (view: string) => void;
  go: (requestedPage: string, record?: WorkspaceRecord | null) => void;
  assistant: boolean;
  setAssistant: Dispatch<SetStateAction<boolean>>;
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

const splitRoutes = new Set<WorkspaceRoute>(['mail', 'chat', 'settings', 'contacts', 'quotes']);

export function WorkspacePage(props: WorkspacePageProps) {
  const { route } = props;
  const pages: Record<WorkspaceRoute, ComponentType<WorkspacePageProps>> = {
    home: HomePage,
    quotes: QuotesPage,
    contacts: ContactsPage,
    mail: MailPage,
    chat: ChatPage,
    settings: SettingsPage,
  };
  const Page = pages[route] ?? HomePage;
  return (
    <div
      className={`business-content workspace-content-width ${splitRoutes.has(route) ? 'split-workspace-surface' : ''}`}
      key={route + ':' + normalizeDataSource(props.profile?.dataSource)}
    >
      <Page {...props} />
    </div>
  );
}
