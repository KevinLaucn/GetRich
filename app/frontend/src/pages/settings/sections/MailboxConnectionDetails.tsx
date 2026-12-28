import { Spinner } from '@/components/ui/spinner';
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import {
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleMinus,
  ContactRound,
  Ellipsis,
  Inbox,
  Info,
  RefreshCw,
  RotateCw,
  Send,
  ShieldCheck,
  Signature,
  SlidersHorizontal,
  Trash2,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { DateTimeText } from '@/components/common/datetime';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { formatDateTime, getDateTimePreferences } from '@/lib/datetime';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import {
  AnimatedCollapsibleContent,
  Collapsible,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { DialogFooter } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import {
  MailboxDialogIdentity,
  MailboxSignatureEditor,
} from '@/features/mail/MailboxSignatureEditor';
import { MailSignaturePreview } from '@/features/mail/MailSignaturePreview';
import { cleanMailSignature } from '@/features/mail/mail-signature';
import { mailboxPermissions } from '@/features/mail/mailbox-permissions';
import { useMailSyncStatus } from '@/features/mail/MailSyncProvider';
import {
  isSyncInProgress,
  lastSyncTimestamp,
  syncLagSummary,
  syncProgressLabel,
} from '@/features/mail/mail-sync-status';
import { sampleMailboxConnection } from '@/features/mail/data/mailbox-settings-fixtures';
import {
  disconnectMailbox,
  readMailboxAliases,
  readMailboxConnectionDetails,
  readMailboxWebhook,
  setMailSenderDefaults,
  testMailboxConnection,
} from '@/services/integrations/mail';
import type { MailSenderDefaultsPatch } from '@/services/http-client';
import { AccountChoice } from '../components/AccountChoice';

export interface MailboxAccount {
  id: string;
  email: string;
  provider: string;
  providerLabel: string;
  media?: ReactNode;
  region?: 'us' | 'eu';
  senderName?: string;
  replyTo?: string;
  aliases?: string[];
  signatureHtml?: string;
  defaultNewSignature?: boolean;
  defaultReplySignature?: boolean;
  canSetSenderName?: boolean;
  canSetSenderDefaults?: boolean;
  canSetSignature?: boolean;
  canDisconnect?: boolean;
  [key: string]: unknown;
}

type StateBadgeVariant = 'secondary' | 'success-light' | 'warning-light' | 'destructive-light';
type StateMap = Record<string, readonly [string, StateBadgeVariant]>;

interface ConnectionDetailsData {
  state: string;
  scopes?: string[] | null;
  createdAt?: string | null;
  checkedAt?: string;
  updatedAt?: string | null;
  [key: string]: unknown;
}

interface WebhookData {
  state: string;
  messageEvents?: string[];
  [key: string]: unknown;
}

interface ConnectionTestResult {
  checkedAt: string;
  readable?: boolean;
  state: string;
}

const grantStates: StateMap = {
  connected: ['授权有效', 'success-light'],
  reauthorize: ['需要重新授权', 'warning-light'],
  unknown: ['未确认', 'secondary'],
};
const webhookStates: StateMap = {
  not_configured: ['未配置', 'secondary'],
  receiver_disabled: ['接收已关闭', 'secondary'],
  pending_secret: ['待完成推送配置', 'warning-light'],
  receiver_enabled: ['接收已启用', 'success-light'],
  active: ['Gmail 监听已注册', 'secondary'],
  verified: ['推送已验证', 'success-light'],
  failing: ['监听续期异常', 'warning-light'],
  failed: ['监听已过期', 'destructive-light'],
  inactive: ['已暂停', 'secondary'],
  unknown: ['未确认', 'secondary'],
  unavailable: ['暂时无法查询', 'warning-light'],
};
const permissionStates: StateMap = {
  granted: ['已授权', 'success-light'],
  missing: ['未授权', 'secondary'],
  unknown: ['无法确认', 'secondary'],
  expired: ['需重新授权', 'warning-light'],
};
const eventLabels: Record<string, string | undefined> = {
  'message.created': '新邮件',
  'message.updated': '邮件更新',
  'message.deleted': '邮件删除',
  messagesAdded: '新邮件',
  messagesDeleted: '邮件删除',
  labelsAdded: '标签添加',
  labelsRemoved: '标签移除',
};

const permissionIcons: Record<string, LucideIcon | undefined> = {
  inbox: Inbox,
  receive: Inbox,
  read: Inbox,
  send: Send,
  contacts: ContactRound,
  settings: SlidersHorizontal,
};

const toneStyles: Record<StateBadgeVariant, readonly [LucideIcon, string]> = {
  'success-light': [CircleCheck, 'text-success-foreground'],
  'warning-light': [CircleAlert, 'text-warning-foreground'],
  'destructive-light': [CircleAlert, 'text-destructive-foreground'],
  secondary: [CircleMinus, 'text-muted-foreground'],
};

const dateLabel = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const formatted = formatDateTime(value, 'detail', getDateTimePreferences());
  return formatted || null;
};

function InfoRow({
  label,
  children,
  pending,
}: {
  label: string;
  children: ReactNode;
  pending?: boolean;
}) {
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-4 px-(--frame-panel-header-px) py-(--frame-panel-py)">
      <dt className="text-muted-foreground">{label}</dt>
      <dd
        className="flex min-h-5 min-w-0 items-center justify-end break-words text-end font-medium tabular-nums"
        aria-busy={pending || undefined}
      >
        {pending ? (
          <Skeleton
            className="h-3.5 w-24 max-w-full motion-reduce:animate-none"
            aria-hidden="true"
          />
        ) : (
          children
        )}
      </dd>
    </div>
  );
}

