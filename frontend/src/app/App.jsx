import { useState, useEffect, useCallback, useLayoutEffect, useRef } from 'react';
import { useTheme } from 'next-themes';
import { PanelRightOpen } from 'lucide-react';
import { AppShell } from '@/components/blocks/app-shell-31/components/app-shell';
import { Button } from '@/components/ui/button';
import { WorkbenchAssistant } from '@/features/assistant/WorkbenchAssistant';
import { useWorkbenchAssistant } from '@/features/assistant/useWorkbenchAssistant';
import { WorkspacePage } from '@/pages/WorkspacePage';
import { GlobalSearch } from '@/features/search/GlobalSearch';
import { RecordDetails } from '@/features/records/RecordDetails';
import { quotes } from '@/services/demo-records';
import { useCRM } from '@/hooks/useCRM';
import { crmRows, crmStorageKey } from '@/services/crm-browser-store';
import { nav, views, isWorkspaceRoute } from '@/config/navigation';
import { defaultWorkspaceFont } from '@/config/workspace-fonts';
import { workspacePaths } from '@/config/page-paths';
import { normalizeDataSource, usesExampleData, usesLiveData } from '@/config/data-source';
import { navigateTo } from '@/lib/browser-navigation';
import { workspaceBindings } from '@/lib/shortcuts/bindings';
import { listenForShortcuts, matchShortcut } from '@/lib/shortcuts/events';
import { enterOpenMenuOnArrow, enterOpenModalOnTab, hasOpenKeyboardLayer } from '@/lib/focus/modalTabEntry';
import { WorkspaceShortcuts } from './WorkspaceShortcuts';
import { readLocalProfile, saveLocalProfile } from '@/services/auth/local-profile';
import { useAccountMailPreferences } from '@/features/mail/useAccountMailPreferences';
import { useMailSendQueue } from '@/features/mail/MailSyncProvider';
import { toast } from 'sonner';
import { useQuietHours } from './useQuietHours';
import { useWatchMailSyncAccounts } from '@/features/mail/MailSyncProvider';
import { useMailNotifications } from '@/features/mail/useMailNotifications';
import { useIntegrationHealthAlerts } from '@/features/integrations/useIntegrationHealthAlerts';
import { canUseLocalNylasEndpoint } from '@/services/integrations/nylas';
import { usesLocalAccountApi } from '@/services/auth/account-session';

