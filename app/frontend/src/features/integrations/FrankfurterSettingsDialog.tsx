import { cn } from 'cn';
import { DateTimeText } from '@/components/common/datetime';
import { Fragment, useEffect, useState, type KeyboardEvent } from 'react';
import { ChevronDown, CircleAlert, CircleCheck, PlugZap } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { getMemoryCacheScope } from '@/lib/query-client';
import { WorkspaceDialogContent } from '@/components/common/WorkspaceDialogContent';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxSeparator,
  ComboboxTrigger,
  ComboboxValue,
  useComboboxAnchor,
} from '@/components/ui/combobox';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WorkspaceInput, workspaceFieldSurface } from '@/components/common/WorkspaceField';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { frankfurterOptions } from '@/config/integrations/frankfurter';
import {
  readFrankfurterConfig,
  testFrankfurterConnection,
  updateFrankfurterConfig,
} from '@/services/integrations/connection-state';
import type { FrankfurterSettings } from '@/services/http-client';
import { IntegrationDialogIdentity, integrationDialogFooter } from './integration-dialog-chrome';
import type { IntegrationCardApp } from './IntegrationCard';

type FrankfurterTestResult = Awaited<ReturnType<typeof testFrankfurterConnection>>;

const frankfurterStatusLabels: Record<string, string> = {
  healthy: '运行正常',
  error: '连接异常',
  unverified: '待检测',
};

export interface FrankfurterSettingsDialogProps {
  app: IntegrationCardApp;
  live: boolean;
}

