import { useState, useEffect, useCallback, useLayoutEffect, useRef } from 'react';
import { useTheme } from 'next-themes';
import { PanelRightClose, PanelRightOpen } from 'lucide-react';
import { AppShell } from '@/components/blocks/app-shell-31/components/app-shell';
import { IconButton } from '@/components/common/IconButton';
import { WorkbenchAssistant } from '@/features/assistant/WorkbenchAssistant';
import { useWorkbenchAssistant } from '@/features/assistant/useWorkbenchAssistant';
import { WorkspacePage } from '@/pages/WorkspacePage';
import { GlobalSearch } from '@/features/search/GlobalSearch';
import { RecordDetails } from '@/features/records/RecordDetails';
import { quotes } from '@/services/commerce';
import { useCRM } from '@/hooks/useCRM';
import { crmRows, crmStorageKey } from '@/services/crm';
import { nav, views, isWorkspaceRoute } from '@/config/navigation';
import { workspacePaths } from '@/config/page-paths';
import { normalizeDataSource, usesExampleData } from '@/config/data-source';
import { navigateTo } from '@/lib/browser-navigation';
import { GLOBAL_SEARCH_KEY } from '@/config/shortcuts';
import { WorkspaceShortcuts } from './WorkspaceShortcuts';
import { save } from '@/lib/storage';
import { readLocalProfile, saveLocalProfile } from '@/services/auth/local-profile';
import { useQuietHours } from '@/hooks/useQuietHours';

export function App({ route, accountEmail, onSignOut }) {
  const [selections, setSelections] = useState({});
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme ?? 'light';
  const [profile, setProfile] = useState(() => readLocalProfile(accountEmail));
  const example = usesExampleData(profile);
  const crm = useCRM(crmStorageKey(profile, accountEmail));
  const customers = [...crmRows(crm, 'contact'), ...crmRows(crm, 'company')];
  const visibleQuotes = example ? quotes : [];
  const suppressUnreadHints = useQuietHours(profile);
  const lastProfile = useRef(profile);
  const updateProfile = (patch) => {
    const next = { ...lastProfile.current, ...patch };
    if (!saveLocalProfile(accountEmail, next)) return false;
    if (
      normalizeDataSource(lastProfile.current.dataSource) !== normalizeDataSource(next.dataSource)
    ) {
      setContactsByRoute({});
      setDetail(null);
      setSearch(false);
      setQs('');
      setFocusId(null);
    }
    lastProfile.current = next;
    setProfile(next);
    return true;
  };
  useLayoutEffect(() => {
    if (profile.font === 'system') document.documentElement.dataset.workspaceFont = 'system';
    else delete document.documentElement.dataset.workspaceFont;
    return () => delete document.documentElement.dataset.workspaceFont;
  }, [profile.font]);
  const [desktopAssistant, setDesktopAssistant] = useState(
      () => matchMedia('(min-width: 1200px)').matches,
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
    const mq = matchMedia('(min-width: 1200px)');
    const onChange = (e) => {
      setDesktopAssistant(e.matches);
      setAssistant(null);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const [qs, setQs] = useState(''),
    [focusId, setFocusId] = useState(null);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    save('theme', theme);
  }, [theme]);
  useEffect(() => {
    const f = (e) => {
      if (
        !e.defaultPrevented &&
        !e.isComposing &&
        !e.target?.closest?.('input, textarea, select, [contenteditable], [role="menu"]') &&
        !document.querySelector('[data-workspace-shortcuts][data-open]') &&
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === GLOBAL_SEARCH_KEY
      ) {
        e.preventDefault();
        setSearch((x) => !x);
      }
    };
    window.addEventListener('keydown', f);
    return () => window.removeEventListener('keydown', f);
  }, []);
  const visibleTabs = views[route];
  const tab = visibleTabs.includes(selections[route]) ? selections[route] : visibleTabs[0];
  const selectTab = (view) => setSelections((prev) => ({ ...prev, [route]: view }));
  const go = (requestedPage, record) => {
    const page = isWorkspaceRoute(requestedPage) ? requestedPage : 'home';
    setSearch(false);
    setQs('');
    if (page !== route || location.pathname !== workspacePaths[page]) {
      navigateTo(workspacePaths[page]);
    }
    if (record) {
      setSelections((x) => ({ ...x, [page]: views[page][0] }));
      setFocusId(record.id);
      setDetail(record);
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
  const searchResults = all
    .filter((x) =>
      [x.name, x.id, x.customer].join(' ').toLowerCase().includes(qs.trim().toLowerCase()),
    )
    .slice(0, 11);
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
        renderFooterAction={(className) => <WorkspaceShortcuts className={className} />}
        accountEmail={accountEmail}
        operatorProfile={profile}
        onSignOut={onSignOut}
        toolbar={
          <IconButton
            cls="absolute right-6 top-6 z-10 max-lg:right-18"
            icon={assistant ? PanelRightClose : PanelRightOpen}
            aria-expanded={assistant}
            aria-controls={assistant ? 'workspace-assistant' : undefined}
            label={assistant ? '收起掌柜助手' : '打开掌柜助手'}
            onClick={() => toggleAssistant(!assistant)}
          />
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
            onSignOut,
            profile,
            suppressUnreadHints,
            updateProfile,
            focusId,
            onContactChange,
          }}
          open={(record) => {
            setDetail(record);
            onContactChange(record);
          }}
        />
      </AppShell>
      {search && (
        <GlobalSearch {...{ qs, setQs, searchResults, go }} close={() => setSearch(false)} />
      )}
      {detail && <RecordDetails detail={detail} close={() => setDetail(null)} />}
    </div>
  );
}
