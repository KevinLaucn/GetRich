import { useState, useSyncExternalStore, type ChangeEvent, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react';
import type { AccountMailPreferencesState, LocalProfile } from '@/app/App';
import { ArrowLeft, Sparkles, Webhook } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { usesLocalAccountApi } from '@/services/auth/account-session';
import { WorkspaceNavigation } from '@/components/common/WorkspaceNavigation';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import {
  WorkspaceSplit,
  WorkspaceSplitMain,
  WorkspaceSplitSidebar,
} from '@/components/common/WorkspaceSplit';
import { Button } from '@/components/ui/button';
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { workspacePaths } from '@/config/page-paths';
import { normalizeDataSource } from '@/config/data-source';
import { navigateTo, readPath, subscribeToPath } from '@/lib/browser-navigation';
import { SettingsGroup, SettingsRow } from './components/SettingsGroup';
import { AccountSettings } from './sections/AccountSettings';
import { ChannelSettings } from './sections/ChannelSettings';
import { ConnectionsSettings } from './sections/ConnectionsSettings';
import { SecuritySettings } from './sections/SecuritySettings';
import { NotificationSettings } from './sections/NotificationSettings';
import { CRMSettings } from './sections/CRMSettings';
import { DataSourceSettings } from './sections/DataSourceSettings';
import { LabelSettings } from './sections/LabelSettings';
import { MailboxSettings } from './sections/MailboxSettings';
import {
  defaultSettingsSection,
  filterSettingsGroups,
  integrationSettingsPath,
  settingsSectionFromPath,
  settingsSectionPath,
  settingsSections,
} from './settings-sections';

const descriptions: Record<string, string | undefined> = {
  chat: '聊天渠道、小部件与回复偏好。',
  shipping: '管理物流服务连接。',
  connections: '查看电商、物流、独立站和社媒的服务连接。',
};

const paneClass = 'workspace-pane-inset workspace-split-scroll workspace-scroll-no-gutter';
const integrationSections = new Set(['shipping', 'connections']);

function WebhookSettings({ live, isSuperAdmin }: { live: boolean; isSuperAdmin: boolean }) {
  const canConfigure = live && isSuperAdmin && usesLocalAccountApi;
  return (
    <SettingsGroup id="webhook-endpoints" title="Webhook" icon={Webhook}>
      <SettingsRow
        title="Nylas Webhook"
        description={canConfigure
          ? '邮箱事件的接收地址、签名密钥和开关在 Nylas 集成中管理。'
          : live ? '请联系管理员配置 Nylas Webhook。' : '切换到真实数据后可配置。'}
      >
        {canConfigure && (
          <Button variant="outline" size="sm" nativeButton={false}
            render={<a href={integrationSettingsPath('nylas')} onClick={(event) => {
              event.preventDefault();
              navigateTo(integrationSettingsPath('nylas'));
            }} />}>
            配置 Nylas Webhook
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
  assistant: boolean;
  setAssistant: Dispatch<SetStateAction<boolean>>;
  accountEmail: string;
  isSuperAdmin: boolean;
  onSignOut: () => Promise<void> | void;
  profile: LocalProfile;
  updateProfile: (patch: Partial<LocalProfile>) => boolean;
  updateNotificationPreferences: (patch: Partial<LocalProfile>) => Promise<boolean> | boolean;
  accountMailPreferences: AccountMailPreferencesState;
}

export function SettingsPage({
  assistant,
  setAssistant,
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
    <WorkspaceSplit sheetEdges="start end" narrow="switch" activePane={activePane}>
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
              <NotificationSettings
                {...{ profile, updateNotificationPreferences, accountMailPreferences }}
              />
            ) : section === 'data-source' ? (
              <DataSourceSettings {...{ profile, updateProfile }} />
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
          </div>
        </div>
      </WorkspaceSplitMain>
    </WorkspaceSplit>
  );
}