function FrankfurterSetupForm({ app, live }: FrankfurterSettingsDialogProps) {
  const setup = frankfurterOptions;
  const defaults = setup.defaultConfig;
  const [loading, setLoading] = useState(live);
  const [apiUrl, setApiUrl] = useState('');
  const [baseCurrency, setBaseCurrency] = useState(defaults.baseCurrency);
  const [enabledAssets, setEnabledAssets] = useState<string[]>(defaults.enabledAssets);
  const [saved, setSaved] = useState<FrankfurterSettings | null>(null);
  const [testResult, setTestResult] = useState<FrankfurterTestResult | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [assetQuery, setAssetQuery] = useState('');
  const anchor = useComboboxAnchor();

  useEffect(() => {
    if (!live) {
      setLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    setLoading(true);
    void readFrankfurterConfig(controller.signal)
      .then((config) => {
        if (controller.signal.aborted || !config) return;
        setApiUrl(config.apiUrl ?? '');
        setBaseCurrency(config.baseCurrency);
        setEnabledAssets(config.enabledAssets);
        setSaved(config);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLoadFailed(true);
          setError('暂时无法读取 Frankfurter 配置，请关闭后重试。');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [live]);

  const selectedAssets = enabledAssets.filter((code) => code !== baseCurrency);
  const savedMatches =
    saved?.apiUrl === apiUrl &&
    saved?.baseCurrency === baseCurrency &&
    saved.enabledAssets.filter((code) => code !== baseCurrency).length === selectedAssets.length &&
    selectedAssets.every((code) => saved.enabledAssets.includes(code));
  const lastStatus = testResult?.state ?? (savedMatches ? saved.lastStatus : 'unverified');
  const clearFeedback = () => {
    setTestResult(null);
    setError('');
  };

  const assetMap = new Map(
    setup.assetGroups.flatMap((group) =>
      group.items.map((item) => [item.code, { ...item, groupLabel: group.label }]),
    ),
  );
  const availableGroups = setup.assetGroups
    .map((group) => ({
      ...group,
      items: group.items.filter(({ code }) => code !== baseCurrency),
    }))
    .filter((group) => group.items.length > 0);
  const allAssetCodes = availableGroups.flatMap((group) => group.items.map((item) => item.code));
  const queryText = assetQuery.trim().toLowerCase();
  const filteredGroups = availableGroups
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          !queryText ||
          `${item.code} ${item.name} ${group.label}`.toLowerCase().includes(queryText),
      ),
    }))
    .filter((group) => group.items.length > 0);
  const filteredCodes = filteredGroups.flatMap((group) => group.items.map((item) => item.code));
  const allAssetsSelected =
    allAssetCodes.length > 0 && allAssetCodes.every((code) => selectedAssets.includes(code));

  const updateAssets = (next: string[]) => {
    clearFeedback();
    setEnabledAssets(next);
  };

  async function handleTest() {
    if (!live || busy || loadFailed || !selectedAssets.length) return;
    clearFeedback();
    setBusy('test');
    try {
      const probe = await testFrankfurterConnection({
        apiUrl: apiUrl || undefined,
        baseCurrency,
        enabledAssets: selectedAssets,
      });
      setTestResult(probe);
    } catch (reason: unknown) {
      setError((reason instanceof Error ? reason.message : '') || '连接检测失败');
    } finally {
      setBusy('');
    }
  }

  async function handleSave() {
    if (!live || busy || loadFailed || !selectedAssets.length) return;
    const scopeKey = getMemoryCacheScope();
    clearFeedback();
    setBusy('save');
    try {
      const next = await updateFrankfurterConfig({
        apiUrl: apiUrl || undefined,
        baseCurrency,
        enabledAssets: selectedAssets,
      });
      setSaved(next);
      if (next.lastStatus === 'error') {
        notify.warning({ title: '配置已保存，但部分参考汇率未通过验证。', placement: 'corner', scopeKey });
      } else {
        notify.success({ title: 'Frankfurter 配置已保存。', scopeKey });
      }
    } catch (reason: unknown) {
      setError((reason instanceof Error ? reason.message : '') || '保存配置失败');
    } finally {
      setBusy('');
    }
  }

  const baseLabel =
    setup.baseCurrencies.find((item) => item.code === baseCurrency)?.label ?? baseCurrency;

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <IntegrationDialogIdentity
            id={app.id}
            name={app.name ?? 'Frankfurter'}
            badge="公开免密钥"
          />
        </DialogTitle>
        <DialogDescription className="sr-only">配置参考汇率的基准货币与资产。</DialogDescription>
      </DialogHeader>
      <div className="business-dialog min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="integration-form">
          <Frame spacing="sm">
            <FrameHeader>
              <FrameTitle>连接配置</FrameTitle>
            </FrameHeader>
            <FramePanel className="grid min-w-0 gap-3" aria-busy={loading || undefined}>
              <div className="integration-form-row">
                <label htmlFor="frankfurter-api-url">公开 API 地址</label>
                {loading ? (
                  <Skeleton className="h-8 w-full" />
                ) : (
                  <WorkspaceInput
                    appearance="surface"
                    className="h-8 px-2.5"
                    id="frankfurter-api-url"
                    type="url"
                    title={apiUrl}
                    value={apiUrl}
                    readOnly
                  />
                )}
              </div>
              <div className="integration-form-row">
                <label htmlFor="frankfurter-base-currency">基准货币</label>
                {loading ? (
                  <Skeleton className="h-8 w-full" />
                ) : (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      id="frankfurter-base-currency"
                      aria-label={`基准货币：${baseLabel}`}
                      render={
                        <Button
                          type="button"
                          variant="outline"
                          className={cn(
                            workspaceFieldSurface,
                            'h-8 w-full min-w-0 justify-between font-normal',
                          )}
                          disabled={loading || loadFailed || !!busy}
                        />
                      }
                    >
                      <span className="truncate">{baseLabel}</span>
                      <ChevronDown aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <WorkspaceMenuContent
                      align="start"
                      className="w-(--anchor-width) min-w-56"
                      aria-label="基准货币"
                    >
                      <DropdownMenuRadioGroup
                        value={baseCurrency}
                        onValueChange={(value: string) => {
                          if (value) {
                            setBaseCurrency(value);
                            clearFeedback();
                          }
                        }}
                      >
                        {setup.baseCurrencies.map(({ code, label }) => (
                          <WorkspaceMenuItem
                            key={code}
                            kind="radio"
                            closeOnClick
                            rowId={code}
                            value={code}
                            label={label}
                          />
                        ))}
                      </DropdownMenuRadioGroup>
                    </WorkspaceMenuContent>
                  </DropdownMenu>
                )}
                <small className="text-muted-foreground">
                  所有选定资产的参考价格统一以该货币计价。
                </small>
              </div>

              <div className="integration-form-row">
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <label htmlFor="frankfurter-assets">参考资产</label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={loading || loadFailed || !!busy}
                    onClick={() => updateAssets(allAssetsSelected ? [] : allAssetCodes)}
                  >
                    {allAssetsSelected ? '清空' : '全选'}
                  </Button>
                </div>
                <div className="min-w-0">
                  <Combobox
                    multiple
                    autoHighlight
                    disabled={loading || loadFailed || !!busy}
                    items={allAssetCodes}
                    filteredItems={filteredCodes}
                    value={selectedAssets}
                    inputValue={assetQuery}
                    onInputValueChange={(next: string, details: { reason: string }) => {
                      if (details.reason === 'input-change') setAssetQuery(next);
                    }}
                    onValueChange={(next: string[], details: { reason: string }) => {
                      updateAssets(next);
                      if (details.reason === 'item-press') setAssetQuery('');
                    }}
                  >
                    {loading ? (
                      <Skeleton className="h-8 w-full" />
                    ) : (
                      <ComboboxChips
                        ref={anchor}
                        aria-label="已选参考资产"
                        className={cn(
                          workspaceFieldSurface,
                          'h-8 min-h-8 w-full min-w-0 flex-nowrap gap-1.5 px-2.5 py-0',
                        )}
                      >
                        <ComboboxValue>
                          {([code, ...remaining]: string[]) => {
                            if (!code) return null;
                            const item = assetMap.get(code);
                            const label = item ? `${item.name} ${code}` : code;
                            return (
                              <>
                                <ComboboxChip
                                  key={code}
                                  className="h-6 min-w-0 max-w-1/2 rounded-full bg-muted px-2.5 text-xs font-medium text-foreground"
                                  aria-description="按退格键或删除键移除"
                                  removeLabel={`移除 ${label}`}
                                >
                                  <span className="truncate">{label}</span>
                                </ComboboxChip>
                                {remaining.length > 0 && (
                                  <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
                                    另 {remaining.length} 项
                                  </span>
                                )}
                              </>
                            );
                          }}
                        </ComboboxValue>
                        <ComboboxChipsInput
                          id="frankfurter-assets"
                          className="min-w-0"
                          aria-label="参考资产"
                          aria-description="搜索并选择或取消参考资产"
                          placeholder="搜索资产"
                          disabled={loadFailed || !!busy}
                          onKeyDown={(
                            event: KeyboardEvent<HTMLInputElement> & {
                              preventBaseUIHandler?: () => void;
                            },
                          ) => {
                            if (event.nativeEvent.isComposing) event.preventBaseUIHandler?.();
                          }}
                        />
                        <ComboboxTrigger
                          aria-label="展开参考资产"
                          render={<Button type="button" size="icon-xs" variant="ghost" />}
                          disabled={loadFailed || !!busy}
                        />
                      </ComboboxChips>
                    )}
                    <ComboboxContent anchor={anchor} className={undefined}>
                      <ComboboxEmpty className={undefined}>没有匹配的货币或资产</ComboboxEmpty>
                      <ComboboxList className={undefined}>
                        {filteredGroups.map((group, index) => (
                          <Fragment key={group.id}>
                            {index > 0 && <ComboboxSeparator className={undefined} />}
                            <ComboboxGroup className={undefined}>
                              <ComboboxLabel className={undefined}>{group.label}</ComboboxLabel>
                              {group.items.map((item) => (
                                <ComboboxItem
                                  key={item.code}
                                  value={item.code}
                                  className={undefined}
                                >
                                  <span className="flex min-w-0 items-center gap-2">
                                    <span className="truncate">{item.name}</span>
                                    <small className="text-muted-foreground">{item.code}</small>
                                  </span>
                                </ComboboxItem>
                              ))}
                            </ComboboxGroup>
                          </Fragment>
                        ))}
                      </ComboboxList>
                    </ComboboxContent>
                  </Combobox>
                </div>
              </div>
            </FramePanel>
          </Frame>

          <Frame spacing="sm">
            <FramePanel className="grid min-w-0 gap-2">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="text-muted-foreground">当前选择</span>
                {loading ? (
                  <Skeleton className="h-4 w-12" />
                ) : (
                  <span className="font-medium tabular-nums">{selectedAssets.length} 项</span>
                )}
              </div>
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="text-muted-foreground">验证状态</span>
                {loading ? (
                  <Skeleton className="h-4 w-12" />
                ) : (
                  <span
                    className={cn(
                      'font-medium',
                      lastStatus === 'healthy'
                        ? 'text-success-foreground'
                        : lastStatus === 'error'
                          ? 'text-destructive-foreground'
                          : 'text-muted-foreground',
                    )}
                  >
                    {frankfurterStatusLabels[lastStatus] ?? '待检测'}
                  </span>
                )}
              </div>
              {testResult?.sampleDate ? (
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">最早参考日期</span>
                  <span>{testResult.sampleDate}</span>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">上次验证</span>
                  {loading ? (
                    <Skeleton className="h-4 w-16" />
                  ) : savedMatches && saved?.lastCheckedAt ? (
                    <DateTimeText value={saved.lastCheckedAt} mode="relative" />
                  ) : (
                    <span>—</span>
                  )}
                </div>
              )}
            </FramePanel>
          </Frame>

          {error ? (
            <Alert variant="destructive" className={undefined} render={undefined}>
              <CircleAlert aria-hidden="true" />
              <AlertDescription className={undefined}>{error}</AlertDescription>
            </Alert>
          ) : testResult ? (
            <Alert
              variant={testResult.state === 'healthy' ? 'success' : 'warning'}
              className={undefined}
              render={undefined}
            >
              {testResult.state === 'healthy' ? (
                <CircleCheck aria-hidden="true" />
              ) : (
                <CircleAlert aria-hidden="true" />
              )}
              <AlertDescription className={undefined}>{testResult.message}</AlertDescription>
            </Alert>
          ) : null}
          {!live && (
            <small className="text-muted-foreground">当前为示例模式，切换真实数据后可保存</small>
          )}
        </div>
      </div>
      <DialogFooter className={integrationDialogFooter}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          title="测试不会改动已保存的配置"
          disabled={!live || loading || loadFailed || !!busy || !selectedAssets.length}
          onClick={handleTest}
        >
          {busy === 'test' ? (
            <Spinner aria-hidden="true" className={undefined} />
          ) : (
            <PlugZap data-icon="inline-start" aria-hidden="true" />
          )}
          测试连接
        </Button>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <DialogClose render={<Button type="button" size="sm" variant="ghost" />}>
            关闭
          </DialogClose>
          <Button
            type="button"
            size="sm"
            className={undefined}
            disabled={!live || loading || loadFailed || !!busy || !selectedAssets.length}
            onClick={handleSave}
          >
            {busy === 'save' ? (
              <>
                <Spinner aria-hidden="true" />
                保存中…
              </>
            ) : (
              '保存配置'
            )}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}

export function FrankfurterSettingsDialog({ app, live }: FrankfurterSettingsDialogProps) {
  return (
    <Dialog>
      <DialogTrigger
        render={<Button size="sm" type="button" className={undefined} />}
        aria-label={'配置 ' + app.name}
      >
        <PlugZap aria-hidden="true" data-icon="inline-start" />
        配置
      </DialogTrigger>
      <WorkspaceDialogContent
        width="wide"
        closeLabel="关闭配置"
        bodyLayout="flush"
        className="flex min-h-0 flex-col gap-0 overflow-hidden"
      >
        <FrankfurterSetupForm app={app} live={live} />
      </WorkspaceDialogContent>
    </Dialog>
  );
}