function StatusRow({
  icon: Icon,
  label,
  description,
  states,
  value,
  pending,
}: {
  icon: LucideIcon;
  label: string;
  description?: string;
  states: StateMap;
  value?: string;
  pending: boolean;
}) {
  const [text, variant] = pending
    ? (['正在查询', 'secondary'] as const)
    : value && Object.hasOwn(states, value)
      ? states[value]
      : states.unknown;
  const [ToneIcon, toneClass] = toneStyles[variant] ?? toneStyles.secondary;
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 px-(--frame-panel-header-px) py-(--frame-panel-py)">
      <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
      <span className="truncate">{label}</span>
      <span className={`flex items-center gap-1.5 text-xs font-medium ${toneClass}`}>
        <ToneIcon className="size-3.5 shrink-0" aria-hidden="true" />
        {text}
      </span>
      {description !== undefined && (
        <small
          aria-hidden={!description || undefined}
          title={description || undefined}
          className="col-span-2 col-start-2 block truncate text-xs text-muted-foreground"
        >
          {description || '\u00a0'}
        </small>
      )}
    </div>
  );
}

function StateBadge({
  states,
  value,
  pending,
}: {
  states: StateMap;
  value?: string;
  pending: boolean;
}) {
  const [text, variant] = pending
    ? (['正在查询', 'secondary'] as const)
    : value && Object.hasOwn(states, value)
      ? states[value]
      : states.unknown;
  return (
    <Badge variant={variant} radius="full">
      {text}
    </Badge>
  );
}

