import { Spinner } from '@/components/ui/spinner';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { notify } from '@/components/common/notifications';
import { getMemoryCacheScope } from '@/lib/query-client';
import {
  CircleAlert,
  CircleCheck,
  ExternalLink,
  Mail,
  MailPlus,
  Plus,
  Send,
  Server,
  Shield,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import type { AccountMailPreferencesState, LocalProfile } from '@/app/App';
import gmailLogo from '@/assets/brands/mail/gmail.png?inline';
import outlookLogo from '@/assets/brands/mail/outlook.png?inline';
import { AccountRow } from '@/components/blocks/profile-4/components/account-row';
import { SettingsSection } from '@/components/blocks/profile-4/components/settings-section';
import { Modal } from '@/components/common/Modal';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { integrationSettingsPath } from '../settings-sections';
import { navigateTo } from '@/lib/browser-navigation';
import { AccountChoice } from '../components/AccountChoice';
import { useWatchMailSyncAccounts } from '@/features/mail/MailSyncProvider';
import {
  resolveMailRemoteImagesMode,
  useCachedMailConnection,
  useCachedMailAccounts,
} from '@/features/mail/useAccountMailPreferences';
import { MailSyncStatus } from '@/features/mail/MailSyncStatus';
import {
  nextSampleMailbox,
  sampleMailboxSettingsAccounts,
} from '@/features/mail/data/mailbox-settings-fixtures';
import { MailboxConnectionDetails, type MailboxAccount } from './MailboxConnectionDetails';
import { MailTranslationSettings } from './MailTranslationSettings';
import { clearMailAuthOutcome, readMailAuthOutcome } from '@/features/mail/mailbox-auth-outcome';
import {
  authorizeGmailMailbox,
  canUseMailEndpoint,
} from '@/services/integrations/mail';

const remoteImageModeOptions = [
  { value: 'manual', label: '询问后加载' },
  { value: 'always', label: '自动加载' },
  { value: 'never', label: '始终阻止' },
];
const replyModeOptions = [
  { value: 'reply', label: '回复' },
  { value: 'replyAll', label: '回复全部' },
];
const sendActionOptions = [
  { value: 'send', label: '发送' },
  { value: 'send-archive', label: '发送并归档' },
];
const undoSendOptions = [
  { value: '0', label: '关闭' },
  { value: '3', label: '3 秒' },
  { value: '5', label: '5 秒' },
  { value: '10', label: '10 秒' },
];
interface BlockedSender {
  email?: string;
  name?: string;
}

interface MailboxProviderMeta {
  id: string;
  name: string;
  connectLabel?: string;
  connectAnotherLabel?: string;
  description?: string;
  logo?: string;
  Icon?: LucideIcon;
}

interface MailboxConfigured {
  region?: 'us' | 'eu';
  callback?: string | null;
  accounts?: MailboxAccount[];
}

interface MailboxSettingsState {
  loading: boolean;
  configured: MailboxConfigured | null;
  mailAccounts?: MailboxAccount[];
  trackingAvailable?: boolean;
  loadFailed?: boolean;
  error?: string;
}

export interface MailboxSettingsProps {
  mailPreferences: AccountMailPreferencesState & {
    pending?: boolean;
    loading?: boolean;
    error?: string;
    reload?: () => void;
  };
  dataSource: string;
  isSuperAdmin: boolean;
}

const notices: Record<string, string | undefined> = {
  cancelled: '已取消授权，原有邮箱不受影响。',
  connected_read_only: '邮箱已连接，但只授权了读取邮件。需要发件时，请重新授权。',
  insufficient_scope: '此次授权缺少必要的 Gmail 权限，原有连接没有改动。',
  expired: '授权已过期，请重新添加邮箱。',
  failed: '未能保存邮箱授权，请重新试一次。',
};
const authorizationSuccessDuration = 3000;
const mailboxProviders: readonly MailboxProviderMeta[] = [
  {
    id: 'google',
    name: 'Gmail / Google Workspace',
    connectLabel: '关联 Google Workspace 账户',
    connectAnotherLabel: '关联另一个 Google Workspace 账户',
    description: '将 Gmail 或 Google Workspace 收件箱同步至搞钱办邮件。',
    logo: gmailLogo,
  },
  {
    id: 'microsoft',
    name: 'Outlook / Microsoft 365',
    logo: outlookLogo,
  },
  {
    id: 'imap',
    name: 'IMAP',
    connectLabel: '连接 IMAP 收件箱',
    description: '在授权页配置 IMAP 收件与 SMTP 发件服务器。',
    Icon: Server,
  },
];

const reconnectProviders = new Set<string>(['google', 'microsoft', 'imap', 'yahoo', 'icloud']);

const connectProviders = mailboxProviders.filter(({ connectLabel }) => connectLabel);

const otherProviderNames = new Map<string, string>([
  ['yahoo', 'Yahoo Mail'],
  ['icloud', 'iCloud Mail'],
]);

function ProviderIcon({ provider }: { provider?: MailboxProviderMeta }) {
  const Icon = provider?.Icon ?? Mail;
  return provider?.logo ? (
    <img src={provider.logo} className="size-7 object-contain" alt="" />
  ) : (
    <Icon className="size-6 text-muted-foreground" aria-hidden="true" />
  );
}

function toAccountRow({ email, provider }: { email?: string; provider: string }): {
  label: string;
  description: string | undefined;
  status: { label: string; variant: string };
  media: ReactNode;
} {
  const matched = mailboxProviders.find(({ id }) => id === provider);
  return {
    label: email || '邮箱地址待同步',
    description: matched?.name ?? otherProviderNames.get(provider),
    status: { label: '已授权', variant: 'success-light' },
    media: <ProviderIcon provider={matched} />,
  };
}

export function MailboxSettings({
  mailPreferences,
  dataSource,
  isSuperAdmin,
}: MailboxSettingsProps) {
  const live = dataSource === 'live';
  const sample = dataSource === 'sample';
  const [examplePreferences, setExamplePreferences] = useState<Partial<LocalProfile>>({});
  const {
    preferences,
    ready,
    pending = false,
    loading: preferencesLoading = false,
    error: preferenceError,
    update: savePreference,
  } = live
    ? mailPreferences
    : {
        preferences: examplePreferences as Record<string, unknown>,
        ready: sample,
        pending: false,
        loading: false,
        error: undefined,
        update: (patch: Partial<LocalProfile>) => {
          setExamplePreferences((current) => ({ ...current, ...patch }));
          return true;
        },
      };
  const [local] = useState<boolean>(() => live && canUseMailEndpoint());
  const [outcome] = useState<string | false>(
    () => live && (readMailAuthOutcome(window.location.search) as string | false),
  );
  const connectionQuery = useCachedMailConnection(local);
  const accountsQuery = useCachedMailAccounts<MailboxAccount>(local);
  const [sampleState, setSampleState] = useState<MailboxSettingsState>(() =>
    sample
      ? {
          loading: false,
          configured: {},
          mailAccounts: sampleMailboxSettingsAccounts as MailboxAccount[],
          error: '',
        }
      : { loading: false, configured: null, error: '' },
  );
  const state: MailboxSettingsState = local
    ? {
        loading: connectionQuery.isPending || accountsQuery.isPending,
        configured: connectionQuery.data?.configured ?? null,
        trackingAvailable: connectionQuery.data?.trackingAvailable,
        mailAccounts: accountsQuery.accounts,
        error: '',
        loadFailed:
          (!connectionQuery.data && Boolean(connectionQuery.error)) || Boolean(accountsQuery.error),
      }
    : sampleState;
  const setState = (
    updater: MailboxSettingsState | ((current: MailboxSettingsState) => MailboxSettingsState),
  ): void => {
    if (!local) {
      setSampleState(updater);
      return;
    }
    const next = typeof updater === 'function' ? updater(state) : updater;
    if (next.mailAccounts) {
      accountsQuery.setAccounts(() => next.mailAccounts ?? []);
    }
  };
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [error, setError] = useState<string>('');
  const [connectionState, setConnectionState] = useState<Record<string, string>>({});
  const [successDismissed, setSuccessDismissed] = useState<boolean>(false);
  useWatchMailSyncAccounts(live ? state.mailAccounts : undefined);

  useEffect(() => {
    if (outcome)
      window.history.replaceState(
        window.history.state,
        '',
        clearMailAuthOutcome(new URL(window.location.href)),
      );
  }, [outcome]);

  async function connect(provider: string, reauthorizeEmail?: string): Promise<void> {
    if (!state.configured || busyProvider) return;
    if (sample) {
      if (reauthorizeEmail) {
        const account = (state.mailAccounts ?? []).find((item) => item.email === reauthorizeEmail);
        if (account) {
          setConnectionState((current) => ({ ...current, [account.id]: 'connected' }));
          notify.success({ title: '示例邮箱已重新授权' });
        }
      } else {
        const next = nextSampleMailbox(
          state.mailAccounts ?? [],
          provider === 'auto' ? '' : provider,
        ) as MailboxAccount | null;
        if (next)
          setState((current) => ({
            ...current,
            mailAccounts: [...(current.mailAccounts ?? []), next],
          }));
        else setError('已添加全部示例邮箱。');
      }
      return;
    }
    setBusyProvider(provider);
    setError('');
    try {
      const result = await authorizeGmailMailbox(undefined, reauthorizeEmail ?? '');
      if (result === 'browser_settings') {
        notify.info({ title: '请在浏览器登录后，打开邮箱设置完成 Google 授权。' });
        setBusyProvider(null);
      }
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : '暂时无法发起 Google OAuth 授权。');
      setBusyProvider(null);
    }
  }

  const missingCallback =
    live && ['missing', 'not_registered'].includes(state.configured?.callback ?? '');
  const needsGmail = live && local && !state.loading && !state.loadFailed && !state.configured;
  const accounts = state.mailAccounts ?? state.configured?.accounts ?? [];
  const defaultAccountOptions = [
    { value: 'primary', label: '主邮箱' },
    ...accounts
      .filter((account): account is MailboxAccount & { email: string } =>
        Boolean(account?.id && account?.email),
      )
      .map((account) => ({ value: account.id, label: account.email })),
  ];
  const defaultAccountValue =
    typeof preferences.mailDefaultSendAccount === 'string' &&
    defaultAccountOptions.some((option) => option.value === preferences.mailDefaultSendAccount)
      ? preferences.mailDefaultSendAccount
      : 'primary';
  const defaultReplyValue = preferences.mailDefaultReplyMode === 'replyAll' ? 'replyAll' : 'reply';
  const undoSendValue =
    typeof preferences.mailUndoSendSeconds === 'number' &&
    [0, 3, 5, 10].includes(preferences.mailUndoSendSeconds)
      ? String(preferences.mailUndoSendSeconds)
      : '5';
  const updateAccount = (id: string, data: Partial<MailboxAccount>): void =>
    setState((current) => ({
      ...current,
      mailAccounts: current.mailAccounts?.map((account) =>
        account.id === id ? { ...account, ...data } : account,
      ),
    }));
  const notice = error || (outcome ? notices[outcome] : undefined);
  const [blockedModalOpen, setBlockedModalOpen] = useState<boolean>(false);
  const blockedSenders: readonly BlockedSender[] = Array.isArray(preferences.mailBlockedSenders)
    ? (preferences.mailBlockedSenders as BlockedSender[])
    : [];
  const showSuccess =
    !notice && outcome === 'connected' && accounts.length > 0 && !successDismissed;
  useEffect(() => {
    if (!showSuccess) return;
    const timer = window.setTimeout(() => setSuccessDismissed(true), authorizationSuccessDuration);
    return () => window.clearTimeout(timer);
  }, [showSuccess]);
  return (
    <div className="grid min-w-0 grid-cols-1 gap-4">
      {notice && (
        <Alert variant="warning" role="alert">
          <CircleAlert aria-hidden="true" />
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      {showSuccess && (
        <Alert variant="success" role="status">
          <CircleCheck aria-hidden="true" />
          <AlertDescription>邮箱授权成功，已自动保存。</AlertDescription>
        </Alert>
      )}
      <SettingsSection
        title="邮箱账号"
        contentClassName="px-0! py-0!"
        headerActions={
          isSuperAdmin === true ? (
            <a
              className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'shrink-0' })}
              href="https://console.cloud.google.com/"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Google Cloud 控制台（在新窗口打开）"
            >
              <span>Google Cloud 控制台</span>
              <ExternalLink
                className="size-3 text-muted-foreground/75"
                data-icon="inline-end"
                aria-hidden="true"
              />
            </a>
          ) : null
        }
      >
        {state.loading ? (
          <ItemGroup
            aria-busy="true"
            aria-label="正在读取已授权邮箱"
            className="gap-0 has-data-[size=sm]:gap-0"
          >
            <AccountRow loading />
          </ItemGroup>
        ) : accounts.length ? (
          <ItemGroup aria-label="已授权邮箱" className="gap-0 has-data-[size=sm]:gap-0">
            {accounts.map((account, index) => (
              <Fragment key={account.id ?? index}>
                {index > 0 ? <Separator /> : null}
                <AccountRow
                  account={{
                    ...toAccountRow(account),
                    ...(sample ? { status: { label: '示例', variant: 'secondary' } } : {}),
                    ...(connectionState[account.id] === 'reauthorize'
                      ? { status: { label: '需重新授权', variant: 'warning-light' } }
                      : {}),
                  }}
                  statusDetails={
                    live && state.mailAccounts && <MailSyncStatus account={account} showProgress />
                  }
                  actions={
                    account.id && (
                      <MailboxConnectionDetails
                        account={{
                          ...account,
                          providerLabel: toAccountRow(account).description || account.provider,
                          media: toAccountRow(account).media,
                          region: state.configured?.region,
                        }}
                        sample={sample}
                        reconnecting={Boolean(busyProvider)}
                        onChecked={(value: string) =>
                          setConnectionState((current) => ({ ...current, [account.id]: value }))
                        }
                        onRemoved={(id: string) => {
                          if (local) accountsQuery.confirmDisconnected(id);
                          else setState((current) => ({
                            ...current,
                            mailAccounts:
                              current.mailAccounts?.filter((mailbox) => mailbox.id !== id) ?? [],
                          }));
                        }}
                        onUpdated={updateAccount}
                        onReconnect={
                          state.configured && reconnectProviders.has(account.provider)
                            ? () => connect(account.provider, account.email)
                            : undefined
                        }
                      />
                    )
                  }
                />
              </Fragment>
            ))}
          </ItemGroup>
        ) : state.loadFailed ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>邮箱暂不可用</EmptyTitle>
            </EmptyHeader>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (local) {
                  void connectionQuery.refetch();
                  void accountsQuery.refetch();
                } else {
                  setSampleState({ loading: false, configured: null });
                }
              }}
            >
              重试
            </Button>
          </Empty>
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                {needsGmail ? '先配置 Gmail 集成' : state.configured ? '还没有授权邮箱' : '邮箱暂不可用'}
              </EmptyTitle>
              <EmptyDescription>
                {!live && !sample
                  ? '当前没有邮箱。'
                  : !local && !sample
                    ? '当前入口不支持邮箱授权。'
                    : needsGmail
                      ? isSuperAdmin
                        ? '配置 Gmail 后，即可授权添加邮箱。'
                        : '请联系管理员配置 Gmail。'
                      : '完成 Google 授权后自动添加邮箱。'}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
        {missingCallback ? (
          <Alert variant="warning">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>
              上次检测未确认 OAuth 回调。登记后可直接点「添加账户」，系统会重新检查。
            </AlertDescription>
          </Alert>
        ) : null}
        {needsGmail && isSuperAdmin ? (
          <Empty>
            <Button
              variant="outline"
              size="sm"
              nativeButton={false}
              render={
                <a
                  href={integrationSettingsPath('gmail')}
                  onClick={(event) => {
                    event.preventDefault();
                    navigateTo(integrationSettingsPath('gmail'));
                  }}
                />
              }
            >
              配置 Gmail
            </Button>
          </Empty>
        ) : null}
        {state.configured && !needsGmail ? <Separator /> : null}
        {state.configured && !needsGmail ? (
          <ItemGroup aria-label="添加邮箱" className="gap-0 has-data-[size=sm]:gap-0">
            <AccountRow
              account={{
                label: '添加邮箱账户',
                description: '连接 Gmail 或 Google Workspace 邮箱。',
                media: (
                  <MailPlus
                    className="size-6 text-muted-foreground"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                ),
              }}
              actions={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="cursor-pointer"
                  disabled={!state.configured || !!busyProvider}
                  aria-label="添加邮箱账户"
                  onClick={() => connect('auto')}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  {busyProvider === 'auto' ? <><Spinner aria-hidden="true" />正在打开…</> : '添加账户'}
                </Button>
              }
            />
          </ItemGroup>
        ) : null}
      </SettingsSection>
      <SettingsGroup id="mail-send-preferences" title="发送设置" icon={Send}>
        <SettingsRow
          title="默认发件账户"
          loading={preferencesLoading}
          description="新建邮件时默认选用的发件邮箱。"
        >
          <AccountChoice
            label="默认发件账户"
            options={defaultAccountOptions}
            value={defaultAccountValue}
            disabled={!ready || pending}
            onChange={(mailDefaultSendAccount) => savePreference({ mailDefaultSendAccount })}
          />
        </SettingsRow>
        <SettingsRow
          title="默认回复方式"
          loading={preferencesLoading}
          description="点击回复时仅回复发件人，或默认回复全部收件人。"
        >
          <AccountChoice
            label="默认回复方式"
            options={replyModeOptions}
            value={defaultReplyValue}
            disabled={!ready || pending}
            onChange={(mailDefaultReplyMode) => savePreference({ mailDefaultReplyMode })}
          />
        </SettingsRow>
        <SettingsRow
          title="撤销发送"
          loading={preferencesLoading}
          description="发送后在倒计时内可随时撤销；关闭则立即发出。"
        >
          <AccountChoice
            label="撤销发送"
            options={undoSendOptions}
            value={undoSendValue}
            disabled={!ready || pending}
            onChange={(value: string) => savePreference({ mailUndoSendSeconds: Number(value) })}
          />
        </SettingsRow>
        <SettingsRow title="默认发送动作" loading={preferencesLoading}>
          <AccountChoice
            label="默认发送动作"
            options={sendActionOptions}
            value={preferences.mailAutoArchiveOnSend !== false ? 'send-archive' : 'send'}
            disabled={!ready || pending}
            onChange={(value: string) =>
              savePreference({ mailAutoArchiveOnSend: value === 'send-archive' })
            }
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup id="mail-privacy" title="图片与跟踪" icon={Shield}>
        <SettingsRow
          title="阻止邮件追踪"
          labelFor="mail-block-trackers"
          loading={preferencesLoading}
          description="自动识别并拦截收到邮件中的已知追踪域名与 1×1 隐藏追踪像素。"
        >
          <Switch
            id="mail-block-trackers"
            aria-label="阻止邮件追踪"
            checked={preferences.mailBlockTrackersEnabled !== false}
            disabled={!ready}
            aria-busy={pending}
            onCheckedChange={(mailBlockTrackersEnabled: boolean) =>
              savePreference({ mailBlockTrackersEnabled })
            }
          />
        </SettingsRow>
        <SettingsRow
          title="加载外链图片"
          loading={preferencesLoading}
          description="控制收到邮件中外部 HTTPS 图片的加载方式。"
        >
          <AccountChoice
            label="加载外链图片"
            options={remoteImageModeOptions}
            value={resolveMailRemoteImagesMode(preferences)}
            disabled={!ready || pending}
            onChange={(mailRemoteImagesMode) => savePreference({ mailRemoteImagesMode })}
          />
        </SettingsRow>
        <SettingsRow
          title="邮件打开跟踪"
          labelFor="mail-open-tracking"
          loading={preferencesLoading}
          description={
            !state.loading && !state.trackingAvailable
              ? '开启邮件跟踪需要先配置公网 HTTPS 跟踪域名。'
              : '启用后为新发邮件附带打开跟踪，并在已读时显示彩色对勾；图片加载不代表对方已阅读。'
          }
        >
          <Switch
            id="mail-open-tracking"
            aria-label="邮件打开跟踪"
            checked={state.trackingAvailable ? preferences.mailOpenTrackingEnabled === true : false}
            disabled={!ready || pending || (!state.loading && !state.trackingAvailable)}
            aria-busy={pending}
            onCheckedChange={(mailOpenTrackingEnabled: boolean) =>
              savePreference({ mailOpenTrackingEnabled })
            }
          />
        </SettingsRow>
        <SettingsRow
          title="已屏蔽的发件人"
          loading={preferencesLoading}
          description={
            blockedSenders.length > 0
              ? `已保存 ${blockedSenders.length} 位发件人。`
              : '尚未屏蔽任何发件人。'
          }
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setBlockedModalOpen(true)}
          >
            管理
          </Button>
        </SettingsRow>
        {preferenceError && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="alert" className="text-sm text-destructive">
              {preferenceError}
            </p>
            {live && !ready && !preferencesLoading && mailPreferences.reload ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => mailPreferences.reload?.()}
              >
                重试
              </Button>
            ) : null}
          </div>
        )}
      </SettingsGroup>
      {local && <MailTranslationSettings canManageIntegration={isSuperAdmin} />}
      {blockedModalOpen && (
        <Modal title="已屏蔽的发件人" close={() => setBlockedModalOpen(false)} width="sm:max-w-lg">
          <div className="flex flex-col gap-3">
            <small className="text-muted-foreground">
              这里只管理屏蔽名单，不会自动移动新邮件。
            </small>
            {blockedSenders.length > 0 ? (
              <ItemGroup className="gap-2">
                {blockedSenders.map((entry) => (
                  <Item key={entry.email ?? entry.name} variant="outline" size="sm">
                    <ItemMedia variant="icon">
                      <UserRound className="size-4 text-muted-foreground" aria-hidden="true" />
                    </ItemMedia>
                    <ItemContent className="min-w-0">
                      <ItemTitle className="truncate">{entry.name || entry.email}</ItemTitle>
                      {entry.name && entry.name !== entry.email && (
                        <ItemDescription className="truncate">{entry.email}</ItemDescription>
                      )}
                    </ItemContent>
                    <ItemActions>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!ready || pending}
                        onClick={async () => {
                          const next = blockedSenders.filter(
                            (item) => item.email?.toLowerCase() !== entry.email?.toLowerCase(),
                          );
                          const scopeKey = getMemoryCacheScope();
                          const ok = await savePreference({ mailBlockedSenders: next });
                          if (ok) notify.success({ title: '已取消屏蔽', scopeKey });
                          else notify.error({ title: '取消屏蔽失败，请重试', scopeKey });
                        }}
                      >
                        取消屏蔽
                      </Button>
                    </ItemActions>
                  </Item>
                ))}
              </ItemGroup>
            ) : (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>暂无已屏蔽的发件人</EmptyTitle>
                  <EmptyDescription>
                    在邮件详情标题旁的「…」菜单中选择「屏蔽发件人」即可添加。
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
