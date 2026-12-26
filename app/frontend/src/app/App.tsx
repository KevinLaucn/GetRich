import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef, lazy, createContext, useContext, type ReactNode } from 'react';
import { Sparkles } from 'lucide-react';
import { useTheme } from 'next-themes';
import { Skeleton } from '@/components/ui/skeleton';
import { useToolsSettings } from '@/features/tools/useToolsSettings';
import { useVaultwardenOrigin } from '@/services/integrations/vaultwarden-capability';
import { AppShell } from '@/components/blocks/app-shell/components/app-shell';
import { NotificationHost, notify } from '@/components/common/notifications';
import { OptionalFeatureBoundary } from '@/components/common/OptionalFeatureBoundary';
import { Tooltip } from '@base-ui/react/tooltip';
import { setDateTimePreferences } from '@/lib/datetime';
import { RecordContactPanel } from '@/features/records/RecordContactPanel';
import {
  ContextPanel,
  ContextPanelProvider,
  RightContextToolbar,
  type ContextToolDefinition,
} from '@/components/common/context-panel';
import { useWorkbenchAssistant } from '@/features/assistant/useWorkbenchAssistant';
import { WorkspacePage } from '@/pages/WorkspacePage';
import { quotes } from '@/services/demo-records';
import { readCRM, crmStorageKey } from '@/features/crm/crm-browser-store';
import { availableNav, views, isWorkspaceRoute, type WorkspaceRoute } from '@/config/navigation';
import { useSocialInbox } from '@/features/chat/useSocialInbox';
import { defaultWorkspaceFont } from '@/config/workspace-fonts';
import { contactDetailPath, workspacePaths } from '@/config/page-paths';
import { normalizeDataSource, usesExampleData, usesLiveData } from '@/config/data-source';
import { formatCacheScopeKey, getActiveCacheScopeKey, getMemoryCacheScope, setActiveCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';
import { navigateTo, readPath } from '@/lib/browser-navigation';
import { resolveCrmMode, searchCrmRecords } from '@/services/crm';
import { workspaceBindings } from '@/lib/shortcuts/bindings';
import { listenForShortcuts, matchShortcut } from '@/lib/shortcuts/events';
import { enterOpenMenuOnArrow, enterOpenModalOnTab, hasOpenKeyboardLayer } from '@/lib/focus/modalTabEntry';
import { WorkspaceShortcuts } from './WorkspaceShortcuts';
import { readLocalProfile, saveLocalProfile } from '@/services/auth/local-profile';
import { useAccountMailPreferences } from '@/features/mail/useAccountMailPreferences';
import { MailSyncProvider, useMailSendQueue, useWatchMailSyncAccounts, type SyncAccountEntry } from '@/features/mail/MailSyncProvider';
import { useQuietHours } from './useQuietHours';
import { useMailNotifications } from '@/features/mail/useMailNotifications';
import { useIntegrationHealthAlerts } from '@/features/integrations/useIntegrationHealthAlerts';
import { canUseMailEndpoint, readMailAccounts } from '@/services/integrations/mail';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { usesAccountApi, usesWebAccountApi } from '@/services/auth/account-session';

// Each boundary is conditional on using the feature, not just on reaching the workbench.
const WorkbenchAssistantContent = lazy(() => import('@/features/assistant/WorkbenchAssistant')
  .then(({ WorkbenchAssistantContent }) => ({ default: WorkbenchAssistantContent })));
const GlobalSearch = lazy(() => import('@/features/search/GlobalSearch')
  .then(({ GlobalSearch }) => ({ default: GlobalSearch })));
const RecordDetails = lazy(() => import('@/features/records/RecordDetails')
  .then(({ RecordDetails }) => ({ default: RecordDetails })));
const DesktopUpdateDialog = lazy(() => import('@/features/desktop/DesktopUpdateDialog')
  .then(({ DesktopUpdateDialog }) => ({ default: DesktopUpdateDialog })));
const DesktopUpdateFooterButton = lazy(() => import('@/features/desktop/DesktopUpdateDialog')
  .then(({ DesktopUpdateFooterButton }) => ({ default: DesktopUpdateFooterButton })));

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

function ActivateAssistantQueries({ activate }: { activate: () => void }) {
  useEffect(() => activate(), [activate]);
  return null;
}

// Keep the assistant hook alive across panel visibility/navigation, but only the
// panel consumes its high-frequency streamed model. Updating the provider does
// not recreate its passed-in workspace children or global tool descriptors.
type AssistantModel = ReturnType<typeof useWorkbenchAssistant>;
const AssistantModelContext = createContext<AssistantModel | null>(null);
function AssistantModelProvider({route,example,account,enabled,children}:{
  route:WorkspaceRoute;example:boolean;account:string|null;enabled:boolean;children:ReactNode;
}) {
  const model=useWorkbenchAssistant(route,example,account,enabled);
  return <AssistantModelContext.Provider value={model}>{children}</AssistantModelContext.Provider>;
}
function AssistantPanelModel({available,openAlert}:{
  available:boolean;openAlert:Parameters<typeof WorkbenchAssistantContent>[0]['openAlert'];
}) {
  const model=useContext(AssistantModelContext);
  return model?<WorkbenchAssistantContent model={model} available={available} openAlert={openAlert}/>:null;
}

function AuthenticatedWorkspace({ route, accountEmail, isSuperAdmin, onSignOut: endSession }: AppProps) {
  const vaultEnabled = Boolean(useVaultwardenOrigin());
  const sendQueue = useMailSendQueue();
  function onSignOut(): Promise<void> | void {
    if (sendQueue.hasPending()) {
      notify.warning({ id: 'mail-send-before-sign-out', source: 'mail', title: '还有邮件正在等待或发送，请完成后再退出。' });
      return;
    }
    return endSession();
  }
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
    if (!liveMode || !canUseMailEndpoint()) {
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
      void readMailAccounts(controller.signal)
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
    usesAccountApi ? accountMailPreferences.update(patch) : updateProfile(patch);
  useMailNotifications(
    usesLiveData(profile) && canUseMailEndpoint() && accountMailPreferences.ready,
    profile,
  );
  useIntegrationHealthAlerts({ active: usesLiveData(profile) && usesAccountApi, isSuperAdmin, accountEmail });
  const cacheServerOrigin = isDesktopRuntime() ? getActiveDesktopServer() || 'desktop' : window.location.origin;
  const cacheDataSource = normalizeDataSource(profile.dataSource);
  const cacheScope = useMemo(
    () => ({ serverOrigin: cacheServerOrigin, accountEmail, dataSource: cacheDataSource }),
    [accountEmail, cacheDataSource, cacheServerOrigin],
  );
  const toolsSettings = useToolsSettings(cacheDataSource === 'live' && getActiveCacheScopeKey() === formatCacheScopeKey(cacheScope));
  const toolsEnabled = getActiveCacheScopeKey() === formatCacheScopeKey(cacheScope) && cacheDataSource === 'live' && toolsSettings.data?.effectiveEnabled === true && !toolsSettings.isError;
  useLayoutEffect(() => {
    setActiveCacheScope(cacheScope);
    const updateNotificationScope = () => notify.setScope(getMemoryCacheScope());
    updateNotificationScope();
    return subscribeCacheScope(updateNotificationScope);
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
  // Native HTTP does not yet support the assistant's SSE streaming transport.
  const liveAiAccount = usesLiveData(profile) && usesWebAccountApi ? accountEmail : null;
  const [openedAssistantFor, setOpenedAssistantFor] = useState<string | null>(null);
  const activateAssistant = useCallback(() => {
    if (liveAiAccount) setOpenedAssistantFor(liveAiAccount);
  }, [liveAiAccount]);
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
    route === 'chat' && usesLiveData(profile) && usesAccountApi && isSuperAdmin
      ? formatCacheScopeKey(cacheScope)
      : null,
  );
  const visibleTabs = route === 'chat' ? ['网站消息'] : views[route];
  const selectedTab = selections[route];
  const tab = selectedTab && visibleTabs.includes(selectedTab) ? selectedTab : visibleTabs[0];
  const selectTab = (view: string): void => setSelections((prev) => ({ ...prev, [route]: view }));
  const crmLookup = useRef<AbortController | null>(null);
  useEffect(() => () => crmLookup.current?.abort(), [cacheScope]);
  const go = (requestedPage: string, record?: WorkspaceRecord | null): void => {
    crmLookup.current?.abort();
    const page: WorkspaceRoute = isWorkspaceRoute(requestedPage) && (requestedPage !== 'vault' || vaultEnabled) && (requestedPage !== 'tools' || toolsEnabled) ? requestedPage : 'home';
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
  const crmMode = resolveCrmMode(profile);
  const localCrmKey = crmStorageKey(profile, accountEmail);
  const openAlert = ({ page, id }: AlertTarget): void => {
    if (page !== 'contacts') {
      go(page, visibleQuotes.find((record) => record.id === id));
      return;
    }
    const openMatch = (record: WorkspaceRecord | undefined): void => {
      if (record) {
        go(page, record);
      } else {
        notify.warning({ title: '客户记录不存在或已不可访问。' });
      }
    };
    crmLookup.current?.abort();
    if (crmMode !== 'live') {
      const snapshot = readCRM(localCrmKey);
      openMatch(snapshot.contacts.find((record) => record.id === id) ??
        snapshot.companies.find((record) => record.id === id));
      return;
    }
    const controller = new AbortController();
    const path = readPath();
    crmLookup.current = controller;
    void searchCrmRecords(id, controller.signal).then((result) => {
      if (controller.signal.aborted || readPath() !== path) return;
      // This is an exact navigation target, never a fuzzy match.
      openMatch(result.items.find((record) => record.id === id));
    }, () => {
      if (!controller.signal.aborted && readPath() === path) {
        notify.error({ title: '未能打开客户记录，请重试。' });
      }
    });
  };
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
          <>
            <ActivateAssistantQueries activate={activateAssistant} />
            <OptionalFeatureBoundary label="招财 AI"
              fallback={<Skeleton className="m-3 h-10" aria-label="正在加载招财 AI" aria-busy="true" />}>
              <AssistantPanelModel
                available={example || Boolean(liveAiAccount)}
                openAlert={(target) => {
                  if ('id' in target && target.id) {
                    openAlertRef.current({ id: target.id, page: target.page });
                  }
                }}
              />
            </OptionalFeatureBoundary>
          </>
        ),
      },
    ],
    [activateAssistant, example, liveAiAccount],
  );
  return (
    <Tooltip.Provider delay={150}>
      <AssistantModelProvider route={route} example={example} account={liveAiAccount} enabled={Boolean(liveAiAccount && openedAssistantFor === liveAiAccount)}>
      <ContextPanelProvider moduleId={route} globalTools={globalContextTools} scopeKey={formatCacheScopeKey(cacheScope)}>
      {hasContactPanel && <RecordContactPanel route={route} source={activeContact} />}
      <div className="reui-app">
        <AppShell
          active={route}
          vaultEnabled={vaultEnabled}
          toolsEnabled={toolsEnabled}
          onActiveChange={go}
          onSearch={() => setSearch(true)}
          onSettings={() => go('settings')}
          onShortcuts={() => setShortcutsOpen(true)}
          renderFooterAction={isDesktopRuntime() ? (className: string) => (
            <OptionalFeatureBoundary label="桌面更新">
              <DesktopUpdateFooterButton className={className} />
            </OptionalFeatureBoundary>
          ) : undefined}
          accountEmail={accountEmail}
          operatorProfile={profile}
          onSignOut={onSignOut}
          toolbar={null}
          assistant={
            <>
              <ContextPanel />
              <RightContextToolbar />
            </>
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
      <WorkspaceShortcuts
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
        readOnlyMail={usesLiveData(profile)}
      />
      {search && (
        <OptionalFeatureBoundary label="全局搜索" onFailure={() => setSearch(false)}>
          <GlobalSearch
            records={[
              ...availableNav(vaultEnabled, toolsEnabled).map(([page, name]) => ({ name, page })),
              ...visibleQuotes.map((x) => ({ ...x, page: 'quotes' as const })),
            ]}
            crmScope={crmMode === 'live' ? formatCacheScopeKey(cacheScope) : null}
            localCrmKey={crmMode === 'live' ? null : localCrmKey}
            go={(requestedPage, record) => go(requestedPage, record as WorkspaceRecord | undefined)}
            close={() => setSearch(false)}
          />
        </OptionalFeatureBoundary>
      )}
      {detail && (
        <OptionalFeatureBoundary label="记录详情" onFailure={() => setDetail(null)}>
          <RecordDetails detail={{ ...detail, status: detail.status ?? '' }} close={() => setDetail(null)} />
        </OptionalFeatureBoundary>
      )}
      {isDesktopRuntime() && (
        <OptionalFeatureBoundary label="桌面更新"><DesktopUpdateDialog /></OptionalFeatureBoundary>
      )}
    </div>
      </ContextPanelProvider>
      </AssistantModelProvider>
    </Tooltip.Provider>
  );
}
