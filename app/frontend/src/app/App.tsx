import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { Sparkles } from 'lucide-react';
import { useTheme } from 'next-themes';
import { AppShell } from '@/components/blocks/app-shell-31/components/app-shell';
import { NotificationHost, notify } from '@/components/common/notifications';
import { Tooltip } from '@base-ui/react/tooltip';
import { setDateTimePreferences } from '@/lib/datetime';
import { RecordContactPanel } from '@/features/records/RecordContactPanel';
import {
  ContextPanel,
  ContextPanelProvider,
  RightContextToolbar,
  type ContextToolDefinition,
} from '@/components/common/context-panel';
import { WorkbenchAssistantContent } from '@/features/assistant/WorkbenchAssistant';
import { useWorkbenchAssistant } from '@/features/assistant/useWorkbenchAssistant';
import { WorkspacePage } from '@/pages/WorkspacePage';
import { GlobalSearch } from '@/features/search/GlobalSearch';
import { RecordDetails } from '@/features/records/RecordDetails';
import { quotes } from '@/services/demo-records';
import { useCRM } from '@/features/crm/useCRM';
import { crmRows, crmStorageKey } from '@/features/crm/crm-browser-store';
import { nav, views, isWorkspaceRoute, type WorkspaceRoute } from '@/config/navigation';
import { useSocialInbox } from '@/features/chat/useSocialInbox';
import { defaultWorkspaceFont } from '@/config/workspace-fonts';
import { contactDetailPath, workspacePaths } from '@/config/page-paths';
import { normalizeDataSource, usesExampleData, usesLiveData } from '@/config/data-source';
import { formatCacheScopeKey, setActiveCacheScope } from '@/lib/query-client';
import { getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';
import { navigateTo } from '@/lib/browser-navigation';
import { workspaceBindings } from '@/lib/shortcuts/bindings';
import { listenForShortcuts, matchShortcut } from '@/lib/shortcuts/events';
import { enterOpenMenuOnArrow, enterOpenModalOnTab, hasOpenKeyboardLayer } from '@/lib/focus/modalTabEntry';
import {
  DesktopUpdateDialog,
  DesktopUpdateFooterButton,
} from '@/features/desktop/DesktopUpdateDialog';
import { WorkspaceShortcuts } from './WorkspaceShortcuts';
import { readLocalProfile, saveLocalProfile } from '@/services/auth/local-profile';
import { useAccountMailPreferences } from '@/features/mail/useAccountMailPreferences';
import { MailSyncProvider, useMailSendQueue, useWatchMailSyncAccounts, type SyncAccountEntry } from '@/features/mail/MailSyncProvider';
import { useQuietHours } from './useQuietHours';
import { useMailNotifications } from '@/features/mail/useMailNotifications';
import { useIntegrationHealthAlerts } from '@/features/integrations/useIntegrationHealthAlerts';
import { canUseNylasEndpoint, readNylasMailAccounts } from '@/services/integrations/nylas';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { usesLocalAccountApi } from '@/services/auth/account-session';

export interface WorkspaceRecord {
  id: string;
  name?: string;
  title?: string;
  email?: string;
  status?: string;
  page?: WorkspaceRoute;
  [key: string]: unknown;
}

export interface LocalProfile {
  fullName: string;
  avatar: string;
  timeZone: string;
  font: string;
  landing: string;
  browserNotificationsEnabled: boolean;
  dataSource: string;
  quietHoursEnabled: boolean;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  mailRemoteImagesEnabled?: boolean;
  mailRemoteImagesMode?: string;
  mailOpenTrackingEnabled?: boolean;
  mailBlockTrackersEnabled?: boolean;
  mailNotificationsEnabled?: boolean;
  chatNotificationsEnabled?: boolean;
  taskNotificationsEnabled?: boolean;
  mailNotificationScope?: string;
  mailNotificationPreview?: boolean;
  mailNotificationSound?: boolean;
  mailDefaultSendAccount?: string;
  mailDefaultReplyMode?: string;
  mailUndoSendSeconds?: number;
  mailAutoArchiveOnSend?: boolean;
  mailBlockedSenders?: readonly { email?: string; name?: string }[];
  [key: string]: unknown;
}

export interface AccountMailPreferencesState {
  ready: boolean;
  preferences: Record<string, unknown>;
  update: (patch: Partial<LocalProfile>) => Promise<boolean> | boolean;
  [key: string]: unknown;
}

interface AlertTarget {
  id: string;
  page: string;
}

export interface AppProps {
  route: WorkspaceRoute;
  accountEmail: string;
  isSuperAdmin: boolean;
  onSignOut: () => Promise<void> | void;
}

const noLiveMailboxes: never[] = [];
const dbNotificationKeys: readonly string[] = [
  'mailNotificationsEnabled',
  'chatNotificationsEnabled',
  'taskNotificationsEnabled',
  'mailNotificationScope',
  'mailNotificationPreview',
  'mailNotificationSound',
  'quietHoursEnabled',
  'quietHoursStart',
  'quietHoursEnd',
  'browserNotificationsEnabled',
  'mailDefaultSendAccount',
  'mailDefaultReplyMode',
  'mailUndoSendSeconds',
  'mailAutoArchiveOnSend',
];

export function App(props: AppProps) {
  return (
    <MailSyncProvider>
      <AuthenticatedWorkspace {...props} />
    </MailSyncProvider>
  );
}

function AuthenticatedWorkspace({ route, accountEmail, isSuperAdmin, onSignOut: endSession }: AppProps) {
  const sendQueue = useMailSendQueue();
  function onSignOut(): Promise<void> | void {
    if (sendQueue.hasPending()) {
      notify.warning({ id: 'mail-send-before-sign-out', source: 'mail', title: '还有邮件正在等待或发送，请完成后再退出。' });
      return;
    }
    return endSession();
  }
  useEffect(() => {
    notify.setScope(accountEmail || '');
  }, [accountEmail]);
  const [selections, setSelections] = useState<Partial<Record<WorkspaceRoute, string>>>({});
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme ?? 'light';
  const [localProfile, setLocalProfile] = useState<LocalProfile>(() =>
    readLocalProfile(accountEmail) as LocalProfile,
  );
  const accountMailPreferences = useAccountMailPreferences(
    accountEmail,
  ) as AccountMailPreferencesState;
  const profile: LocalProfile = accountMailPreferences.ready
    ? {
        ...localProfile,
        ...Object.fromEntries(
          dbNotificationKeys.flatMap((key) => {
            const value = accountMailPreferences.preferences[key];
            return value === undefined ? [] : [[key, value]];
          }),
        ),
      }
    : localProfile;
  const [liveMailboxes, setLiveMailboxes] = useState<SyncAccountEntry[]>(noLiveMailboxes);
  const liveMode = usesLiveData(profile);
  useEffect(() => {
    if (!liveMode || !canUseNylasEndpoint()) {
      setLiveMailboxes(noLiveMailboxes);
      return;
    }
    const controller = new AbortController();
    let timer: number | undefined;
    let inFlight = false;
    let lastLoadedAt = 0;
    let lastSignature = '';

    const loadAccounts = (force = false) => {
      if (inFlight || controller.signal.aborted) return;
      if (!force && lastLoadedAt > 0 && Date.now() - lastLoadedAt < 15_000) return;
      window.clearTimeout(timer);
      inFlight = true;
      void readNylasMailAccounts(controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          lastLoadedAt = Date.now();
          const next = (res.accounts ?? []).map((item) => ({ id: item.id, email: item.email }));
          const signature = next.map((item) => `${item.id}:${item.email}`).join('|');
          if (signature !== lastSignature) {
            lastSignature = signature;
            setLiveMailboxes(next.length > 0 ? next : noLiveMailboxes);
          }
          if (next.length === 0) {
            timer = window.setTimeout(() => loadAccounts(true), 15_000);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            timer = window.setTimeout(() => loadAccounts(true), 15_000);
          }
        })
        .finally(() => {
          inFlight = false;
        });
    };

    const resume = () => {
      if (document.visibilityState === 'visible') loadAccounts(false);
    };
    const unsubscribeIntegrations = integrationStatuses.subscribe(() => {
      if (document.visibilityState === 'visible') loadAccounts(true);
    });
    document.addEventListener('visibilitychange', resume);
    loadAccounts(true);
    return () => {
      unsubscribeIntegrations();
      document.removeEventListener('visibilitychange', resume);
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [liveMode, accountEmail]);
  const suppressUnreadHints = useQuietHours(profile);
  useWatchMailSyncAccounts(liveMode ? liveMailboxes : noLiveMailboxes, suppressUnreadHints);
  const example = usesExampleData(profile);
  const crm = useCRM(crmStorageKey(profile, accountEmail), profile, accountEmail);
  const customers = useMemo<WorkspaceRecord[]>(() => [
    ...(crmRows(crm, 'contact') as WorkspaceRecord[]),
    ...(crmRows(crm, 'company') as WorkspaceRecord[]),
  ], [crm]);
  const visibleQuotes: WorkspaceRecord[] = example ? (quotes as unknown as WorkspaceRecord[]) : [];
  const lastProfile = useRef<LocalProfile>(localProfile);
  const updateProfile = (patch: Partial<LocalProfile>): boolean => {
    const next: LocalProfile = { ...lastProfile.current, ...patch };
    if (!saveLocalProfile(accountEmail, next)) return false;
    if (
      normalizeDataSource(lastProfile.current.dataSource) !== normalizeDataSource(next.dataSource)
    ) {
      setContactsByRoute({});
      setDetail(null);
      setSearch(false);
      setFocusId(null);
    }
    lastProfile.current = next;
    setLocalProfile(next);
    return true;
  };
  const updateNotificationPreferences = (patch: Partial<LocalProfile>): Promise<boolean> | boolean =>
    usesLocalAccountApi ? accountMailPreferences.update(patch) : updateProfile(patch);
  useMailNotifications(
    usesLiveData(profile) && canUseNylasEndpoint() && accountMailPreferences.ready,
    profile,
  );
  useIntegrationHealthAlerts({ active: usesLiveData(profile) && usesLocalAccountApi, isSuperAdmin, accountEmail });
  const cacheServerOrigin = isDesktopRuntime() ? getActiveDesktopServer() || 'desktop' : window.location.origin;
  const cacheDataSource = normalizeDataSource(profile.dataSource);
  const cacheScope = useMemo(
    () => ({ serverOrigin: cacheServerOrigin, accountEmail, dataSource: cacheDataSource }),
    [accountEmail, cacheDataSource, cacheServerOrigin],
  );
  useLayoutEffect(() => {
    setActiveCacheScope(cacheScope);
  }, [cacheScope]);
  useLayoutEffect(() => {
    setDateTimePreferences({
      timeZone: profile.timeZone || 'device',
      timeFormat: profile.timeFormat === '12h' ? '12h' : '24h',
      locale: profile.locale === 'en-US' ? 'en-US' : 'zh-CN',
    });
  }, [profile.locale, profile.timeFormat, profile.timeZone]);
  useLayoutEffect(() => {
    if (profile.font !== defaultWorkspaceFont) document.documentElement.dataset.workspaceFont = profile.font;
    return () => {
      delete document.documentElement.dataset.workspaceFont;
    };
  }, [profile.font]);
  const [search, setSearch] = useState<boolean>(false);
  const [detail, setDetail] = useState<WorkspaceRecord | null>(null);
  const liveAiAccount = usesLiveData(profile) && usesLocalAccountApi ? accountEmail : null;
  const assistantModel = useWorkbenchAssistant(route, example, liveAiAccount);
  const [contactsByRoute, setContactsByRoute] = useState<
    Partial<Record<WorkspaceRoute, WorkspaceRecord | null>>
  >({});
  const activeContact = contactsByRoute[route] ?? null;
  const hasContactPanel = route === 'mail' || route === 'chat';
  const onContactChange = useCallback(
    (contact: WorkspaceRecord | null) => {
      setContactsByRoute((previous) =>
        previous[route] === contact ? previous : { ...previous, [route]: contact },
      );
    },
    [route],
  );
  const [shortcutsOpen, setShortcutsOpen] = useState<boolean>(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(
    () =>
      listenForShortcuts(
        window,
        (event: KeyboardEvent) => {
          if (hasOpenKeyboardLayer()) return;
          const action = matchShortcut(event, workspaceBindings, undefined);
          if (!action) return;
          event.preventDefault();
          if (action === 'help') setShortcutsOpen(true);
          if (action === 'search') setSearch((open) => !open);
        },
        undefined,
      ),
    [],
  );
  // Modals do not autofocus; only a deliberate Tab enters the top modal.
  useEffect(
    () =>
      listenForShortcuts(
        document,
        (event: KeyboardEvent) => {
          enterOpenModalOnTab(event);
          enterOpenMenuOnArrow(event);
        },
        { capture: true },
      ),
    [],
  );
  const socialInbox = useSocialInbox(
    route === 'chat' && usesLiveData(profile) && usesLocalAccountApi && isSuperAdmin
      ? formatCacheScopeKey(cacheScope)
      : null,
  );
  const visibleTabs = route === 'chat' ? ['网站消息'] : views[route];
  const selectedTab = selections[route];
  const tab = selectedTab && visibleTabs.includes(selectedTab) ? selectedTab : visibleTabs[0];
  const selectTab = (view: string): void => setSelections((prev) => ({ ...prev, [route]: view }));
  const go = (requestedPage: string, record?: WorkspaceRecord | null): void => {
    const page: WorkspaceRoute = isWorkspaceRoute(requestedPage) ? requestedPage : 'home';
    setSearch(false);
    if (page === 'contacts' && record?.id) {
      const kind = record.type === 'company' ? 'company' : 'contact';
      navigateTo(contactDetailPath(record.id, 'overview', kind));
      setDetail(null);
      return;
    }
    if (page !== route || location.pathname !== workspacePaths[page]) {
      navigateTo(workspacePaths[page]);
    }
    if (record) {
      setSelections((x) => ({ ...x, [page]: views[page][0] }));
      setFocusId(record.id);
      setDetail(page === 'contacts' ? null : record);
    } else {
      setFocusId(null);
      setDetail(null);
    }
  };
  const all = [
    ...nav.map(([page, name]) => ({ name, page })),
    ...visibleQuotes.map((x) => ({ ...x, page: 'quotes' as const })),
    ...customers.map((x) => ({ ...x, page: 'contacts' as const })),
  ];
  const d: WorkspaceRecord[] = [...visibleQuotes, ...customers];
  const openAlert = (alert: AlertTarget): void =>
    go(
      alert.page,
      d.find((x) => x.id === alert.id),
    );
  const openAlertRef = useRef(openAlert);
  openAlertRef.current = openAlert;
  const globalContextTools = useMemo<readonly ContextToolDefinition[]>(
    () => [
      {
        id: 'assistant',
        label: '招财 AI',
        icon: Sparkles,
        placement: 'top',
        render: () => (
          <WorkbenchAssistantContent
            model={assistantModel}
            available={example || Boolean(liveAiAccount)}
            openAlert={(target) => {
              if ('id' in target && target.id) {
                openAlertRef.current({ id: target.id, page: target.page });
              }
            }}
          />
        ),
      },
    ],
    [assistantModel, example],
  );
  return (
    <Tooltip.Provider delay={150}>
      <ContextPanelProvider moduleId={route} globalTools={globalContextTools}>
      {hasContactPanel && <RecordContactPanel route={route} source={activeContact} />}
      <div className="reui-app">
        <AppShell
          active={route}
          onActiveChange={go}
          tabs={visibleTabs.map((label) => ({ id: label, label }))}
          value={tab}
          onValueChange={selectTab}
          onSearch={() => setSearch(true)}
          onSettings={() => go('settings')}
          renderFooterAction={(className: string) => (
            <>
              <DesktopUpdateFooterButton className={className} />
              <WorkspaceShortcuts
                className={className}
                open={shortcutsOpen}
                onOpenChange={setShortcutsOpen}
                readOnlyMail={usesLiveData(profile)}
              />
            </>
          )}
          accountEmail={accountEmail}
          operatorProfile={profile}
          onSignOut={onSignOut}
          toolbar={null}
          assistant={
            <div className="-ml-2 flex min-h-0 shrink-0 items-stretch">
              <ContextPanel />
              <RightContextToolbar />
            </div>
          }
        >
        <WorkspacePage
          {...{
            route,
            tab,
            selectTab,
            go,
            accountEmail,
            isSuperAdmin,
            onSignOut,
            profile,
            accountMailPreferences,
            suppressUnreadHints,
            updateProfile,
            updateNotificationPreferences,
            focusId,
            onContactChange,
            socialInbox,
          }}
          onFocusHandled={setFocusId}
          open={(record: WorkspaceRecord) => {
            setDetail(record);
            onContactChange(record);
          }}
        />
      </AppShell>
      <NotificationHost />
      {search && (
        <GlobalSearch
          records={all}
          go={(requestedPage, record) => go(requestedPage, record as WorkspaceRecord | undefined)}
          close={() => setSearch(false)}
        />
      )}
      {detail && <RecordDetails detail={{ ...detail, status: detail.status ?? '' }} close={() => setDetail(null)} />}
      <DesktopUpdateDialog />
    </div>
      </ContextPanelProvider>
    </Tooltip.Provider>
  );
}
