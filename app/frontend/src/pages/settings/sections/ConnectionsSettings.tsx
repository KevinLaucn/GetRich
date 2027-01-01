import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { AlertCircle, Blocks, CheckCircle2, Link2 } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  WorkspaceTabs,
  WorkspaceTabPanel,
  WorkspaceTabList,
  WorkspaceTab,
} from '@/components/common/WorkspaceTabs';
import { Frame, FramePanel } from '@/components/reui/frame';
import { navigateTo, subscribeToPath } from '@/lib/browser-navigation';
import { appQueryClient, queryKeys } from '@/lib/query-client';
import { integrationCategories, integrationCategoryFromLocation, listIntegrationCatalog, showZernioSettings } from '@/config/integrations';
import {
  getLifecycleSummary,
  integrationStatuses,
  refreshIntegrationAfterWrite,
  setIntegrationEnabled,
  summarizeIntegration,
  type IntegrationStatusEntry,
} from '@/services/integrations/connection-state';
import { usesAccountApi } from '@/services/auth/account-session';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { IntegrationCard, type IntegrationCardApp } from '@/features/integrations/IntegrationCard';
import {
  AmazonAdsSettingsDialog,
  AmazonSpApiSettingsDialog,
  EtsySettingsDialog,
  MedusaSettingsDialog,
} from '@/features/integrations/CommerceSettingsDialogs';
import { FrankfurterSettingsDialog } from '@/features/integrations/FrankfurterSettingsDialog';
import { GmailSettingsDialog } from '@/features/integrations/GmailSettingsDialog';
import { GoogleTranslateSettingsDialog } from '@/features/integrations/GoogleTranslateSettingsDialog';
import { WeChatBotCard } from '@/features/integrations/WeChatBotCard';
import {
  FedExSettingsDialog,
  UpsSettingsDialog,
  YunTuSettingsDialog,
} from '@/features/integrations/ShippingSettingsDialogs';
import { CodexSettingsDialog } from '@/features/integrations/codex/CodexSettingsDialog';
import { ProviderConnectionCard } from '@/features/integrations/ProviderConnectionCard';
import type {
  GmailIntegrationConfigurationResponse,
  IntegrationLifecycleListResponse,
} from '@/services/http-client';
import type { ZernioCheckResult } from '@/services/integrations/zernio';
import { readMailAuthOutcome } from '@/features/mail/mailbox-auth-outcome';
import { settingsSectionPath } from '../settings-sections';

const VaultwardenSettingsDialog = lazy(() => import('@/features/integrations/VaultwardenSettingsDialog').then(({ VaultwardenSettingsDialog }) => ({ default: VaultwardenSettingsDialog })));
const dotPatternCells = Array.from({ length: 144 }, (_, index) => {
  const row = Math.floor(index / 12);
  const col = index % 12;
  const opacity = (0.12 + (((row * 17 + col * 31 + 7) % 41) / 100)).toFixed(3);
  return { x: col * 4, y: row * 4, opacity };
});

function SummaryCardBackdrop() {
  const id = useId().replace(/:/g, '');
  const width = 240;
  const height = 136;
  const patternId = `${id}-pattern`;
  const maskId = `${id}-mask`;
  const gradientId = `${id}-gradient`;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 [--card-dot-pattern-fill:var(--color-foreground)] [--card-dot-pattern-opacity:0.12] dark:[--card-dot-pattern-opacity:0.2]"
    >
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="size-full"
        fill="none"
        preserveAspectRatio="none"
        shapeRendering="crispEdges"
        xmlns="http://www.w3.org/2000/svg"
        style={{ opacity: 'var(--card-dot-pattern-opacity)' }}
      >
        <defs>
          <mask
            id={maskId}
            style={{ maskType: 'alpha' }}
            maskUnits="userSpaceOnUse"
            x="0"
            y="0"
            width={width}
            height={height}
          >
            <rect width={width} height={height} fill={`url(#${gradientId})`} />
          </mask>
          <linearGradient
            id={gradientId}
            x1="0"
            y1="0"
            x2="83.8613"
            y2="95.7483"
            gradientUnits="userSpaceOnUse"
          >
            <stop stopColor="white" />
            <stop offset="0.538873" stopColor="white" />
            <stop offset="1" stopColor="white" stopOpacity="0" />
          </linearGradient>
          <pattern
            id={patternId}
            patternUnits="userSpaceOnUse"
            viewBox="0 0 48 48"
            width="48"
            height="48"
          >
            <g fill="var(--card-dot-pattern-fill)">
              {dotPatternCells.map(({ x, y, opacity }) => (
                <rect key={`${x}-${y}`} x={x} y={y} width="2" height="2" fillOpacity={opacity} />
              ))}
            </g>
          </pattern>
        </defs>
        <g mask={`url(#${maskId})`}>
          <rect width={width} height={height} fill={`url(#${patternId})`} />
        </g>
      </svg>
    </div>
  );
}

