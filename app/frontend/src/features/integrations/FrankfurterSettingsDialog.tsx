import { cn } from 'cn';
import { Fragment, useEffect, useState, type KeyboardEvent } from 'react';
import { ChevronDown, CircleAlert, CircleCheck, PlugZap, X } from 'lucide-react';
import { dialogDismissBinding, shortcutHint } from '@/lib/shortcuts/bindings';
import { WorkspaceDialogContent } from '@/components/common/WorkspaceDialogContent';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import {
  panelGradientHeader,
  panelHeaderAction,
  panelHeaderTitle,
} from '@/components/common/workspace-panel-chrome';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { IconTile } from '@/components/reui/icon-tile';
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
  ComboboxValue,
  useComboboxAnchor,
} from '@/components/ui/combobox';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { frankfurterOptions } from '@/config/integrations/frankfurter';
import {
  readFrankfurterConfig,
  testFrankfurterConnection,
  updateFrankfurterConfig,
} from '@/services/integrations/connection-state';
import type { FrankfurterSettings } from '@/services/http-client';
import { IntegrationBrand } from './IntegrationBrand';
import type { IntegrationCardApp } from './IntegrationCard';

type FrankfurterTestResult = Awaited<ReturnType<typeof testFrankfurterConnection>>;

const frankfurterStatusLabels: Record<string, string> = {
  healthy: '运行正常',
  error: '连接异常',
  unverified: '待检测',
};
const savedNoticeDuration = 3000;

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
  const [savedNotice, setSavedNotice] = useState(false);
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

  useEffect(() => {
    if (!savedNotice) return undefined;
    const timer = window.setTimeout(() => setSavedNotice(false), savedNoticeDuration);
    return () => window.clearTimeout(timer);
  }, [savedNotice, saved]);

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
    setSavedNotice(false);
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
    clearFeedback();
    setBusy('save');
    try {
      const next = await updateFrankfurterConfig({
        apiUrl: apiUrl || undefined,
        baseCurrency,
        enabledAssets: selectedAssets,
      });
      setSaved(next);
      setSavedNotice(true);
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
      <DialogHeader
        className={cn(panelGradientHeader, 'relative shrink-0 px-4 py-2.5 pe-12 text-start')}
      >
        <DialogTitle className={panelHeaderTitle}>连接 {app.name}</DialogTitle>
        <DialogDescription className="sr-only">配置参考汇率的基准货币与资产。</DialogDescription>
        <DialogClose
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className={cn('absolute end-2 top-1/2 -translate-y-1/2', panelHeaderAction)}
              aria-label="关闭配置"
              title={`关闭配置（${shortcutHint(dialogDismissBinding)}）`}
            />
          }
        >
          <X strokeWidth={2.5} aria-hidden="true" />
        </DialogClose>
      </DialogHeader>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="flex flex-col gap-4 px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <IconTile variant="outline" className={undefined} render={undefined}>
              <IntegrationBrand id={app.id} compact />
            </IconTile>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm font-medium">{app.name}</span>
              <span className="text-xs text-muted-foreground">{app.purpose}</span>
            </div>
            <Badge
              variant="outline"
              size={undefined}
              radius={undefined}
              render={undefined}
              className="shrink-0"
            >
              公开免密钥
            </Badge>
          </div>

          <Frame
            variant={undefined}
            spacing="default"
            stacked={undefined}
            dense={undefined}
            className="min-w-0"
          >
            <FrameHeader className={undefined}>
              <FrameTitle className={undefined}>数据配置</FrameTitle>
            </FrameHeader>
            <FramePanel fit={undefined} className="flex flex-col gap-5">
              <div className="grid gap-2">
                <label htmlFor="frankfurter-api-url">公开 API 地址</label>
                {loading ? (
                  <Skeleton className="h-9" />
                ) : (
                  <Input id="frankfurter-api-url" type="url" value={apiUrl} readOnly />
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-muted-foreground">基准货币</label>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    aria-label={`基准货币：${baseLabel}`}
                    render={
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="w-full justify-between font-normal"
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
                <small className="text-muted-foreground">
                  所有选定资产的参考价格统一以该货币计价。
                </small>
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-muted-foreground">参考资产</label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className={undefined}
                    disabled={loading || loadFailed || !!busy}
                    onClick={() => updateAssets(allAssetsSelected ? [] : allAssetCodes)}
                  >
                    {allAssetsSelected ? '清空' : '全选'}
                  </Button>
                </div>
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
                  <ComboboxChips
                    ref={anchor}
                    className="min-h-9 w-full gap-1.5 px-2.5 py-1.5 has-data-[slot=combobox-chip]:px-2"
                  >
                    <ComboboxValue>
                      {(values: string[]) => (
                        <Fragment>
                          {values.map((code) => {
                            const item = assetMap.get(code);
                            const label = item ? `${item.name} ${code}` : code;
                            return (
                              <ComboboxChip
                                key={code}
                                className="h-6 rounded-full bg-muted px-2.5 text-xs font-medium text-foreground"
                                removeLabel={`移除 ${label}`}
                              >
                                {label}
                              </ComboboxChip>
                            );
                          })}
                        </Fragment>
                      )}
                    </ComboboxValue>
                    <ComboboxChipsInput
                      className={undefined}
                      aria-label="参考资产"
                      disabled={loading || loadFailed || !!busy}
                      onKeyDown={(
                        event: KeyboardEvent<HTMLInputElement> & {
                          preventBaseUIHandler?: () => void;
                        },
                      ) => {
                        if (event.nativeEvent.isComposing) event.preventBaseUIHandler?.();
                      }}
                    />
                  </ComboboxChips>
                  <ComboboxContent anchor={anchor} className={undefined}>
                    <ComboboxEmpty className={undefined}>没有匹配的货币或资产</ComboboxEmpty>
                    <ComboboxList className={undefined}>
                      {filteredGroups.map((group, index) => (
                        <Fragment key={group.id}>
                          {index > 0 && <ComboboxSeparator className={undefined} />}
                          <ComboboxGroup className={undefined}>
                            <ComboboxLabel className={undefined}>{group.label}</ComboboxLabel>
                            {group.items.map((item) => (
                              <ComboboxItem key={item.code} value={item.code} className={undefined}>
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
            </FramePanel>
          </Frame>

          <Frame
            variant={undefined}
            spacing="sm"
            stacked={undefined}
            dense={undefined}
            className="min-w-0"
          >
            <FramePanel fit={undefined} className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="text-muted-foreground">当前选择</span>
                <span className="font-medium tabular-nums">{selectedAssets.length} 项</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="text-muted-foreground">验证状态</span>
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
              </div>
              {testResult?.sampleDate ? (
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">最早参考日期</span>
                  <span>{testResult.sampleDate}</span>
                </div>
              ) : savedMatches && saved?.lastCheckedAt ? (
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">上次验证</span>
                  <span>{new Date(saved.lastCheckedAt).toLocaleString('zh-CN')}</span>
                </div>
              ) : null}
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
          ) : savedNotice ? (
            <Alert
              variant={saved?.lastStatus === 'error' ? 'warning' : 'success'}
              className={undefined}
              render={undefined}
            >
              {saved?.lastStatus === 'error' ? (
                <CircleAlert aria-hidden="true" />
              ) : (
                <CircleCheck aria-hidden="true" />
              )}
              <AlertDescription className={undefined}>
                {saved?.lastStatus === 'error'
                  ? '配置已保存，但部分参考汇率未通过验证。'
                  : 'Frankfurter 配置已保存。'}
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      </div>
      <footer className="surface-wash flex shrink-0 flex-wrap items-center justify-between gap-2 border-t bg-muted px-5 py-3">
        <p className="min-w-0 text-xs text-muted-foreground">
          {live ? '测试不会改动已保存的配置。' : '当前为示例模式，切换真实数据后可保存'}
        </p>
        <div className="ms-auto flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={undefined}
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
          <Button
            type="button"
            size="sm"
            className={undefined}
            disabled={!live || loading || loadFailed || !!busy || !selectedAssets.length}
            onClick={handleSave}
          >
            {busy === 'save' ? '保存中…' : '保存配置'}
          </Button>
        </div>
      </footer>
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
        showCloseButton={false}
        className="flex max-h-[80svh] min-h-0 flex-col gap-0 overflow-hidden p-0"
      >
        <FrankfurterSetupForm app={app} live={live} />
      </WorkspaceDialogContent>
    </Dialog>
  );
}
