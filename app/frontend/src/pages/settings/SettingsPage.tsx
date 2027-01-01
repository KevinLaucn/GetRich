import { lazy, Suspense, useState, useSyncExternalStore, type ChangeEvent, type KeyboardEvent } from 'react';
import type { AccountMailPreferencesState, LocalProfile } from '@/app/App';
import { ArrowLeft, Sparkles, Webhook } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { usesAccountApi } from '@/services/auth/account-session';
import { WorkspaceRouteBoundary } from '@/components/common/WorkspaceRouteBoundary';
import { WorkspaceNavigation } from '@/components/common/WorkspaceNavigation';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import {
  WorkspaceSplit,
  WorkspaceSplitMain,
  WorkspaceSplitSidebar,
} from '@/components/common/WorkspaceSplit';
import { Button } from '@/components/ui/button';
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { workspacePaths } from '@/config/page-paths';
import { normalizeDataSource } from '@/config/data-source';
import { navigateTo, readPath, subscribeToPath } from '@/lib/browser-navigation';
import { SettingsGroup, SettingsRow } from './components/SettingsGroup';
import { AccountSettings } from './sections/AccountSettings';
import { SecuritySettings } from './sections/SecuritySettings';
import { DataSourceSettings } from './sections/DataSourceSettings';
import {
  defaultSettingsSection,
  filterSettingsGroups,
  integrationSettingsPath,
  settingsSectionFromPath,
  settingsSectionPath,
  settingsSections,
} from './settings-sections';

// Keep the lightweight local landing page with the directory. Other sections
// own their dependency graph and are requested only when their route renders.
const ChannelSettings = lazy(() => import('./sections/ChannelSettings').then(({ ChannelSettings }) => ({ default: ChannelSettings })));
const ConnectionsSettings = lazy(() => import('./sections/ConnectionsSettings').then(({ ConnectionsSettings }) => ({ default: ConnectionsSettings })));
const FeaturesSettings = lazy(() => import('./sections/FeaturesSettings').then(({ FeaturesSettings }) => ({ default: FeaturesSettings })));
const NotificationSettings = lazy(() => import('./sections/NotificationSettings').then(({ NotificationSettings }) => ({ default: NotificationSettings })));
const CRMSettings = lazy(() => import('./sections/CRMSettings').then(({ CRMSettings }) => ({ default: CRMSettings })));
const DesktopSettings = lazy(() => import('./sections/DesktopSettings').then(({ DesktopSettings }) => ({ default: DesktopSettings })));
const LabelSettings = lazy(() => import('./sections/LabelSettings').then(({ LabelSettings }) => ({ default: LabelSettings })));
const MailboxSettings = lazy(() => import('./sections/MailboxSettings').then(({ MailboxSettings }) => ({ default: MailboxSettings })));
const SystemStatusSettings = lazy(() => import('./sections/SystemStatusSettings').then(({ SystemStatusSettings }) => ({ default: SystemStatusSettings })));
const DebugSettings = lazy(() => import('./sections/DebugSettings').then(({ DebugSettings }) => ({ default: DebugSettings })));

const descriptions: Record<string, string | undefined> = {
  chat: '管理渠道接入、账号授权和启用状态。',
  shipping: '管理物流服务连接。',
  connections: '查看电商、物流、独立站和社媒的服务连接。',
};

const paneClass = 'workspace-pane-inset workspace-split-scroll workspace-scroll-no-gutter';
const integrationSections = new Set(['shipping', 'connections']);

function WebhookSettings({ live, isSuperAdmin }: { live: boolean; isSuperAdmin: boolean }) {
  const canConfigure = live && isSuperAdmin && usesAccountApi;
  return (
    <SettingsGroup id="webhook-endpoints" title="Webhook" icon={Webhook}>
      <SettingsRow
        title="Gmail Pub/Sub 通知"
        description={canConfigure
          ? '邮箱推送的 Pub/Sub 主题、回调地址和开关在 Gmail 集成中管理。'
          : live ? '请联系管理员配置 Gmail 集成。' : '切换到真实数据后可配置。'}
      >
        {canConfigure && (
          <Button variant="outline" size="sm" nativeButton={false}
            render={<a href={integrationSettingsPath('gmail')} onClick={(event) => {
              event.preventDefault();
              navigateTo(integrationSettingsPath('gmail'));
            }} />}>
            配置 Gmail 通知
          </Button>
        )}
      </SettingsRow>
      <SettingsRow title="自定义 Webhook">
        <Badge variant="outline">未接入</Badge>
      </SettingsRow>
    </SettingsGroup>
  );
}

const aiSettingLabels = ['默认模型', '默认回复语言', '回复详细程度', '默认系统指令', '业务知识库', '上下文访问权限'];