type IntegrationStatusFilter = 'total' | 'connected' | 'healthy' | 'error';

interface IntegrationAppSummary {
  id: string;
  category: string;
  connectionStatus?: IntegrationCardApp['connectionStatus'];
  connected?: boolean;
  [key: string]: unknown;
}

interface FrankfurterConfig {
  enabled: boolean;
  enabledAssets: readonly unknown[];
  baseCurrency: string;
}

interface IntegrationSnapshot {
  frankfurter?: IntegrationStatusEntry<FrankfurterConfig>;
  zernio?: IntegrationStatusEntry<ZernioCheckResult>;
  gmail?: IntegrationStatusEntry<GmailIntegrationConfigurationResponse>;
  lifecycle?: IntegrationStatusEntry<IntegrationLifecycleListResponse>;
  [key: string]: IntegrationStatusEntry<unknown> | undefined;
}

export interface ConnectionsSettingsProps {
  section: string;
  dataSource: string;
  isSuperAdmin: boolean;
}

const readSearch = (): string => window.location.search;

function selectCategory(category: string): void {
  const directory = settingsSectionPath('connections');
  navigateTo(
    category === 'all' ? directory : `${directory}?category=${encodeURIComponent(category)}`,
  );
}

function matchesStatusFilter(
  { connectionStatus: status, connected }: Pick<IntegrationAppSummary, 'connectionStatus' | 'connected'>,
  filter: IntegrationStatusFilter,
): boolean {
  if (filter === 'connected') return Boolean(connected);
  if (filter === 'healthy') return status === 'healthy';
  if (filter === 'error') return status === 'error' || status === 'auth_expired';
  return true;
}

