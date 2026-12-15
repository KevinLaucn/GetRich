import { useEffect, useState, useSyncExternalStore, type ChangeEvent, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react';
import type { AccountMailPreferencesState, LocalProfile } from '@/app/App';
import { ArrowLeft, PlugZap, Sparkles, Webhook } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Switch } from '@/components/ui/switch';
import { integrationStatuses } from '@/services/integrations/connection-state';
import { usesLocalAccountApi } from '@/services/auth/account-session';
import { IntegrationCard } from '@/features/integrations/IntegrationCard';
import { chatChannelNames } from '@/config/chat-channels';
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
import { ConnectionsSettings } from './sections/ConnectionsSettings';
import { SecuritySettings } from './sections/SecuritySettings';
import { NotificationSettings } from './sections/NotificationSettings';
import { CRMSettings } from './sections/CRMSettings';
import { DataSourceSettings } from './sections/DataSourceSettings';
import { LabelSettings } from './sections/LabelSettings';
import { MailboxSettings } from './sections/MailboxSettings';
import { SocialInboxSettings } from './sections/SocialInboxSettings';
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

const channelDirectory = [
  {
    id: 'web',
    name: chatChannelNames.web,
    purpose: '独立站网页在线聊天，实时接待访客咨询。',
  },
  {
    id: 'instagram',
    name: chatChannelNames.instagram,
    purpose: '连接 Instagram 账号，统一接待私信与评论。',
  },
  {
    id: 'facebook',
    name: chatChannelNames.facebook,
    purpose: '连接 Facebook 主页，同步 Messenger 会话。',
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    purpose: '通过 Zernio 连接 WhatsApp Business。',
  },
  {
    id: 'wechat',
    name: chatChannelNames.wechat,
    purpose: '连接微信客服或公众号，统一接待消息咨询。',
  },
];

const zernioChannels = new Set(['instagram', 'facebook', 'whatsapp']);

function ChannelSettings({ live, isSuperAdmin }: { live: boolean; isSuperAdmin: boolean }) {
  const managed = live && isSuperAdmin && usesLocalAccountApi;
  const snapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const status = managed ? snapshot.zernio : undefined;
  useEffect(() => {
    if (managed) void integrationStatuses.refresh('zernio');
  }, [managed]);
  const verified = status?.data?.state === 'verified' ? status.data : null;
  const needsZernioSetup = status?.data?.state === 'not_configured';
  const settingsHref = integrationSettingsPath('zernio');
  return (
    <div className="@container grid min-w-0 gap-4">
      {needsZernioSetup && (
        <SettingsGroup id="zernio-channel-connection" title="社媒渠道" icon={PlugZap}>
          <SettingsRow title="Zernio" description="先连接 Zernio，再授权社交渠道。">
            <Button
              type="button"
              size="sm"
              variant="outline"
              nativeButton={false}
              render={
                <a
                  href={settingsHref}
                  onClick={(event) => {
                    event.preventDefault();
                    navigateTo(settingsHref);
                  }}
                />
              }
            >
              配置 Zernio
            </Button>
          </SettingsRow>
        </SettingsGroup>
      )}
      <div className="grid grid-cols-1 gap-5 @sm:grid-cols-2 @2xl:grid-cols-3">
        {channelDirectory.map((channel) => {
          const isZernio = zernioChannels.has(channel.id);
          const authorization = verified?.channels?.[channel.id];
          const count = authorization?.connectedCount ?? 0;
          const reconnect =
            (authorization?.reconnectCount ?? 0) + (authorization?.parkedCount ?? 0);
          return (
            <IntegrationCard
              key={channel.id}
              app={{
                ...channel,
                connectionStatus: !isZernio
                  ? 'not_connected'
                  : count > 0
                    ? 'healthy'
                    : reconnect > 0
                      ? 'auth_expired'
                      : verified?.channels || needsZernioSetup
                        ? 'not_connected'
                        : 'unverified',
              }}
              statusLabel={count > 0 ? '已授权' : reconnect > 0 ? '需处理' : undefined}
              statusDetail={
                count > 0
                  ? `${count} 个授权账号`
                  : reconnect > 0
                    ? '前往 Zernio 检查账号状态'
                    : undefined
              }
              connectionControls={
                managed && isZernio ? (
                  <Button
                    size="sm"
                    variant="outline"
                    nativeButton={false}
                    render={
                      verified ? (
                        <a href="https://zernio.com" target="_blank" rel="noopener noreferrer" />
                      ) : (
                        <a
                          href={settingsHref}
                          onClick={(event) => {
                            event.preventDefault();
                            navigateTo(settingsHref);
                          }}
                        />
                      )
                    }
                  >
                    {verified ? (count > 0 ? '管理授权' : '前往 Zernio 授权') : '配置 Zernio'}
                  </Button>
                ) : (
                  <>
                    <Button size="sm" type="button" disabled>
                      <PlugZap aria-hidden="true" data-icon="inline-start" />
                      连接
                    </Button>
                    <Switch disabled checked={false} aria-label={`启用 ${channel.name}`} />
                  </>
                )
              }
            />
          );
        })}
      </div>
      {managed && status?.data && !needsZernioSetup ? <SocialInboxSettings /> : null}
    </div>
  );
}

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