const noLiveMailboxes = [];
// Match the shell's xl breakpoint: narrower windows can open the same assistant as a Sheet.
const dockedAssistantQuery = '(min-width: 64rem)';
const dbNotificationKeys = [
  'mailNotificationsEnabled',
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

export function App({ route, accountEmail, isSuperAdmin, onSignOut: endSession }) {
  const sendQueue = useMailSendQueue();
  function onSignOut() {
    if (sendQueue.hasPending()) {
      toast.warning('还有邮件正在等待或发送，请完成后再退出。', { id: 'mail-send-before-sign-out' });
      return;
    }
    return endSession();
  }
  const [selections, setSelections] = useState({});
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme ?? 'light';
  const [localProfile, setLocalProfile] = useState(() => readLocalProfile(accountEmail));
  const accountMailPreferences = useAccountMailPreferences(accountEmail);
  const profile = accountMailPreferences.ready
    ? {
        ...localProfile,
        ...Object.fromEntries(dbNotificationKeys.flatMap((key) => {
          const value = accountMailPreferences.preferences[key];
          return value === undefined ? [] : [[key, value]];
        })),
      }
    : localProfile;
  useWatchMailSyncAccounts(usesLiveData(profile) ? undefined : noLiveMailboxes);
  const example = usesExampleData(profile);
  const crm = useCRM(crmStorageKey(profile, accountEmail));
  const customers = [...crmRows(crm, 'contact'), ...crmRows(crm, 'company')];
  const visibleQuotes = example ? quotes : [];
  const suppressUnreadHints = useQuietHours(profile);
  const lastProfile = useRef(localProfile);
  const updateProfile = (patch) => {
    const next = { ...lastProfile.current, ...patch };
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
  const updateNotificationPreferences = (patch) =>
    usesLocalAccountApi ? accountMailPreferences.update(patch) : updateProfile(patch);
  useMailNotifications(
    usesLiveData(profile) && canUseLocalNylasEndpoint() && accountMailPreferences.ready,
    profile,
  );
  useIntegrationHealthAlerts({ active: usesLiveData(profile) && usesLocalAccountApi, isSuperAdmin, accountEmail });
  useLayoutEffect(() => {
    if (profile.font !== defaultWorkspaceFont) document.documentElement.dataset.workspaceFont = profile.font;
    return () => delete document.documentElement.dataset.workspaceFont;
  }, [profile.font]);
  const [desktopAssistant, setDesktopAssistant] = useState(
      () => matchMedia(dockedAssistantQuery).matches,
    ),
    [assistantOverride, setAssistant] = useState(null),
    [search, setSearch] = useState(false),
    [detail, setDetail] = useState(null);
  const assistant = assistantOverride ?? desktopAssistant;
  const toggleAssistant = setAssistant;
  const assistantModel = useWorkbenchAssistant(route, example);
  useEffect(() => {
    if (route === 'home') assistantModel.setView('chat');
  }, [route]);
  const [contactsByRoute, setContactsByRoute] = useState({});
  const activeContact = contactsByRoute[route];
  const mailDetailId = route === 'mail' ? activeContact?.id : undefined;
  useEffect(() => {
    if (route !== 'mail') return;
    const preferred = mailDetailId ? 'contact' : 'chat';
    if (assistantModel.view !== preferred) assistantModel.setView(preferred);
  }, [route, mailDetailId]);
  const onContactChange = useCallback(
    (contact) => {
      setContactsByRoute((previous) =>
        previous[route] === contact ? previous : { ...previous, [route]: contact },
      );
    },
    [route],
  );
  useEffect(() => {
    const mq = matchMedia(dockedAssistantQuery);
    const onChange = (e) => {
      setDesktopAssistant(e.matches);
      setAssistant(null);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [focusId, setFocusId] = useState(null);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(
    () =>
      listenForShortcuts(window, (event) => {
        if (hasOpenKeyboardLayer()) return;
        const action = matchShortcut(event, workspaceBindings);
        if (!action) return;
        event.preventDefault();
        if (action === 'help') setShortcutsOpen(true);
        if (action === 'search') setSearch((open) => !open);
      }),
    [],
  );
  // Modals do not autofocus; only a deliberate Tab enters the top modal.
  useEffect(() => listenForShortcuts(document, (event) => {
    enterOpenModalOnTab(event);
    enterOpenMenuOnArrow(event);
  }, { capture: true }), []);
  const visibleTabs = views[route];
  const tab = visibleTabs.includes(selections[route]) ? selections[route] : visibleTabs[0];
  const selectTab = (view) => setSelections((prev) => ({ ...prev, [route]: view }));
  const go = (requestedPage, record) => {
    const page = isWorkspaceRoute(requestedPage) ? requestedPage : 'home';
    setSearch(false);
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
    ...visibleQuotes.map((x) => ({ ...x, page: 'quotes' })),
    ...customers.map((x) => ({ ...x, page: 'contacts' })),
  ];
  const d = [...visibleQuotes, ...customers];
  const openAlert = (alert) =>
    go(
      alert.page,
      d.find((x) => x.id === alert.id),
    );
  return (
    <div className="reui-app">
      <AppShell
        active={route}
        onActiveChange={go}
        tabs={visibleTabs.map((label) => ({ id: label, label }))}
        balancedTabCount={
          route === 'mail' || route === 'chat'
            ? Math.max(views.mail.length, views.chat.length)
            : undefined
        }
        value={tab}
        onValueChange={selectTab}
        onSearch={() => setSearch(true)}
        onSettings={() => go('settings')}
        renderFooterAction={(className) => (
          <WorkspaceShortcuts
            className={className}
            open={shortcutsOpen}
            onOpenChange={setShortcutsOpen}
            readOnlyMail={usesLiveData(profile)}
          />
        )}
        accountEmail={accountEmail}
        operatorProfile={profile}
        onSignOut={onSignOut}
        toolbar={
          !assistant && (
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              className="absolute right-6 top-6 z-10 max-lg:right-18"
              aria-expanded={false}
              aria-label="打开招财 AI"
              title="打开招财 AI"
              onClick={() => toggleAssistant(true)}
            >
              <PanelRightOpen aria-hidden="true" />
            </Button>
          )
        }
        assistant={
          <WorkbenchAssistant
            open={assistant}
            setOpen={toggleAssistant}
            desktop={desktopAssistant}
            model={assistantModel}
            available={example}
            contact={detail ?? activeContact}
            openAlert={(alert) => {
              openAlert(alert);
              if (!desktopAssistant) toggleAssistant(false);
            }}
          />
        }
      >
        <WorkspacePage
          {...{
            route,
            tab,
            selectTab,
            go,
            assistant,
            setAssistant,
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
          }}
          onFocusHandled={setFocusId}
          open={(record) => {
            setDetail(record);
            onContactChange(record);
          }}
        />
      </AppShell>
      {search && (
        <GlobalSearch records={all} go={go} close={() => setSearch(false)} />
      )}
      {detail && <RecordDetails detail={detail} close={() => setDetail(null)} />}
    </div>
  );
}