export function ConnectionsSettings({ section, dataSource, isSuperAdmin }: ConnectionsSettingsProps) {
  const search = useSyncExternalStore(subscribeToPath, readSearch);
  const legacyMailbox =
    section === 'connections' && new URLSearchParams(search).get('category') === 'mail';
  const [vaultwardenDialogOpen, setVaultwardenDialogOpen] = useState(false);
  const [activatedCard, setActivatedCard] = useState<{ providerId: string; search: string } | null>(null);
  const activeProvider = activatedCard?.search === search ? activatedCard.providerId : null;
  const live = dataSource === 'live' && usesAccountApi;
  const snapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  ) as IntegrationSnapshot;
  const [statusFilter, setStatusFilter] = useState<IntegrationStatusFilter>('total');
  const [frankfurterBusy, setFrankfurterBusy] = useState<boolean>(false);
  const [frankfurterError, setFrankfurterError] = useState<string>('');
  const [codexBusy, setCodexBusy] = useState<boolean>(false);
  const busyToggles = useRef(new Set<string>());
  const [toggleBusyIds, setToggleBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const frankfurterConfig = live ? snapshot.frankfurter?.data ?? null : null;
  const zernioEntry = showZernioSettings && live && isSuperAdmin ? snapshot.zernio : undefined;
  const gmailEntry = live && isSuperAdmin ? snapshot.gmail : undefined;
  const targetService = new URLSearchParams(search).get('service');
  useEffect(() => {
    if (showZernioSettings || legacyMailbox || targetService !== 'zernio') return;
    const location = new URL(window.location.href);
    location.searchParams.delete('service');
    navigateTo(location.pathname + location.search + location.hash, { replace: true });
  }, [targetService, legacyMailbox]);
  const [gmailDialogOpen, setGmailDialogOpen] = useState<boolean>(targetService === 'gmail');
  const [gmailBusy, setGmailBusy] = useState<boolean>(false);

  useEffect(() => {
    if (targetService === 'gmail' && live && isSuperAdmin) {
      setGmailDialogOpen(true);
    }
  }, [targetService, live, isSuperAdmin]);
  const oauthOutcome = (targetService === 'etsy' || targetService === 'amazon-ads')
    ? new URLSearchParams(search).get('oauth')
    : null;
  const gmailDetail = gmailEntry?.error ? '无法读取配置'
    : gmailEntry?.pending ? '正在读取配置…'
    : gmailEntry?.data?.configured
      ? gmailEntry.data.enabled === false
        ? '已停用 · 保留配置'
        : gmailEntry.data.pubsubEnabled
          ? 'OAuth 已配置 · Pub/Sub 推送开启'
          : 'OAuth 凭据已保存 · 增量轮询'
      : '尚未配置 OAuth 凭据';
  const zernioState = zernioEntry?.data?.state;
  const zernioDetail = zernioEntry?.pending ? '正在检测连接…'
    : zernioState === 'verified'
      ? Number(zernioEntry?.data && 'connectedCount' in zernioEntry.data ? zernioEntry.data.connectedCount : 0) > 0
        ? `已授权 ${(zernioEntry?.data as { connectedCount: number }).connectedCount} 个社媒账号`
        : '凭据有效 · 暂未授权社媒账号'
    : zernioState === 'disabled' ? '已停用 · 保留配置'
    : zernioState === 'not_configured' ? '尚未配置 API Key'
    : zernioState === 'invalid_key' ? 'API Key 无效，请重新配置'
    : zernioState === 'insufficient_access' ? '凭据权限不足'
    : zernioState === 'billing_required' ? '请检查 Zernio 工作区账单状态'
    : zernioState === 'rate_limited' ? '请求过于频繁，请稍后重试'
    : zernioState === 'unavailable' ? '暂时无法连接 Zernio'
    : zernioState === 'admin_required' ? '仅管理员可查看连接状态'
    : zernioState === 'login_required' ? '请重新登录后查看'
    : undefined;

  const frankfurterLifecycle = live ? getLifecycleSummary(snapshot, 'frankfurter') : undefined;

  async function toggleFrankfurter(enabled: boolean): Promise<void> {
    if (frankfurterBusy || !live || !frankfurterConfig) return;
    setFrankfurterBusy(true);
    setFrankfurterError('');
    try {
      await setIntegrationEnabled('frankfurter', enabled, frankfurterLifecycle?.revision);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      setFrankfurterError(
        code === 'integration_changed'
          ? '配置已在其他窗口更新，请刷新后重试。'
          : '未能更新 Frankfurter 启用状态，请重试。',
      );
    } finally {
      setFrankfurterBusy(false);
    }
  }

  async function toggleService(providerId: string, enabled: boolean, revision?: string): Promise<void> {
    if (!live || !isSuperAdmin || busyToggles.current.has(providerId)) return;
    const generation = integrationStatuses.getGeneration();
    busyToggles.current.add(providerId);
    setToggleBusyIds(new Set(busyToggles.current));
    try {
      const current = getLifecycleSummary(integrationStatuses.getSnapshot(), providerId);
      await setIntegrationEnabled(providerId, enabled, revision ?? current?.revision);
    } catch (error) {
      if (generation !== integrationStatuses.getGeneration()) return;
      const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
      notify.error({ title: code === 'integration_changed'
        ? '配置已在其他窗口更新，请核对当前状态后重试。'
        : '未能更新服务启用状态，请重试。' });
    } finally {
      busyToggles.current.delete(providerId);
      setToggleBusyIds(new Set(busyToggles.current));
    }
  }

  useEffect(() => {
    if (!legacyMailbox) return;
    const outcome = readMailAuthOutcome(search);
    const target = settingsSectionPath('mail');
    navigateTo(outcome ? `${target}?gmail=${encodeURIComponent(outcome)}` : target, {
      replace: true,
    });
  }, [legacyMailbox, search]);

  useEffect(() => {
    if (!live || legacyMailbox) return;
    void integrationStatuses.refresh('lifecycle');
    void integrationStatuses.refresh('frankfurter');
    if (isSuperAdmin) {
      void integrationStatuses.refresh('gmail');
      if (showZernioSettings) void integrationStatuses.refresh('zernio');
    }
  }, [live, legacyMailbox, isSuperAdmin]);

  useEffect(() => {
    if (!live || !isSuperAdmin || !oauthOutcome) return;
    void refreshIntegrationAfterWrite('lifecycle');
    const provider = targetService === 'etsy' ? 'Etsy' : 'Amazon Ads';
    if (oauthOutcome === 'connected') {
      notify.success({ id: 'integration-oauth-result', title: `${provider} 授权已完成。` });
    } else {
      let detail = '授权或账号验证未完成，请检查配置，或在弹窗中重新验证。';
      if (oauthOutcome === 'denied') detail = '授权已取消，可重新发起授权。';
      else if (oauthOutcome === 'state_expired') detail = '授权请求已过期，请重新发起授权。';
      else if (oauthOutcome === 'disabled') detail = '集成服务已停用，请启用后重新发起授权。';
      else if (oauthOutcome === 'save_conflict') detail = '授权期间配置已变更，请核对后重新授权。';
      else if (oauthOutcome === 'insufficient_access') detail = '账号权限不足，请核对授权范围。';
      else if (oauthOutcome === 'unavailable' || oauthOutcome === 'rate_limited') {
        detail = '服务暂时无法完成授权或验证，请稍后重试。';
      }
      notify.error({ id: 'integration-oauth-result', title: `${provider}：${detail}` });
    }
    const location = new URL(window.location.href);
    location.searchParams.delete('oauth');
    navigateTo(location.pathname + location.search + location.hash, { replace: true });
  }, [isSuperAdmin, live, oauthOutcome, targetService]);

  useEffect(() => {
    const outcome = new URLSearchParams(search).get('meta');
    if (!live || !isSuperAdmin || !outcome) return;
    if (outcome === 'facebook_pending_verification' || outcome === 'instagram_pending_verification') {
      notify.info({ id: 'meta-oauth-result', title: 'Meta 授权已完成；等待消息接入验证。' });
    } else if (outcome === 'facebook_connected' || outcome === 'instagram_connected') {
      notify.success({ id: 'meta-oauth-result', title: 'Meta 授权已完成，请核对连接状态。' });
    } else {
      const reason = outcome === 'denied' ? '授权已取消。'
        : ['expired', 'invalid_state', 'configuration_changed'].includes(outcome)
          ? '授权请求已过期或配置已变更，请重新发起。'
          : '授权或消息订阅验证失败，请检查配置后重试。';
      notify.error({ id: 'meta-oauth-result', title: 'Meta：' + reason });
    }
    navigateTo(settingsSectionPath('chat'), { replace: true });
  }, [isSuperAdmin, live, search]);

  const selected = integrationCategoryFromLocation(section, search);
  const allApps: IntegrationAppSummary[] = listIntegrationCatalog()
    .filter((app) => showZernioSettings || app.id !== 'zernio')
    .map((app: { id: string }) =>
      summarizeIntegration(
        app,
        app.id === 'zernio' ? zernioEntry : app.id === 'gmail' ? gmailEntry : live ? snapshot[app.id] : undefined,
        live ? getLifecycleSummary(snapshot, app.id) : undefined,
      ) as IntegrationAppSummary,
    );
  const totalCount = allApps.length;
  const connectedCount = allApps.filter((app) => matchesStatusFilter(app, 'connected')).length;
  const healthyCount = allApps.filter((app) => matchesStatusFilter(app, 'healthy')).length;
  const errorCount = allApps.filter((app) => matchesStatusFilter(app, 'error')).length;

  const summaryMetrics = [
    {
      id: 'total' as const,
      label: '全部服务',
      value: totalCount,
      valueClass: 'text-foreground',
      icon: Blocks,
      iconClass: 'text-muted-foreground',
    },
    {
      id: 'connected' as const,
      label: '已连接',
      value: connectedCount,
      valueClass: 'text-foreground',
      icon: Link2,
      iconClass: 'text-muted-foreground',
    },
    {
      id: 'healthy' as const,
      label: '运行正常',
      value: healthyCount,
      valueClass: 'text-success',
      icon: CheckCircle2,
      iconClass: 'text-success',
    },
    {
      id: 'error' as const,
      label: '连接异常',
      value: errorCount,
      valueClass: 'text-destructive',
      icon: AlertCircle,
      iconClass: 'text-destructive',
    },
  ];

  const handleSelectMetric = useCallback(
    (metricId: IntegrationStatusFilter) => {
      const next = metricId === 'total' || statusFilter === metricId ? 'total' : metricId;
      setStatusFilter(next);
      if (selected !== 'all') {
        selectCategory('all');
      }
    },
    [selected, statusFilter],
  );

  const activeMetric = summaryMetrics.find((item) => item.id === statusFilter);
  if (legacyMailbox) return null;

  return (
    <div
      className="@container flex min-w-0 flex-col gap-5"
      onClickCapture={(event) => {
        if (!(event.target instanceof Element) || !event.target.closest('button')) return;
        const card = event.target.closest<HTMLElement>('[data-integration-provider]');
        const providerId = card?.dataset.integrationProvider;
        if (providerId && providerId !== activeProvider) setActivatedCard({ providerId, search });
      }}
    >
      <div className="grid grid-cols-2 gap-3 @sm:grid-cols-4">
        {summaryMetrics.map(({ id, label, value, valueClass, icon: Icon, iconClass }) => {
          const isActive = statusFilter === id;
          return (
            <Button
              key={id}
              type="button"
              variant="ghost"
              onClick={() => handleSelectMetric(id)}
              aria-pressed={isActive}
              className="h-auto w-full rounded-xl p-0 text-left font-normal hover:bg-transparent"
            >
              <Frame
                spacing="sm"
                data-active={isActive ? 'true' : undefined}
                className="integration-summary-frame w-full transition-colors hover:border-foreground/20"
              >
                <FramePanel className="relative isolate flex flex-col gap-2 overflow-hidden">
                  <SummaryCardBackdrop />
                  <div className="relative z-10 flex flex-col gap-2">
                    <div className="flex items-center gap-1.5">
                      <Icon aria-hidden="true" className={`size-3.5 shrink-0 ${iconClass}`} />
                      <span className="truncate text-xs text-muted-foreground">{label}</span>
                    </div>
                    <span className={`text-xl leading-tight font-semibold tabular-nums ${valueClass}`}>
                      {value}
                    </span>
                  </div>
                </FramePanel>
              </Frame>
            </Button>
          );
        })}
      </div>
      <WorkspaceTabs
        value={selected}
        onValueChange={selectCategory}
        className="min-w-0 gap-4"
      >
        <WorkspaceTabList
          density="comfortable"
          aria-label="集成分类"
          className="max-w-full flex-wrap justify-start"
        >
          {integrationCategories.map(({ id, label }) => (
            <WorkspaceTab key={id} value={id}>
              {label}
            </WorkspaceTab>
          ))}
        </WorkspaceTabList>
        {integrationCategories.map(({ id }) => {
          const matchingApps =
            selected === id
              ? allApps.filter((app) =>
                  (id === 'all' || app.category === id) && matchesStatusFilter(app, statusFilter),
                )
              : [];
          const filteredApps =
            id === 'all'
              ? matchingApps.sort(
                  (a, b) => Number(Boolean(b.connected)) - Number(Boolean(a.connected)),
                )
              : matchingApps;

          return (
            <WorkspaceTabPanel key={id} value={id}>
              {selected === id && filteredApps.length === 0 ? (
                <Empty className="border bg-card/40 py-10">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      {activeMetric ? (
                        <activeMetric.icon className={activeMetric.iconClass} />
                      ) : (
                        <Blocks className="text-muted-foreground" />
                      )}
                    </EmptyMedia>
                    <EmptyTitle>
                      暂无「{activeMetric?.label ?? '当前筛选'}」状态的服务
                    </EmptyTitle>
                    <EmptyDescription>
                      当前分类下暂无符合该状态的服务。
                    </EmptyDescription>
                  </EmptyHeader>
                  {statusFilter !== 'total' ? (
                    <EmptyContent>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setStatusFilter('total')}
                      >
                        查看全部服务
                      </Button>
                    </EmptyContent>
                  ) : null}
                </Empty>
              ) : (
                <div className="grid grid-cols-1 gap-5 @sm:grid-cols-2 @2xl:grid-cols-3">
                  {filteredApps.map((app) =>
                    app.id === 'vaultwarden' ? (
                      <IntegrationCard key={dataSource + app.id} app={app}
                        statusDetail={!live ? '示例模式' : !app.configured ? '尚未配置保险库' : app.enabled === false ? '已停用 · 保留配置及凭据' : app.connectionStatus === 'healthy' ? '服务已验证 · 账号单独登录' : '已配置 · 待验证'}
                        connectionControls={live && isSuperAdmin ? <>
                          <Button variant="outline" size="sm" radius="lg" onClick={() => setVaultwardenDialogOpen(true)}>
                            {app.configured ? '配置' : '连接'}
                          </Button>
                          {app.configured ? (
                            <Switch
                              checked={app.enabled !== false}
                              disabled={toggleBusyIds.has(app.id)}
                              onCheckedChange={(checked: boolean) => void toggleService(app.id, checked)}
                              aria-label="启用 Vaultwarden"
                            />
                          ) : null}
                          {vaultwardenDialogOpen && <Suspense fallback={<Spinner />}><VaultwardenSettingsDialog close={() => setVaultwardenDialogOpen(false)} /></Suspense>}
                        </> : null}
                      />
                    ) : app.id === 'gmail' ? (
                      <IntegrationCard
                        key={dataSource + app.id}
                        app={app}
                        statusDetail={!live ? '示例模式' : gmailDetail}
                        connectionControls={
                          live && isSuperAdmin ? (
                            <>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                radius="lg"
                                onClick={() => setGmailDialogOpen(true)}
                              >
                                {gmailEntry?.data?.configured ? '配置' : '连接'}
                              </Button>
                              {gmailEntry?.data?.configured ? (
                                <Switch
                                  checked={gmailEntry.data.enabled !== false}
                                  disabled={gmailBusy}
                                  onCheckedChange={async (checked: boolean) => {
                                    setGmailBusy(true);
                                    try {
                                      await setIntegrationEnabled('gmail', checked, gmailEntry.data?.revision ?? undefined);
                                    } catch {
                                      notify.error({ title: '未能更新 Gmail 启用状态，请重试。' });
                                    } finally {
                                      setGmailBusy(false);
                                    }
                                  }}
                                  aria-label="启用 Gmail"
                                />
                              ) : null}
                              <GmailSettingsDialog
                                app={app}
                                open={gmailDialogOpen}
                                onOpenChange={setGmailDialogOpen}
                              />
                            </>
                          ) : null
                        }
                      />
                    ) : app.id === 'zernio' ? (
                      <ProviderConnectionCard
                        key={dataSource + app.id + (targetService ?? '')}
                        app={app}
                        provider="zernio"
                        canManage={live && isSuperAdmin}
                        initiallyOpen={targetService === app.id}
                        statusDetail={zernioDetail}
                      />
                    ) : app.id === 'openai-codex' ? (
                      <IntegrationCard
                        key={dataSource + app.id}
                        app={app}
                        statusDetail={
                          !live
                            ? '示例模式'
                            : app.enabled === false
                              ? app.configured
                                ? '已停用 · 保留授权'
                                : '已停用'
                              : app.connectionStatus === 'healthy'
                                ? '已连接 · 运行时可用'
                                : app.connectionStatus === 'auth_expired'
                                  ? 'ChatGPT 授权已过期'
                                  : app.connectionStatus === 'error'
                                    ? '运行时或额度异常'
                                    : '尚未连接 ChatGPT 账号'
                        }
                        connectionControls={
                          <>
                            <CodexSettingsDialog
                              app={app}
                              live={live && isSuperAdmin}
                              scope={dataSource}
                            />
                            {live && isSuperAdmin ? (
                              <Switch
                                checked={app.enabled !== false}
                                disabled={codexBusy}
                                onCheckedChange={async (checked: boolean) => {
                                  setCodexBusy(true);
                                  try {
                                    await setIntegrationEnabled('openai-codex', checked, getLifecycleSummary(integrationStatuses.getSnapshot(), 'openai-codex')?.revision);
                                    await Promise.all([
                                      refreshIntegrationAfterWrite('lifecycle'),
                                      appQueryClient.invalidateQueries({
                                        queryKey: queryKeys.integrations.codexStatus(dataSource),
                                      }),
                                      appQueryClient.invalidateQueries({
                                        queryKey: queryKeys.integrations.codexUsage(dataSource),
                                      }),
                                    ]);
                                  } catch {
                                    notify.error({ title: '未能更新服务启用状态，请重试。' });
                                  } finally {
                                    setCodexBusy(false);
                                  }
                                }}
                                aria-label="启用 OpenAI Codex"
                              />
                            ) : null}
                          </>
                        }
                      />
                    ) : app.id === 'frankfurter' ? (
                      <IntegrationCard
                        key={dataSource + app.id}
                        app={app}
                        statusDetail={
                          frankfurterConfig?.enabled
                            ? `已启用 ${frankfurterConfig.enabledAssets.length} 项资产 · 基准 ${frankfurterConfig.baseCurrency}`
                            : frankfurterConfig ? '尚未启用' : snapshot.frankfurter?.error && live ? '无法读取配置' : undefined
                        }
                        connectionControls={
                          <>
                            <FrankfurterSettingsDialog app={app} live={live} />
                            {frankfurterConfig ? (
                              <Switch
                                checked={frankfurterConfig.enabled}
                                disabled={frankfurterBusy}
                                onCheckedChange={toggleFrankfurter}
                                aria-label="启用 Frankfurter"
                              />
                            ) : null}
                            {frankfurterError ? <small role="alert" className="text-destructive">{frankfurterError}</small> : null}
                          </>
                        }
                      />
                    ) : app.id === 'wechat-bot' ? (
                      <WeChatBotCard
                        key={dataSource + app.id + (targetService ?? '')}
                        app={app}
                        live={live}
                        canManage={live && isSuperAdmin}
                        active={activeProvider === null || activeProvider === app.id}
                        initiallyOpen={targetService === app.id}
                        toggling={toggleBusyIds.has(app.id)}
                        onToggle={(checked, revision) => toggleService(app.id, checked, revision)}
                      />
                    ) : app.id === 'google-translate' ? (
                      <IntegrationCard
                        key={dataSource + app.id + (targetService ?? '')}
                        app={app}
                        statusDetail={
                          !live
                            ? '示例模式'
                            : !isSuperAdmin
                              ? '仅管理员可配置'
                              : app.configured
                                ? app.enabled === false
                                  ? '已停用 · 保留凭据'
                                  : app.connectionStatus === 'healthy'
                                    ? 'Cloud Translation v2 已连通'
                                    : app.connectionStatus === 'error'
                                      ? '验证失败，请检查密钥或限额'
                                      : '凭据已保存 · 待验证'
                                : '尚未配置 API Key'
                        }
                        connectionControls={
                          <>
                            <GoogleTranslateSettingsDialog
                              app={app}
                              canManage={live && isSuperAdmin}
                              initiallyOpen={targetService === app.id}
                            />
                            {live && isSuperAdmin && app.configured ? (
                              <Switch
                                checked={app.enabled !== false}
                                disabled={toggleBusyIds.has(app.id)}
                                onCheckedChange={(checked: boolean) => void toggleService(app.id, checked)}
                                aria-label="启用 Google Translate"
                              />
                            ) : null}
                          </>
                        }
                      />
                    ) : app.id === 'amazon-sp-api' ||
                      app.id === 'amazon-ads' ||
                      app.id === 'etsy' ||
                      app.id === 'medusa' ? (
                      <IntegrationCard
                        key={dataSource + app.id}
                        app={app}
                        statusDetail={
                          !live
                            ? '示例模式'
                            : !isSuperAdmin
                              ? '仅管理员可配置'
                              : app.configured
                                ? app.enabled === false
                                  ? '已停用 · 保留凭据'
                                  : app.connectionStatus === 'healthy'
                                    ? '只读验证通过'
                                    : app.connectionStatus === 'error' ||
                                        app.connectionStatus === 'auth_expired'
                                      ? '验证失败，请检查凭据或授权'
                                      : '凭据已保存 · 待授权/验证'
                                : '尚未配置凭据'
                        }
                        connectionControls={
                          <>
                            {app.id === 'amazon-sp-api' ? (
                              <AmazonSpApiSettingsDialog
                                app={app}
                                canManage={live && isSuperAdmin}
                                active={activeProvider === null || activeProvider === app.id}
                                initiallyOpen={targetService === app.id}
                              />
                            ) : app.id === 'amazon-ads' ? (
                              <AmazonAdsSettingsDialog
                                app={app}
                                canManage={live && isSuperAdmin}
                                active={activeProvider === null || activeProvider === app.id}
                                initiallyOpen={targetService === app.id}
                              />
                            ) : app.id === 'etsy' ? (
                              <EtsySettingsDialog
                                app={app}
                                canManage={live && isSuperAdmin}
                                active={activeProvider === null || activeProvider === app.id}
                                initiallyOpen={targetService === app.id}
                              />
                            ) : (
                              <MedusaSettingsDialog
                                app={app}
                                canManage={live && isSuperAdmin}
                                initiallyOpen={targetService === app.id}
                              />
                            )}
                            {live && isSuperAdmin && app.configured ? (
                              <Switch
                                checked={app.enabled !== false}
                                disabled={toggleBusyIds.has(app.id)}
                                onCheckedChange={(checked: boolean) => void toggleService(app.id, checked)}
                                aria-label={`启用 ${app.name ?? app.id}`}
                              />
                            ) : null}
                          </>
                        }
                      />
                    ) : app.id === 'fedex' || app.id === 'ups' || app.id === 'yuntu' ? (
                      <IntegrationCard
                        key={dataSource + app.id}
                        app={app}
                        statusDetail={
                          !live
                            ? '示例模式'
                            : !isSuperAdmin
                              ? '仅管理员可配置'
                              : app.configured
                                ? app.enabled === false
                                  ? '已停用 · 保留凭据'
                                  : app.connectionStatus === 'healthy'
                                    ? '认证通过 · 可查询运费'
                                    : app.connectionStatus === 'error'
                                      ? '认证失败，请检查凭据或环境'
                                      : '凭据已保存 · 待验证'
                                : '尚未配置凭据'
                        }
                        connectionControls={
                          <>
                            {app.id === 'fedex' ? (
                              <FedExSettingsDialog
                                app={app}
                                canManage={live && isSuperAdmin}
                                initiallyOpen={targetService === app.id}
                              />
                            ) : app.id === 'ups' ? (
                              <UpsSettingsDialog
                                app={app}
                                canManage={live && isSuperAdmin}
                                initiallyOpen={targetService === app.id}
                              />
                            ) : (
                              <YunTuSettingsDialog
                                app={app}
                                canManage={live && isSuperAdmin}
                                initiallyOpen={targetService === app.id}
                              />
                            )}
                            {live && isSuperAdmin && app.configured ? (
                              <Switch
                                checked={app.enabled !== false}
                                disabled={toggleBusyIds.has(app.id)}
                                onCheckedChange={(checked: boolean) => void toggleService(app.id, checked)}
                                aria-label={`启用 ${app.name ?? app.id}`}
                              />
                            ) : null}
                          </>
                        }
                      />
                    ) : (
                      <IntegrationCard key={app.id} app={app} />
                    ),
                  )}
                </div>
              )}
            </WorkspaceTabPanel>
          );
        })}
      </WorkspaceTabs>
    </div>
  );
}