function AuthorizationScopes({ details }: { details: ConnectionDetailsData | null }) {
  const scopes = details?.scopes;
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={<Button type="button" variant="ghost" size="sm" className="group" />}
      >
        授权范围明细{scopes?.length ? `（${scopes.length} 项）` : ''}
        <ChevronDown
          aria-hidden="true"
          className="transition-transform group-aria-expanded:rotate-180 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <AnimatedCollapsibleContent>
        <div className="space-y-2 pt-2">
          {scopes?.length ? (
            <ul aria-label="授权范围明细" className="grid gap-1 text-xs text-muted-foreground">
              {scopes.map((scope) => (
                <li key={scope} className="break-all">
                  <code>{scope}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              {!details
                ? '正在查询…'
                : details.state === 'unknown'
                  ? '暂时无法确认授权范围。'
                  : '暂未读取到 Google OAuth 授权范围。'}
            </p>
          )}
        </div>
      </AnimatedCollapsibleContent>
    </Collapsible>
  );
}

function ConnectionReport({
  account,
  sample,
  close,
  onChecked,
  lastTest,
  onTestResult,
}: {
  account: MailboxAccount;
  sample: boolean;
  close: () => void;
  onChecked: (value: string) => void;
  lastTest: ConnectionTestResult | null;
  onTestResult: (result: ConnectionTestResult) => void;
}) {
  const [details, setDetails] = useState<ConnectionDetailsData | null>(
    sample ? (sampleMailboxConnection.details as ConnectionDetailsData) : null,
  );
  const [webhook, setWebhook] = useState<WebhookData | null>(
    sample ? (sampleMailboxConnection.webhook as WebhookData) : null,
  );
  const [testError, setTestError] = useState<string>('');
  const [testing, setTesting] = useState<boolean>(false);
  const sync = useMailSyncStatus(account.id);
  const onResult = useRef<(value: string) => void>(onChecked);
  const testRequest = useRef<AbortController | null>(null);
  onResult.current = onChecked;

  useEffect(() => {
    if (sample) return;
    const controller = new AbortController();
    readMailboxConnectionDetails(account.id, controller.signal).then(
      (result: ConnectionDetailsData) => {
        if (controller.signal.aborted) return;
        setDetails(result);
        if (Object.hasOwn(grantStates, result.state)) onResult.current(result.state);
      },
      () => {
        if (!controller.signal.aborted) setDetails({ state: 'unknown' });
      },
    );
    readMailboxWebhook(account.id, controller.signal).then(
      (result: WebhookData) => {
        if (!controller.signal.aborted) setWebhook(result);
      },
      () => {
        if (!controller.signal.aborted) setWebhook({ state: 'unavailable' });
      },
    );
    return () => controller.abort();
  }, [account.id, sample]);
  useEffect(() => () => testRequest.current?.abort(), []);

  async function runTest(): Promise<void> {
    if (testRequest.current) return;
    const controller = new AbortController();
    testRequest.current = controller;
    setTesting(true);
    setTestError('');
    try {
      const result = (sample
        ? { ...sampleMailboxConnection.test, checkedAt: new Date().toISOString() }
        : await testMailboxConnection(account.id, controller.signal)) as ConnectionTestResult;
      if (controller.signal.aborted) return;
      if (!dateLabel(result.checkedAt)) {
        setTestError('未能确认测试时间，请稍后重试。');
        return;
      }
      onTestResult(result);
      if (!sample && Object.hasOwn(grantStates, result.state)) {
        // Do not replace actual scopes/dates with the narrower read test result.
        setDetails((current) => ({ ...current, state: result.state }));
        onResult.current(result.state);
      }
    } catch {
      if (!controller.signal.aborted) setTestError('未能完成读取测试，请稍后重试。');
    } finally {
      testRequest.current = null;
      if (!controller.signal.aborted) setTesting(false);
    }
  }

  const permissions = mailboxPermissions({
    provider: account.provider,
    scopes: details?.scopes,
    state: details?.state ?? 'unknown',
  }) as readonly { id: string; label: string; state: string }[];
  const events = (webhook?.messageEvents ?? [])
    .map((type) => eventLabels[type])
    .filter((label): label is string => Boolean(label))
    .join(' · ');
  const syncStatus = !sample ? sync?.status : null;
  const syncLoading = !sample && !syncStatus && !sync?.unavailable;
  const lastSyncedAt = syncStatus ? (lastSyncTimestamp(syncStatus) ?? null) : null;
  const progressLabel = syncStatus && syncStatus.enabled !== false ? syncProgressLabel(syncStatus) : '';
  const createdLabel = dateLabel(details?.createdAt);
  const lastReceivedAt = syncStatus?.lastReceivedAt;
  const checkedLabel = dateLabel(lastTest?.checkedAt);
  const testSummary =
    testError ||
    (lastTest?.readable
      ? '测试通过，可以读取邮件列表。'
      : lastTest?.state === 'reauthorize'
        ? '需要重新授权。'
        : lastTest
          ? '未能确认读取权限。'
          : '');

  return (
    <Modal title="连接详情" close={close} width="wide" bodyLayout="flush">
      <div className="grid min-w-0 gap-4 p-5 text-sm">
        <MailboxDialogIdentity
          account={account}
          sample={sample}
          statusBadge={
            <StateBadge states={grantStates} value={details?.state} pending={!details} />
          }
        />

        <Frame spacing="default">
          <FrameHeader>
            <FrameTitle>连接信息</FrameTitle>
          </FrameHeader>
          <FramePanel fit className="px-0! py-0!">
            <dl className="divide-y divide-border">
              <InfoRow label="连接服务">
                <span className="inline-flex items-center gap-1.5">
                  <IntegrationBrand id="gmail" compact className="h-3.5" />
                  <span>Gmail</span>
                </span>
              </InfoRow>
              {!sample && (
                <>
                  <InfoRow label="授权时间" pending={!details}>
                    {createdLabel ?? '—'}
                  </InfoRow>
                  <InfoRow label="最近同步成功" pending={syncLoading}>
                    {lastSyncedAt ? <DateTimeText value={lastSyncedAt} mode="precise" /> : (isSyncInProgress(syncStatus?.enabled ? syncStatus : {}) ? '首次同步中' : '尚未完成同步')}
                  </InfoRow>
                  <InfoRow label="最新收件（已同步）" pending={syncLoading}>
                    {lastReceivedAt ? <DateTimeText value={lastReceivedAt} mode="precise" /> : '—'}
                  </InfoRow>
                  <InfoRow label="同步邮件" pending={syncLoading}>
                    {progressLabel || '—'}
                  </InfoRow>
                  <InfoRow label="同步游标" pending={syncLoading}>
                    {syncLagSummary(syncStatus) ?? '—'}
                  </InfoRow>
                  <InfoRow label="待修复邮件" pending={syncLoading}>
                    {syncStatus?.enabled && syncStatus.unresolvedBadMessages != null
                      ? `${syncStatus.unresolvedBadMessages} 封`
                      : '—'}
                  </InfoRow>
                </>
              )}
            </dl>
          </FramePanel>
        </Frame>

        <Frame spacing="default">
          <FrameHeader>
            <FrameTitle>服务状态</FrameTitle>
          </FrameHeader>
          <FramePanel fit className="px-0! py-0!">
            <div aria-label="服务状态" className="divide-y divide-border">
              <StatusRow
                icon={ShieldCheck}
                label="账户授权"
                states={grantStates}
                value={details?.state}
                pending={!details}
              />
              {permissions.map(({ id, label, state }) => (
                <StatusRow
                  key={id}
                  icon={permissionIcons[id] ?? ShieldCheck}
                  label={label}
                  states={permissionStates}
                  value={state}
                  pending={!details}
                />
              ))}
              <StatusRow
                icon={Webhook}
                label="实时同步（Gmail Pub/Sub）"
                description={
                  webhook?.state === 'verified'
                    ? ['已收到 Google 推送，History 增量校验', events].filter(Boolean).join(' · ')
                    : webhook?.state === 'active'
                    ? ['Watch 已注册，等待推送验证', events].filter(Boolean).join(' · ')
                    : webhook?.state === 'receiver_enabled'
                      ? ''
                      : events || (!webhook ? '' : undefined)
                }
                states={webhookStates}
                value={webhook?.state}
                pending={!webhook}
              />
            </div>
          </FramePanel>
        </Frame>

        <AuthorizationScopes details={details} />

        <DialogFooter className="mx-0 mb-0 flex-wrap items-center justify-between gap-3 rounded-none border-t border-border bg-transparent px-0 pt-3 pb-0 sm:justify-between">
          <div role="status" className="text-xs text-muted-foreground">
            <p>
              {checkedLabel && lastTest ? (
                <>
                  最近检测：<time dateTime={lastTest.checkedAt}>{checkedLabel}</time>
                </>
              ) : (
                '尚未测试'
              )}
            </p>
            {testing ? <p>正在测试读取权限…</p> : testSummary && <p>{testSummary}</p>}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="cursor-pointer"
            disabled={testing}
            onClick={runTest}
          >
            {testing ? <Spinner className="size-3.5" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
            {testing ? '正在测试…' : '测试连接'}
          </Button>
        </DialogFooter>
      </div>
    </Modal>
  );
}

function DisconnectMailboxDialog({
  account,
  sample,
  close,
  onRemoved,
}: {
  account: MailboxAccount;
  sample: boolean;
  close: () => void;
  onRemoved: (id: string) => void;
}) {
  const [confirmEmail, setConfirmEmail] = useState<string>('');
  const [pending, setPending] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const allowed = confirmEmail.trim().toLowerCase() === account.email?.toLowerCase();
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!allowed || pending) return;
    setPending(true);
    setError('');
    try {
      const result = (sample
        ? { disconnected: true }
        : await disconnectMailbox(account.id, confirmEmail.trim())) as { disconnected?: boolean };
      if (!result.disconnected) throw new Error('尚未确认邮箱已断开，请重试。');
      onRemoved(account.id);
      close();
    } catch (reason: unknown) {
      setError((reason instanceof Error ? reason.message : '') || '暂时无法删除邮箱连接。');
      setPending(false);
    }
  }
  return (
    <AlertDialog
      open
      onOpenChange={(open: boolean) => {
        if (!open && !pending) close();
      }}
    >
      <AlertDialogContent className="w-11/12">
        <form onSubmit={submit} className="grid gap-4">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-warning/10 text-warning-foreground">
              <CircleAlert aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle className="break-all">移除 {account.email}？</AlertDialogTitle>
            <AlertDialogDescription>
              {sample
                ? '只会移除此示例邮箱连接。'
                : '将移除搞钱办保存的 Gmail 凭据并停止同步，该邮箱在本机保存的草稿将被移除，原邮箱和本地归档保留。如需彻底撤销 Google 端授权，请在 Google 账号的第三方应用访问权限中移除。'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="grid gap-2 text-sm">
            <span className="text-muted-foreground">输入邮箱地址以确认</span>
            <WorkspaceInput
              type="email"
              aria-label="确认邮箱地址"
              autoComplete="off"
              value={confirmEmail}
              disabled={pending}
              onChange={(event: ChangeEvent<HTMLInputElement>) => setConfirmEmail(event.target.value)}
            />
          </label>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel type="button" size="sm" disabled={pending}>
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              type="submit"
              size="sm"
              variant="destructive"
              disabled={pending || !allowed}
            >
              {pending ? <><Spinner aria-hidden="true" />正在断开…</> : '删除邮箱连接'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function getSignatureOptionLabel(signatureHtml?: string): string {
  if (!signatureHtml) return '使用默认签名';
  try {
    const text = cleanMailSignature(signatureHtml)
      .textContent.replace(/\s+/g, ' ')
      .trim();
    if (!text) return '使用默认签名';
    return text.length > 16 ? `${text.slice(0, 16)}…` : text;
  } catch {
    return '使用默认签名';
  }
}

function isValidEmailAddress(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function AccountSettingsDialog({
  account,
  sample,
  close,
  onUpdated,
  onEditSignature,
}: {
  account: MailboxAccount;
  sample: boolean;
  close: () => void;
  onUpdated?: (id: string, data: Partial<MailboxAccount>) => void;
  onEditSignature?: () => void;
}) {
  const baseline = useRef({
    senderName: account.senderName ?? '',
    replyTo: account.replyTo ?? '',
    defaultNewSignature: account.defaultNewSignature !== false,
    defaultReplySignature: account.defaultReplySignature !== false,
  }).current;
  const [senderName, setSenderName] = useState<string>(account.senderName ?? '');
  const [replyTo, setReplyTo] = useState<string>(account.replyTo ?? '');
  const [aliases, setAliases] = useState<string[]>(() =>
    Array.isArray(account.aliases) ? account.aliases : [],
  );
  const [providerSenderName, setProviderSenderName] = useState<string | null>(null);
  const [aliasesState, setAliasesState] = useState<'loading' | 'ready' | 'error'>(
    sample ? 'ready' : 'loading',
  );
  const [defaultNewSignature, setDefaultNewSignature] = useState<string>(
    account.defaultNewSignature === false ? 'none' : 'default',
  );
  const [defaultReplySignature, setDefaultReplySignature] = useState<string>(
    account.defaultReplySignature === false ? 'none' : 'default',
  );
  const [pending, setPending] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const canEditName = Boolean(account.canSetSenderName);
  const canEditDefaults = Boolean(account.canSetSenderDefaults ?? sample);
  const canEditSignature = Boolean(account.canSetSignature);
  const hasSignature = Boolean(account.signatureHtml);
  const signatureLabel = getSignatureOptionLabel(account.signatureHtml);
  const signatureModeOptions = hasSignature
    ? [
        { value: 'none', label: '无签名' },
        { value: 'default', label: signatureLabel },
      ]
    : [{ value: 'none', label: '无签名' }];
  const canSave = canEditName || canEditDefaults;

  useEffect(() => {
    if (sample) return undefined;
    const controller = new AbortController();
    setAliasesState('loading');
    readMailboxAliases(account.id, controller.signal)
      .then((result: { aliases?: string[]; providerSenderName?: unknown } | null) => {
        if (controller.signal.aborted) return;
        const list = Array.isArray(result?.aliases) ? result.aliases : [];
        setAliases(list);
        setProviderSenderName(typeof result?.providerSenderName === 'string' ? result.providerSenderName : null);
        setAliasesState('ready');
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setAliasesState('error');
      });
    return () => controller.abort();
  }, [account.id, sample]);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canSave || pending) return;
    const patch: Pick<MailSenderDefaultsPatch, 'senderName' | 'replyTo' | 'defaultNewSignature' | 'defaultReplySignature'> = {};
    const name = senderName.trim();
    const address = replyTo.trim();
    if (canEditName && name !== baseline.senderName) patch.senderName = name;
    if (canEditDefaults && address !== baseline.replyTo) patch.replyTo = address;
    if (canEditDefaults && (defaultNewSignature === 'default') !== baseline.defaultNewSignature) {
      patch.defaultNewSignature = defaultNewSignature === 'default';
    }
    if (canEditDefaults && (defaultReplySignature === 'default') !== baseline.defaultReplySignature) {
      patch.defaultReplySignature = defaultReplySignature === 'default';
    }
    if (patch.replyTo && !isValidEmailAddress(patch.replyTo)) {
      setError('请输入有效的回复地址（Reply-To）。');
      return;
    }
    if (Object.keys(patch).length === 0) {
      close();
      return;
    }
    setPending(true);
    setError('');
    try {
      const saved = sample ? { ...baseline, ...patch } : await setMailSenderDefaults(account.id, patch);
      onUpdated?.(account.id, {
        ...(saved.senderName != null ? { senderName: saved.senderName } : {}),
        replyTo: saved.replyTo ?? baseline.replyTo,
        defaultNewSignature: saved.defaultNewSignature ?? baseline.defaultNewSignature,
        defaultReplySignature: saved.defaultReplySignature ?? baseline.defaultReplySignature,
      });
      close();
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : '保存账户设置失败，请稍后重试。');
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal title="账户设置" close={close} width="wide" bodyLayout="flush">
      <form onSubmit={save} className="grid min-w-0 gap-4 p-5 text-sm">
        <MailboxDialogIdentity
          account={account}
          sample={sample}
          statusBadge={
            <Badge variant={sample ? 'secondary' : account.authStatus === 'reauth_required' ? 'warning-light' : 'success-light'} radius="full">
              {sample ? '示例' : account.authStatus === 'reauth_required' ? '需要重新授权' : '已授权'}
            </Badge>
          }
        />

        <Frame spacing="default">
          <FrameHeader>
            <FrameTitle>发件身份</FrameTitle>
          </FrameHeader>
          <FramePanel fit className="px-0! py-0!">
            <div className="divide-y divide-border">
              <div className="flex flex-wrap items-center justify-between gap-4 px-(--frame-panel-header-px) py-(--frame-panel-py)">
                <div className="min-w-0 shrink-0">
                  <label htmlFor="mailbox-account-sender-name" className="font-medium">
                    发件人名称
                  </label>
                  <small className="block text-xs text-muted-foreground">
                    仅用于搞钱办发信；留空不设置自定义名称。
                  </small>
                </div>
                <WorkspaceInput
                  id="mailbox-account-sender-name"
                  className="h-8 w-full rounded-[var(--radius-lg)] sm:max-w-72"
                  value={senderName}
                  disabled={!canEditName || pending}
                  placeholder={
                    canEditName
                      ? providerSenderName
                        ? `Gmail：${providerSenderName}`
                        : '不设置自定义名称'
                      : '当前邮箱暂不支持修改发件人名称'
                  }
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setSenderName(event.target.value)}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 px-(--frame-panel-header-px) py-(--frame-panel-py)">
                <div className="min-w-0 shrink-0">
                  <label htmlFor="mailbox-account-reply-to" className="font-medium">
                    回复地址（Reply-To）
                  </label>
                  <small className="block text-xs text-muted-foreground">
                    仅用于搞钱办发信；留空时使用邮件默认回复地址。
                  </small>
                </div>
                <WorkspaceInput
                  id="mailbox-account-reply-to"
                  type="email"
                  className="h-8 w-full rounded-[var(--radius-lg)] sm:max-w-72"
                  value={replyTo}
                  disabled={!canEditDefaults || pending}
                  placeholder="默认使用当前邮箱地址"
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setReplyTo(event.target.value)}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 px-(--frame-panel-header-px) py-(--frame-panel-py)">
                <div className="min-w-0 shrink-0">
                  <span className="font-medium">别名邮箱</span>
                  <small className="block text-xs text-muted-foreground">Gmail 已验证的发件别名</small>
                </div>
                {aliasesState === 'loading' ? (
                  <div
                    aria-busy="true"
                    aria-label="正在读取别名邮箱"
                    className="flex h-5 items-center"
                  >
                    <Skeleton className="h-3 w-28 motion-reduce:animate-none" aria-hidden="true" />
                  </div>
                ) : aliasesState === 'error' ? (
                  <span className="text-xs text-muted-foreground">暂无法获取别名邮箱</span>
                ) : aliases.length > 0 ? (
                  <div className="flex flex-wrap justify-end gap-2">
                    {aliases.map((email) => (
                      <Badge key={email} variant="secondary" radius="full">
                        {email}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground">没有已验证的发件别名</span>
                )}
              </div>
            </div>
          </FramePanel>
        </Frame>

        <Frame spacing="default">
          <FrameHeader>
            <div className="flex items-center justify-between gap-2">
              <FrameTitle>邮件签名</FrameTitle>
              {canEditSignature && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="cursor-pointer text-muted-foreground hover:text-foreground"
                  onClick={() => onEditSignature?.()}
                >
                  {hasSignature ? '编辑签名' : '+ 新建签名'}
                </Button>
              )}
            </div>
          </FrameHeader>
          <FramePanel fit className="px-0! py-0!">
            <div className="divide-y divide-border">
              {hasSignature ? (
                <div className="px-(--frame-panel-header-px) py-(--frame-panel-py)">
                  <MailSignaturePreview signature={account.signatureHtml} />
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-2 px-(--frame-panel-header-px) py-5 text-center text-muted-foreground">
                  <Signature className="size-5" strokeWidth={1.6} aria-hidden="true" />
                  <span className="text-xs">尚未设置邮件签名</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-4 px-(--frame-panel-header-px) py-(--frame-panel-py)">
                <div className="min-w-0">
                  <span className="font-medium">新邮件默认签名</span>
                  <small className="block text-xs text-muted-foreground">
                    新建邮件时是否自动附加当前默认签名。
                  </small>
                </div>
                {canEditDefaults ? (
                  <AccountChoice
                    label="新邮件默认签名"
                    options={signatureModeOptions}
                    value={hasSignature ? defaultNewSignature : 'none'}
                    onChange={setDefaultNewSignature}
                  />
                ) : (
                  <Badge variant="secondary" radius="full">
                    {hasSignature && defaultNewSignature === 'default' ? signatureLabel : '无签名'}
                  </Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 px-(--frame-panel-header-px) py-(--frame-panel-py)">
                <div className="min-w-0">
                  <span className="font-medium">回复及转发默认签名</span>
                  <small className="block text-xs text-muted-foreground">
                    回复或转发邮件时是否自动附加当前默认签名。
                  </small>
                </div>
                {canEditDefaults ? (
                  <AccountChoice
                    label="回复及转发默认签名"
                    options={signatureModeOptions}
                    value={hasSignature ? defaultReplySignature : 'none'}
                    onChange={setDefaultReplySignature}
                  />
                ) : (
                  <Badge variant="secondary" radius="full">
                    {hasSignature && defaultReplySignature === 'default' ? signatureLabel : '无签名'}
                  </Badge>
                )}
              </div>
            </div>
          </FramePanel>
        </Frame>

        {error && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        )}

        <DialogFooter className="mx-0 mb-0 rounded-none border-t border-border bg-transparent px-0 pt-3 pb-0">
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={close}>
            取消
          </Button>
          {canSave && (
            <Button type="submit" size="sm" className="cursor-pointer" disabled={pending}>
              {pending ? <><Spinner aria-hidden="true" />正在保存…</> : '保存设置'}
            </Button>
          )}
        </DialogFooter>
      </form>
    </Modal>
  );
}

export interface MailboxConnectionDetailsProps {
  account: MailboxAccount;
  sample: boolean;
  onReconnect?: () => void;
  reconnecting: boolean;
  onChecked: (value: string) => void;
  onRemoved: (id: string) => void;
  onUpdated?: (id: string, data: Partial<MailboxAccount>) => void;
}

export function MailboxConnectionDetails({
  account,
  sample,
  onReconnect,
  reconnecting,
  onChecked,
  onRemoved,
  onUpdated,
}: MailboxConnectionDetailsProps) {
  const [view, setView] = useState<'settings' | 'details' | 'disconnect' | 'signature' | null>(null);
  const [lastTest, setLastTest] = useState<ConnectionTestResult | null>(null);
  const { status: syncStatus, pending: syncPending, resync } = useMailSyncStatus(
    account.id,
  );
  const close = (): void => setView(null);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`邮箱操作：${account.email}`}
          title="邮箱操作"
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className="mx-thread-more-btn cursor-pointer rounded-full"
            />
          }
        >
          <Ellipsis className="size-3.5" strokeWidth={1.6} aria-hidden="true" />
        </DropdownMenuTrigger>
        <WorkspaceMenuContent align="end">
          {(account.canSetSenderName ||
            account.canSetSenderDefaults ||
            account.canSetSignature) && (
            <WorkspaceMenuItem
              icon={SlidersHorizontal}
              label="账户设置"
              onClick={() => setView('settings')}
            />
          )}
          <WorkspaceMenuItem icon={Info} label="连接详情" onClick={() => setView('details')} />
          <WorkspaceMenuItem
            icon={RotateCw}
            label={syncPending ? '正在启动…' : '重新同步'}
            disabled={
              sample ||
              syncPending ||
              syncStatus?.enabled !== true ||
              isSyncInProgress(syncStatus) ||
              syncStatus?.state === 'failed'
            }
            onClick={resync}
          />
          {onReconnect && (
            <WorkspaceMenuItem
              icon={RefreshCw}
              label="重新授权"
              disabled={reconnecting}
              onClick={onReconnect}
            />
          )}
          {account.canDisconnect && (
            <>
              <DropdownMenuSeparator />
              <WorkspaceMenuItem
                icon={Trash2}
                label="删除邮箱连接"
                variant="destructive"
                onClick={() => setView('disconnect')}
              />
            </>
          )}
        </WorkspaceMenuContent>
      </DropdownMenu>
      {view === 'disconnect' ? (
        <DisconnectMailboxDialog
          account={account}
          sample={sample}
          close={close}
          onRemoved={onRemoved}
        />
      ) : view === 'settings' ? (
        <AccountSettingsDialog
          account={account}
          sample={sample}
          close={close}
          onUpdated={onUpdated}
          onEditSignature={() => setView('signature')}
        />
      ) : view === 'signature' ? (
        <MailboxSignatureEditor
          account={account}
          sample={sample}
          saveSignature={
            sample ? async (_id: string, signatureHtml: string) => ({ signatureHtml }) : undefined
          }
          close={() => setView('settings')}
          onSaved={(id: string, signatureHtml: string) => {
            onUpdated?.(id, { signatureHtml });
            setView('settings');
          }}
        />
      ) : (
        view && (
          <ConnectionReport
            account={account}
            sample={sample}
            close={close}
            onChecked={onChecked}
            lastTest={lastTest}
            onTestResult={setLastTest}
          />
        )
      )}
    </>
  );
}