function AISettings() {
  return (
    <SettingsGroup id="ai-preferences" title="招财偏好" icon={Sparkles}>
      {aiSettingLabels.map((title) => (
        <SettingsRow key={title} title={title}>
          <Badge variant="outline">未接入</Badge>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

export interface SettingsPageProps {
  accountEmail: string;
  isSuperAdmin: boolean;
  onSignOut: () => Promise<void> | void;
  profile: LocalProfile;
  updateProfile: (patch: Partial<LocalProfile>) => boolean;
  updateNotificationPreferences: (patch: Partial<LocalProfile>) => Promise<boolean> | boolean;
  accountMailPreferences: AccountMailPreferencesState;
}

export function SettingsPage({
  accountEmail,
  isSuperAdmin,
  onSignOut,
  profile,
  updateProfile,
  updateNotificationPreferences,
  accountMailPreferences,
}: SettingsPageProps) {
  const path = useSyncExternalStore(subscribeToPath, readPath);
  const routedSection = settingsSectionFromPath(path);
  const section = routedSection ?? defaultSettingsSection;
  const activePane = routedSection ? 'main' : 'sidebar';
  const [compact, setCompact] = useState<boolean | null>(null);
  const [query, setQuery] = useState<string>('');
  const active = settingsSections.find(({ id }) => id === section) ?? settingsSections[0];
  const showIntegrations = integrationSections.has(section);
  const rows = filterSettingsGroups(query).flatMap(({ title, sections }) =>
    sections.map((item, index) => ({
      ...item,
      compact: true,
      before: index === 0 ? <small className="mt-3 px-2 pt-1 pb-1">{title}</small> : null,
    })),
  );
  const navigate = (nextPath: string): void => {
    if (nextPath === path) return;
    navigateTo(nextPath);
  };
  const select = (id: string): void => navigate(settingsSectionPath(id));
  return (
    <WorkspaceSplit sheetEdges="start end" narrow="switch" activePane={activePane} onCompactChange={setCompact}>
      <WorkspaceSplitSidebar className="workspace-split-scroll" aria-label="设置侧栏">
        <WorkspaceSearch
          appearance="surface"
          className="shrink-0"
          placeholder="搜索设置…"
          aria-label="搜索设置"
          value={query}
          onChange={(event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value)}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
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
        <div className={paneClass}>
          <div className="workspace-content-width" data-content-width="settings">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mb-2"
              data-workspace-back
              onClick={() => navigate(workspacePaths.settings)}
            >
              <ArrowLeft aria-hidden="true" /> 返回设置目录
            </Button>
            <header className="intro">
              <div>
                <h1>{active.name}</h1>
                {descriptions[section] && <p>{descriptions[section]}</p>}
              </div>
            </header>
            {(routedSection || compact === false) && (
              <WorkspaceRouteBoundary resetKey={section+':'+normalizeDataSource(profile?.dataSource)} label={active.name}>
              <Suspense fallback={
                <div className="space-y-4" aria-label="正在加载此项设置" aria-busy="true">
                  <Skeleton className="h-10 w-full motion-reduce:animate-none" aria-hidden="true" />
                  <Skeleton className="h-10 w-full motion-reduce:animate-none" aria-hidden="true" />
                  <Skeleton className="h-10 w-full motion-reduce:animate-none" aria-hidden="true" />
                </div>
              }>
                {section === 'account' ? (
                  <AccountSettings
                    key={accountEmail}
                    email={accountEmail}
                    profile={profile}
                    updateProfile={updateProfile}
                  />
                ) : section === 'security' ? (
                  <SecuritySettings email={accountEmail} onSignOut={onSignOut} />
                ) : section === 'notifications' ? (
                  <NotificationSettings
                    {...{ profile, updateNotificationPreferences, accountMailPreferences }}
                  />
                ) : section === 'data-source' ? (
                  <DataSourceSettings {...{ profile, updateProfile }} />
                ) : section === 'features' ? (
                  <FeaturesSettings live={normalizeDataSource(profile?.dataSource) === 'live'} />
                ) : section === 'labels' ? (
                  <LabelSettings profile={profile} />
                ) : section === 'crm' ? (
                  <CRMSettings profile={profile} accountEmail={accountEmail} />
                ) : section === 'mail' ? (
                  <MailboxSettings
                    key={normalizeDataSource(profile?.dataSource)}
                    dataSource={normalizeDataSource(profile?.dataSource)}
                    mailPreferences={accountMailPreferences}
                    isSuperAdmin={isSuperAdmin}
                  />
                ) : section === 'chat' ? (
                  <ChannelSettings
                    live={normalizeDataSource(profile?.dataSource) === 'live'}
                    isSuperAdmin={isSuperAdmin}
                  />
                ) : section === 'ai' ? (
                  <AISettings />
                ) : section === 'webhook' ? (
                  <WebhookSettings
                    live={normalizeDataSource(profile?.dataSource) === 'live'}
                    isSuperAdmin={isSuperAdmin}
                  />
                ) : section === 'system' ? (
                  <SystemStatusSettings
                    live={normalizeDataSource(profile?.dataSource) === 'live'}
                    isSuperAdmin={isSuperAdmin}
                  />
                ) : section === 'debug' ? (
                  <DebugSettings
                    live={normalizeDataSource(profile?.dataSource) === 'live'}
                    isSuperAdmin={isSuperAdmin}
                  />
                ) : section.startsWith('desktop-') ? (
                  <DesktopSettings section={section} accountEmail={accountEmail} />
                ) : showIntegrations ? (
                  <ConnectionsSettings
                    section={section}
                    isSuperAdmin={isSuperAdmin}
                    dataSource={normalizeDataSource(profile?.dataSource)}
                  />
                ) : (
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>暂无可配置项目</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
                )}
              </Suspense>
              </WorkspaceRouteBoundary>
            )}
          </div>
        </div>
      </WorkspaceSplitMain>
    </WorkspaceSplit>
  );
}
