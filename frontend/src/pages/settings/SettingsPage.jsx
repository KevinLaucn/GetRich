import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';
import { WorkspaceNavigation } from '@/components/common/WorkspaceNavigation';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import {
  WorkspaceSplit,
  WorkspaceSplitMain,
  WorkspaceSplitSidebar,
} from '@/components/common/WorkspaceSplit';
import { Intro } from '@/components/common/Intro';
import { Button } from '@/components/ui/button';
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { workspacePaths } from '@/config/page-paths';
import { navigateTo, readPath, subscribeToPath } from '@/lib/browser-navigation';
import { AccountSettings } from './sections/AccountSettings';
import { ConnectionsSettings } from './sections/ConnectionsSettings';
import { SecuritySettings } from './sections/SecuritySettings';
import { NotificationSettings } from './sections/NotificationSettings';
import { CRMSettings } from './sections/CRMSettings';
import { DataSourceSettings } from './sections/DataSourceSettings';
import { LabelSettings } from './sections/LabelSettings';
import {
  defaultSettingsSection,
  filterSettingsGroups,
  settingsSectionFromPath,
  settingsSectionPath,
  settingsSections,
} from './settings-sections';

const descriptions = {
  security: '查看登录验证与管理当前会话。',
  notifications: '调整当前浏览器的未读提示。',
  mail: '管理邮件功能和写信偏好。',
  chat: '聊天渠道、小部件与回复偏好。',
  shipping: '管理物流服务连接。',
  connections: '查看邮件、电商、物流和独立站的服务连接。',
};

const paneClass = 'workspace-pane-inset workspace-split-scroll workspace-scroll-no-gutter';
const integrationSections = new Set(['shipping', 'connections']);

export function SettingsPage({
  assistant,
  setAssistant,
  accountEmail,
  onSignOut,
  profile,
  updateProfile,
}) {
  const path = useSyncExternalStore(subscribeToPath, readPath);
  const routedSection = settingsSectionFromPath(path);
  const section = routedSection ?? defaultSettingsSection;
  const activePane = routedSection ? 'main' : 'sidebar';
  const [query, setQuery] = useState('');
  const back = useRef(null);
  const search = useRef(null);
  const focusAfterNavigation = useRef(null);
  useEffect(() => {
    if (focusAfterNavigation.current !== path) return;
    focusAfterNavigation.current = null;
    const target = (routedSection ? back : search).current;
    if (target?.offsetWidth) target.focus({ preventScroll: true });
  }, [path, routedSection]);
  const active = settingsSections.find(({ id }) => id === section);
  const showIntegrations = integrationSections.has(section);
  const rows = filterSettingsGroups(query).flatMap(({ title, sections }) =>
    sections.map((item, index) => ({
      ...item,
      compact: true,
      before: index === 0 ? <small className="mt-3 px-2 pt-1 pb-1">{title}</small> : null,
    })),
  );
  const navigate = (nextPath) => {
    if (nextPath === path) return;
    // Only move focus for navigation initiated here, not refresh or browser history.
    focusAfterNavigation.current = nextPath;
    navigateTo(nextPath);
  };
  const select = (id) => navigate(settingsSectionPath(id));
  return (
    <WorkspaceSplit sheetEdges="start end" narrow="switch" activePane={activePane}>
      <WorkspaceSplitSidebar className="workspace-split-scroll" aria-label="设置侧栏">
        <WorkspaceSearch
          ref={search}
          className="workspace-split-search shrink-0"
          placeholder="搜索设置…"
          aria-label="搜索设置"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && rows.length === 1) {
              select(rows[0].id);
            }
          }}
        />
        {rows.length ? (
          <WorkspaceNavigation label="设置分类" rows={rows} current={section} onSelect={select} />
        ) : (
          <small className="px-2 py-4" role="status">
            没有找到匹配的设置
          </small>
        )}
      </WorkspaceSplitSidebar>
      <WorkspaceSplitMain aria-label={active.name}>
        <div className={`${paneClass} workspace-reading-width`}>
          <Button
            ref={back}
            type="button"
            variant="ghost"
            size="sm"
            className="mb-2"
            data-workspace-back
            onClick={() => navigate(workspacePaths.settings)}
          >
            <ArrowLeft aria-hidden="true" /> 返回设置目录
          </Button>
          <Intro label={active.name} desc={descriptions[section]} />
          {section === 'account' ? (
            <AccountSettings
              key={accountEmail}
              email={accountEmail}
              profile={profile}
              updateProfile={updateProfile}
              assistant={assistant}
              setAssistant={setAssistant}
            />
          ) : section === 'security' ? (
            <SecuritySettings email={accountEmail} onSignOut={onSignOut} />
          ) : section === 'notifications' ? (
            <NotificationSettings {...{ profile, updateProfile }} />
          ) : section === 'data-source' ? (
            <DataSourceSettings {...{ profile, updateProfile }} />
          ) : section === 'labels' ? (
            <LabelSettings profile={profile} />
          ) : section === 'crm' ? (
            <CRMSettings profile={profile} accountEmail={accountEmail} />
          ) : showIntegrations ? (
            <ConnectionsSettings section={section} />
          ) : (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>暂无可配置项目</EmptyTitle>
              </EmptyHeader>
            </Empty>
          )}
        </div>
      </WorkspaceSplitMain>
    </WorkspaceSplit>
  );
}
