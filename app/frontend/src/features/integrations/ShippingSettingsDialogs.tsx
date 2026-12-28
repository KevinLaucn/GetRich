import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Calculator, CircleAlert, CircleCheck } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { CountryCombobox, isIsoCountryCode } from '@/components/common/CountryCombobox';
import { shippingAddressFields, type ShippingAddressField } from '@/components/common/shipping-address-model';
import { ShippingCustomsFields } from '@/components/common/ShippingCustomsFields';
import { emptyCustomsDeclaration, hasCrossBorderCustoms, parseCustomsDeclaration } from '@/components/common/shipping-customs-model';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import {
  type ApiContractError,
  type FedExConfigurationResponse,
  type ShippingCarrierQuoteOutcome,
  type ShippingDimensionUnit,
  type ShippingTestResponse,
  type ShippingWeightUnit,
  type UpsConfigurationResponse,
  type YunTuConfigurationResponse,
} from '@/services/http-client';
import { refreshIntegrationAfterWrite } from '@/services/integrations/connection-state';
import { shippingIntegrationsApi } from '@/services/integrations/shipping';
import type { IntegrationCardApp } from './IntegrationCard';
import {
  IntegrationDialogIdentity,
  IntegrationSecretInput,
  integrationDialogFooter,
} from './integration-dialog-chrome';

import { useCredentialReveal } from './useCredentialReveal';

const rateKindLabels: Record<string, string> = {
  negotiated: '协议价',
  public: '公开价',
  unknown: '未标注价格类型',
};


function statusBadge(configured?: boolean, enabled?: boolean, health?: string) {
  if (!configured) return '未配置';
  if (enabled === false) return '已停用';
  if (health === 'healthy') return '已连接';
  if (health === 'error') return '验证失败';
  return '待验证';
}

// ============================================================================
// 集成卡内运费试算入口 (Shared Quote Trial Panel / Modal)
// ============================================================================

export function ShippingRateTrialButton({
  providerId,
  providerName,
  disabled,
}: {
  providerId?: 'fedex' | 'ups' | 'yuntu';
  providerName?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [originCountry, setOriginCountry] = useState('CN');
  const [originPostalCode, setOriginPostalCode] = useState('518000');
  const [originCity, setOriginCity] = useState('');
  const [originStateProvince, setOriginStateProvince] = useState('');
  const [destinationCountry, setDestinationCountry] = useState('US');
  const [destinationPostalCode, setDestinationPostalCode] = useState('90001');
  const [destinationCity, setDestinationCity] = useState('');
  const [destinationStateProvince, setDestinationStateProvince] = useState('');
  const [weight, setWeight] = useState('1.5');
  const [weightUnit, setWeightUnit] = useState<ShippingWeightUnit>('kg');
  const [length, setLength] = useState('25');
  const [width, setWidth] = useState('20');
  const [height, setHeight] = useState('10');
  const [dimensionUnit, setDimensionUnit] = useState<ShippingDimensionUnit>('cm');
  const [customs, setCustoms] = useState(emptyCustomsDeclaration);
  const [customsOpen, setCustomsOpen] = useState(false);
  const [originMore, setOriginMore] = useState(false);
  const [destinationMore, setDestinationMore] = useState(false);
  const originFields = shippingAddressFields(originCountry);
  const destinationFields = shippingAddressFields(destinationCountry);
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope, getMemoryCacheScope);
  const showCustoms = hasCrossBorderCustoms(
    originCountry,
    destinationCountry,
    providerId === 'fedex' ? [providerId] : [],
  );
  useEffect(() => {
    setCustoms(emptyCustomsDeclaration());
    setCustomsOpen(false);
    setOpen(false);
  }, [scope, providerId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [outcomes, setOutcomes] = useState<ShippingCarrierQuoteOutcome[] | null>(null);
  const quoteSeqRef = useRef(0);
  const quoteAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    quoteSeqRef.current += 1;
    setOutcomes(null);
    setError('');
    setBusy(false);
    return () => {
      quoteSeqRef.current += 1;
      quoteAbortRef.current?.abort();
      quoteAbortRef.current = null;
    };
  }, [
    open,
    providerId,
    scope,
    customs,
    originCountry,
    originPostalCode,
    originCity,
    originStateProvince,
    destinationCountry,
    destinationPostalCode,
    destinationCity,
    destinationStateProvince,
    weight,
    weightUnit,
    length,
    width,
    height,
    dimensionUnit,
  ]);

  async function handleQuote() {
    const parsedWeight = Number(weight);
    if (!Number.isFinite(parsedWeight) || parsedWeight <= 0) {
      setError('请输入有效的包裹重量（大于 0）。');
      return;
    }
    if (!isIsoCountryCode(originCountry) || !isIsoCountryCode(destinationCountry)) {
      setError('请选择有效的始发和目的国家或地区。');
      return;
    }
    const dimensions = [length, width, height].map((value) => value.trim());
    if (
      dimensions.some(Boolean) &&
      !dimensions.every(
        (value) =>
          value && Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 10000,
      )
    ) {
      setError('请输入完整且有效的长、宽、高，或全部留空。');
      return;
    }
    const customsResult = showCustoms
      ? parseCustomsDeclaration(customs, parsedWeight, weightUnit)
      : {};
    if (customsResult.error) {
      setError(customsResult.error);
      setCustomsOpen(true);
      return;
    }
    if (quoteAbortRef.current) return;
    const controller = new AbortController();
    quoteAbortRef.current = controller;
    const seq = ++quoteSeqRef.current;
    setBusy(true);
    setError('');
    setOutcomes(null);
    try {
      const parseDim = (raw: string) => {
        const n = Number(raw);
        return Number.isFinite(n) && n > 0 ? n : undefined;
      };
      const res = await shippingIntegrationsApi.quoteRates(
        {
          originCountry,
          originPostalCode: originPostalCode.trim() || undefined,
          originCity: originCity.trim() || undefined,
          originStateProvince: originStateProvince.trim().toUpperCase() || undefined,
          destinationCountry,
          destinationPostalCode: destinationPostalCode.trim() || undefined,
          destinationCity: destinationCity.trim() || undefined,
          destinationStateProvince: destinationStateProvince.trim().toUpperCase() || undefined,
          weight: parsedWeight,
          weightUnit,
          length: parseDim(length),
          width: parseDim(width),
          height: parseDim(height),
          dimensionUnit,
          ...(customsResult.declaration ? { customsDeclaration: customsResult.declaration } : {}),
          providers: providerId ? [providerId] : undefined,
        },
        controller.signal,
      );
      if (seq !== quoteSeqRef.current || controller.signal.aborted) return;
      setOutcomes(res.carriers);
    } catch (err) {
      if (seq !== quoteSeqRef.current || controller.signal.aborted) return;
      const code = (err as ApiContractError)?.code ?? '';
      setError(
        code === 'invalid_request'
          ? '包裹参数或国家代码格式有误，请检查后重试。'
          : '运费试算请求失败，请稍后重试。',
      );
    } finally {
      if (quoteAbortRef.current === controller) {
        quoteAbortRef.current = null;
        setBusy(false);
      }
    }
  }

  function renderAddressField(direction: 'origin' | 'dest', field: ShippingAddressField) {
    const origin = direction === 'origin';
    const prefix = origin ? '始发' : '目的';
    const maps = origin
      ? {
          postal: { value: originPostalCode, set: setOriginPostalCode },
          city: { value: originCity, set: setOriginCity },
          state: { value: originStateProvince, set: setOriginStateProvince },
        }
      : {
          postal: { value: destinationPostalCode, set: setDestinationPostalCode },
          city: { value: destinationCity, set: setDestinationCity },
          state: { value: destinationStateProvince, set: setDestinationStateProvince },
        };
    const label = prefix + { postal: '邮编', city: '城市', state: '州/省代码' }[field];
    const id = `ship-${direction}-${field}`;
    return (
      <div key={field} className="grid min-w-0 gap-1">
        <label htmlFor={id} className="text-xs font-medium">
          {label}
        </label>
        <Input
          id={id}
          value={maps[field].value}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => maps[field].set(e.target.value)}
        />
      </div>
    );
  }
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Calculator className="mr-1 size-3.5" />
        试算
      </Button>
      {open ? (
        <Modal
          close={() => setOpen(false)}
          width="wide"
          title={providerName ? `${providerName} · 运费试算` : '物流运费试算'}
          footer={
            <div className={integrationDialogFooter}>
              <small className="text-muted-foreground">只读报价试算 · 不生成面单、不扣费</small>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  关闭
                </Button>
                <Button type="button" size="sm" disabled={busy} onClick={handleQuote}>
                  {busy ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  查询报价
                </Button>
              </div>
            </div>
          }
        >
          <div className="grid gap-4">
            <Frame>
              <FrameHeader>
                <FrameTitle>包裹与路线参数</FrameTitle>
              </FrameHeader>
              <FramePanel className="grid gap-3">
                {(['origin', 'dest'] as const).map((direction) => {
                  const origin = direction === 'origin';
                  const country = origin ? originCountry : destinationCountry;
                  const fields = origin ? originFields : destinationFields;
                  const more = origin ? originMore : destinationMore;
                  const setMore = origin ? setOriginMore : setDestinationMore;
                  return (
                    <div key={direction} className="grid gap-2">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="grid min-w-0 gap-1">
                          <label
                            htmlFor={`ship-${direction}-country`}
                            className="text-xs font-medium"
                          >
                            {origin ? '始发' : '目的'}国家/地区
                          </label>
                          <CountryCombobox
                            id={`ship-${direction}-country`}
                            value={country}
                            onValueChange={(value) => {
                              if (value === country) return;
                              setMore(false);
                              setCustoms(emptyCustomsDeclaration());
                              if (origin) {
                                setOriginCountry(value);
                                setOriginPostalCode('');
                                setOriginCity('');
                                setOriginStateProvince('');
                              } else {
                                setDestinationCountry(value);
                                setDestinationPostalCode('');
                                setDestinationCity('');
                                setDestinationStateProvince('');
                              }
                            }}
                          />
                        </div>
                        {fields.primary.map((field) => renderAddressField(direction, field))}
                      </div>
                      {fields.additional.length > 0 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          className="justify-self-start"
                          aria-expanded={more}
                          onClick={() => setMore(!more)}
                        >
                          {more ? '收起' : '更多'}
                          {origin ? '始发' : '目的'}地址字段
                        </Button>
                      )}
                      {more && (
                        <div className="grid gap-3 sm:grid-cols-2">
                          {fields.additional.map((field) => renderAddressField(direction, field))}
                        </div>
                      )}
                    </div>
                  );
                })}
                {providerId !== 'yuntu' && (
                  <p className="text-xs text-muted-foreground">
                    美国、加拿大等路线可以仅填写邮编；州/省代码按需填写。香港、阿联酋的 FedEx / UPS
                    需要城市，没有邮编可留空。
                  </p>
                )}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="grid gap-1">
                    <label htmlFor="ship-weight" className="text-xs font-medium">
                      包裹重量
                    </label>
                    <div className="flex gap-2">
                      <Input
                        id="ship-weight"
                        className="min-w-0 flex-1"
                        value={weight}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                          setWeight(e.target.value)
                        }
                      />
                      <Select
                        value={weightUnit}
                        onValueChange={(val: string | null) => {
                          if (val) setWeightUnit(val as ShippingWeightUnit);
                        }}
                      >
                        <SelectTrigger className="w-20 shrink-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="kg">KG</SelectItem>
                          <SelectItem value="lb">LB</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="grid gap-1">
                    <label className="text-xs font-medium">尺寸 (长 × 宽 × 高)</label>
                    <div className="grid grid-cols-4 gap-1.5">
                      <Input
                        aria-label="长"
                        className="min-w-0"
                        value={length}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                          setLength(e.target.value)
                        }
                      />
                      <Input
                        aria-label="宽"
                        className="min-w-0"
                        value={width}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                          setWidth(e.target.value)
                        }
                      />
                      <Input
                        aria-label="高"
                        className="min-w-0"
                        value={height}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                          setHeight(e.target.value)
                        }
                      />
                      <Select
                        value={dimensionUnit}
                        onValueChange={(val: string | null) => {
                          if (val) setDimensionUnit(val as ShippingDimensionUnit);
                        }}
                      >
                        <SelectTrigger className="w-full min-w-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="cm">CM</SelectItem>
                          <SelectItem value="in">IN</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>
                {showCustoms && (
                  <div className="grid gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="justify-self-start"
                      aria-expanded={customsOpen}
                      onClick={() => setCustomsOpen(!customsOpen)}
                    >
                      更多条件：跨境货品申报（仅询价）
                    </Button>
                    {customsOpen && (
                      <ShippingCustomsFields
                        idPrefix="trial-customs"
                        value={customs}
                        onChange={setCustoms}
                      />
                    )}
                  </div>
                )}
              </FramePanel>
            </Frame>

            {error ? (
              <Alert variant="error">
                <CircleAlert className="size-4" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            {outcomes ? (
              <div className="grid gap-3">
                {outcomes.length === 0 ? (
                  <Alert variant="info">
                    <AlertDescription>
                      暂无已启用的物流承运商，请先配置并启用对应服务。
                    </AlertDescription>
                  </Alert>
                ) : (
                  outcomes.map((carrier) => (
                    <Frame key={carrier.providerId}>
                      <FrameHeader className="flex-row items-center justify-between">
                        <FrameTitle>{carrier.carrierName}</FrameTitle>
                        <Badge variant={carrier.success ? 'success-light' : 'destructive-light'}>
                          {carrier.success ? `${carrier.quotes.length} 条报价` : '查询失败'}
                        </Badge>
                      </FrameHeader>
                      <FramePanel className="grid gap-2">
                        {carrier.warning && (
                          <p className="text-xs text-muted-foreground">{carrier.warning}</p>
                        )}
                        {!carrier.success ? (
                          <p className="text-sm text-destructive">{carrier.error ?? '请求失败'}</p>
                        ) : (
                          carrier.quotes.map((quote, idx) => (
                            <div
                              key={`${quote.serviceCode ?? quote.serviceName}-${idx}`}
                              className="flex flex-col gap-1 border-b border-border/60 pb-2 last:border-b-0 last:pb-0"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                  <span className="text-sm font-medium">{quote.serviceName}</span>
                                  <Badge variant="outline">
                                    {rateKindLabels[quote.rateKind] ?? rateKindLabels.unknown}
                                  </Badge>
                                  {quote.isSandbox ? <Badge variant="secondary">沙盒</Badge> : null}
                                </div>
                                <span className="text-sm font-semibold tabular-nums">
                                  {quote.totalAmount
                                    ? `${quote.totalAmount} ${quote.currency || '（币种未提供）'}`
                                    : '未返回金额'}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                                {quote.transitDays ? (
                                  <span>
                                    参考时效：{quote.transitDays}
                                    {Number.isFinite(Number(quote.transitDays)) ? ' 天' : ''}
                                  </span>
                                ) : null}
                                {quote.billedWeight != null ? (
                                  <span>
                                    计费重量：{quote.billedWeight} {quote.billedWeightUnit || ''}
                                  </span>
                                ) : null}
                                {quote.deliveryDate ? (
                                  <span>预计送达：{quote.deliveryDate}</span>
                                ) : null}
                                {quote.surcharges.length > 0 ? (
                                  <span>
                                    明细：
                                    {quote.surcharges
                                      .map(
                                        (s) =>
                                          `${s.label} ${s.amount ? `${s.currency ?? ''} ${s.amount}`.trim() : '—'}`,
                                      )
                                      .join(' / ')}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          ))
                        )}
                      </FramePanel>
                    </Frame>
                  ))
                )}
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}

// ============================================================================
// FedEx Config Dialog
// ============================================================================

export function FedExSettingsDialog({
  app,
  canManage,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<FedExConfigurationResponse | null>(null);
  const dialogSignal = useRef<AbortSignal | null>(null);
  const hasProductionConfig = config?.configured === true && config.environment === 'production';
  const needsProductionCredentials = config?.configured === true && !hasProductionConfig;
  const [accountNumber, setAccountNumber] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [testResult, setTestResult] = useState<ShippingTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  const apiReveal = useCredentialReveal('fedex_api_key', config?.revision, open && canManage && !loading && hasProductionConfig);
  const secretReveal = useCredentialReveal('fedex_secret_key', config?.revision, open && canManage && !loading && hasProductionConfig);

  const ready = Boolean(config && !loading && !loadError && busy === null);
  useLayoutEffect(() => {
    setConfig(null);
    setBusy(null);
    setLoading(true);
    setLoadError('');
    setError('');
    setTestResult(null);
    setSavedNotice(false);
    setAccountNumber('');
    setApiKey('');
    setSecretKey('');
    apiReveal.clear();
    secretReveal.clear();
    if (!open || !canManage) return;
    const controller = new AbortController();
    dialogSignal.current = controller.signal;
    void shippingIntegrationsApi
      .getFedEx(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setConfig(data);
        setAccountNumber(data.environment === 'production' ? data.accountNumber ?? '' : '');
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError('暂时无法读取 FedEx 配置。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, canManage, apiReveal.accountScope]);

  async function handleTest() {
    const signal = dialogSignal.current;
    if (!ready || !signal || signal.aborted || secretReveal.accountScope !== getMemoryCacheScope()) return;
    setBusy('test');
    setError('');
    setSavedNotice(false);
    setTestResult(null);
    try {
      const res = await shippingIntegrationsApi.testFedEx({
        environment: 'production',
        accountNumber: accountNumber.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        secretKey: secretKey.trim() || undefined,
      });
      if (!signal.aborted) setTestResult(res);
    } catch {
      if (!signal.aborted) setError('FedEx 连通测试失败。');
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  async function handleSave() {
    const signal = dialogSignal.current;
    if (!ready || !signal || signal.aborted || secretReveal.accountScope !== getMemoryCacheScope()) return;
    if (!accountNumber.trim()) {
      setError('请填写 FedEx 账号编号 (Account Number)。');
      return;
    }
    if (!hasProductionConfig && (!apiKey.trim() || !secretKey.trim())) {
      setError('请填写 FedEx API Key 与 Secret Key。');
      return;
    }
    setBusy('save');
    setError('');
    setSavedNotice(false);
    try {
      const updated = await shippingIntegrationsApi.saveFedEx({
        environment: 'production',
        accountNumber: accountNumber.trim(),
        apiKey: apiKey.trim() || undefined,
        secretKey: secretKey.trim() || undefined,
        revision: config?.revision ?? null,
      });
      if (secretReveal.accountScope !== getMemoryCacheScope()) return;
      if (!signal.aborted) {
        setConfig(updated);
        setApiKey('');
        setSecretKey('');
        apiReveal.clear();
        secretReveal.clear();
        setSavedNotice(true);
      }
      await refreshIntegrationAfterWrite('lifecycle');
    } catch {
      if (!signal.aborted) setError('保存 FedEx 配置失败，请检查字段格式。');
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={!canManage} onClick={() => setOpen(true)}>
        配置
      </Button>
      {canManage && open ? (
        <Modal
          close={() => {
            apiReveal.clear();
            secretReveal.clear();
            setOpen(false);
          }}
          bodyLayout="flush"
          width="wide"
          title={`配置 ${app.name ?? 'FedEx'}`}
          footer={
            <div className={integrationDialogFooter}>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" disabled={!ready} onClick={handleTest}>
                  {busy === 'test' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  测试认证
                </Button>
                {hasProductionConfig && config?.enabled && !loading && !loadError ? (
                  <ShippingRateTrialButton providerId="fedex" providerName="FedEx" disabled={!ready} />
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  关闭
                </Button>
                <Button type="button" size="sm" disabled={!ready} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  保存配置
                </Button>
              </div>
            </div>
          }
        >
          <div className="grid gap-4 px-5 py-4">
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'FedEx'}
              purpose={app.purpose}
              badge={statusBadge(hasProductionConfig, config?.enabled, config?.health)}
            />
            <Frame>
              <FrameHeader>
                <FrameTitle>连接配置</FrameTitle>
              </FrameHeader>
              <FramePanel className="grid gap-4" aria-busy={loading || undefined} aria-label={loading ? '正在读取配置' : undefined}>
                {loadError && !loading ? (
                  <Alert variant="error">
                    <CircleAlert className="size-4" />
                    <AlertDescription>{loadError}</AlertDescription>
                  </Alert>
                ) : (
                  <>
                    {!loading && needsProductionCredentials ? (
                      <Alert variant="error">
                        <CircleAlert className="size-4" />
                        <AlertDescription>原配置使用测试凭据，请重新填写正式账号凭据。</AlertDescription>
                      </Alert>
                    ) : null}

                  <div className="grid gap-1.5">
                    <label htmlFor="fedex-account" className="text-sm font-medium">
                      FedEx Account Number
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <Input
                        id="fedex-account"
                        name="fedex-account"
                        autoComplete="off"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        value={accountNumber}
                        placeholder="输入 9 位 FedEx 账号"
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setAccountNumber(e.target.value)}
                      />
                    )}
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="fedex-api-key" className="text-sm font-medium">
                      API Key (Client ID)
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <IntegrationSecretInput
                        id="fedex-api-key"
                        label="API Key"
                        value={apiKey}
                        saved={hasProductionConfig}
                        revealed={apiReveal.revealed}
                        revealBusy={apiReveal.busy}
                        placeholder={hasProductionConfig ? `已保存 (${config.apiKeyMasked ?? '••••'})，留空保留旧值` : '输入 FedEx API Key'}
                        onToggleReveal={apiReveal.toggle}
                        onClearReveal={apiReveal.clear}
                        onChange={setApiKey}
                      />
                    )}
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="fedex-secret-key" className="text-sm font-medium">
                      Secret Key (Client Secret)
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <IntegrationSecretInput
                        id="fedex-secret-key"
                        label="Secret Key"
                        value={secretKey}
                        saved={Boolean(hasProductionConfig && config?.hasSecretKey)}
                        revealed={secretReveal.revealed}
                        revealBusy={secretReveal.busy}
                        placeholder={hasProductionConfig && config?.hasSecretKey ? '已保存，留空保留旧值' : '输入 FedEx Secret Key'}
                        onToggleReveal={secretReveal.toggle}
                        onClearReveal={secretReveal.clear}
                        onChange={setSecretKey}
                      />
                    )}
                  </div>

                  {!loading && testResult ? (
                    <Alert variant={testResult.state === 'verified' ? 'success' : 'error'}>
                      {testResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                      <AlertDescription>{testResult.message}</AlertDescription>
                    </Alert>
                  ) : null}
                  {!loading && savedNotice ? (
                    <Alert variant="success">
                      <CircleCheck className="size-4" />
                      <AlertDescription>FedEx 配置已保存。</AlertDescription>
                    </Alert>
                  ) : null}
                  {!loading && (error || apiReveal.revealError || secretReveal.revealError) ? (
                    <Alert variant="error">
                      <CircleAlert className="size-4" />
                      <AlertDescription>{error || apiReveal.revealError || secretReveal.revealError}</AlertDescription>
                    </Alert>
                  ) : null}
                </>
              )}
            </FramePanel>
          </Frame>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

// ============================================================================
// UPS Config Dialog
// ============================================================================

export function UpsSettingsDialog({
  app,
  canManage,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<UpsConfigurationResponse | null>(null);
  const dialogSignal = useRef<AbortSignal | null>(null);
  const hasProductionConfig = config?.configured === true && config.environment === 'production';
  const needsProductionCredentials = config?.configured === true && !hasProductionConfig;
  const [accountNumber, setAccountNumber] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [testResult, setTestResult] = useState<ShippingTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  const secretReveal = useCredentialReveal('ups_client_secret', config?.revision, open && canManage && !loading && hasProductionConfig);

  const ready = Boolean(config && !loading && !loadError && busy === null);
  useLayoutEffect(() => {
    setConfig(null);
    setBusy(null);
    setLoading(true);
    setLoadError('');
    setError('');
    setTestResult(null);
    setSavedNotice(false);
    setAccountNumber('');
    setClientId('');
    setClientSecret('');
    secretReveal.clear();
    if (!open || !canManage) return;
    const controller = new AbortController();
    dialogSignal.current = controller.signal;
    void shippingIntegrationsApi
      .getUps(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setConfig(data);
        setAccountNumber(data.environment === 'production' ? data.accountNumber ?? '' : '');
        setClientId(data.environment === 'production' ? data.clientId ?? '' : '');
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError('暂时无法读取 UPS 配置。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, canManage, secretReveal.accountScope]);

  async function handleTest() {
    const signal = dialogSignal.current;
    if (!ready || !signal || signal.aborted || secretReveal.accountScope !== getMemoryCacheScope()) return;
    setBusy('test');
    setError('');
    setSavedNotice(false);
    setTestResult(null);
    try {
      const res = await shippingIntegrationsApi.testUps({
        environment: 'production',
        accountNumber: accountNumber.trim() || undefined,
        clientId: clientId.trim() || undefined,
        clientSecret: clientSecret.trim() || undefined,
      });
      if (!signal.aborted) setTestResult(res);
    } catch {
      if (!signal.aborted) setError('UPS 连通测试失败。');
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  async function handleSave() {
    const signal = dialogSignal.current;
    if (!ready || !signal || signal.aborted || secretReveal.accountScope !== getMemoryCacheScope()) return;
    if (!accountNumber.trim() || !clientId.trim()) {
      setError('请填写 UPS Shipper 账号编号与 Client ID。');
      return;
    }
    if (!hasProductionConfig && !clientSecret.trim()) {
      setError('请填写 UPS Client Secret。');
      return;
    }
    setBusy('save');
    setError('');
    setSavedNotice(false);
    try {
      const updated = await shippingIntegrationsApi.saveUps({
        environment: 'production',
        accountNumber: accountNumber.trim(),
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim() || undefined,
        revision: config?.revision ?? null,
      });
      if (secretReveal.accountScope !== getMemoryCacheScope()) return;
      if (!signal.aborted) {
        setConfig(updated);
        setClientSecret('');
        secretReveal.clear();
        setSavedNotice(true);
      }
      await refreshIntegrationAfterWrite('lifecycle');
    } catch {
      if (!signal.aborted) setError('保存 UPS 配置失败。');
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={!canManage} onClick={() => setOpen(true)}>
        配置
      </Button>
      {canManage && open ? (
        <Modal
          close={() => {
            secretReveal.clear();
            setOpen(false);
          }}
          bodyLayout="flush"
          width="wide"
          title={`配置 ${app.name ?? 'UPS'}`}
          footer={
            <div className={integrationDialogFooter}>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" disabled={!ready} onClick={handleTest}>
                  {busy === 'test' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  测试认证
                </Button>
                {hasProductionConfig && config?.enabled && !loading && !loadError ? (
                  <ShippingRateTrialButton providerId="ups" providerName="UPS" disabled={!ready} />
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  关闭
                </Button>
                <Button type="button" size="sm" disabled={!ready} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  保存配置
                </Button>
              </div>
            </div>
          }
        >
          <div className="grid gap-4 px-5 py-4">
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? 'UPS'}
              purpose={app.purpose}
              badge={statusBadge(hasProductionConfig, config?.enabled, config?.health)}
            />
            <Frame>
              <FrameHeader>
                <FrameTitle>连接配置</FrameTitle>
              </FrameHeader>
              <FramePanel className="grid gap-4" aria-busy={loading || undefined} aria-label={loading ? '正在读取配置' : undefined}>
                {loadError && !loading ? (
                  <Alert variant="error">
                    <CircleAlert className="size-4" />
                    <AlertDescription>{loadError}</AlertDescription>
                  </Alert>
                ) : (
                  <>
                    {!loading && needsProductionCredentials ? (
                      <Alert variant="error">
                        <CircleAlert className="size-4" />
                        <AlertDescription>原配置使用测试凭据，请重新填写正式账号凭据。</AlertDescription>
                      </Alert>
                    ) : null}

                  <div className="grid gap-1.5">
                    <label htmlFor="ups-account" className="text-sm font-medium">
                      UPS Shipper Account Number
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <Input
                        id="ups-account"
                        name="ups-account"
                        autoComplete="off"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        value={accountNumber}
                        placeholder="输入 6 位 UPS 账号"
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setAccountNumber(e.target.value)}
                      />
                    )}
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="ups-client-id" className="text-sm font-medium">
                      OAuth Client ID
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <Input
                        id="ups-client-id"
                        name="ups-client-id"
                        autoComplete="off"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        value={clientId}
                        placeholder="输入 UPS Client ID"
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setClientId(e.target.value)}
                      />
                    )}
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="ups-client-secret" className="text-sm font-medium">
                      OAuth Client Secret
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <IntegrationSecretInput
                        id="ups-client-secret"
                        label="Client Secret"
                        value={clientSecret}
                        saved={Boolean(hasProductionConfig && config?.hasClientSecret)}
                        revealed={secretReveal.revealed}
                        revealBusy={secretReveal.busy}
                        placeholder={hasProductionConfig && config?.hasClientSecret ? '已保存，留空保留旧值' : '输入 UPS Client Secret'}
                        onToggleReveal={secretReveal.toggle}
                        onClearReveal={secretReveal.clear}
                        onChange={setClientSecret}
                      />
                    )}
                  </div>

                  {!loading && testResult ? (
                    <Alert variant={testResult.state === 'verified' ? 'success' : 'error'}>
                      {testResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                      <AlertDescription>{testResult.message}</AlertDescription>
                    </Alert>
                  ) : null}
                  {!loading && savedNotice ? (
                    <Alert variant="success">
                      <CircleCheck className="size-4" />
                      <AlertDescription>UPS 配置已保存。</AlertDescription>
                    </Alert>
                  ) : null}
                  {!loading && (error || secretReveal.revealError) ? (
                    <Alert variant="error">
                      <CircleAlert className="size-4" />
                      <AlertDescription>{error || secretReveal.revealError}</AlertDescription>
                    </Alert>
                  ) : null}
                </>
              )}
            </FramePanel>
          </Frame>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

// ============================================================================
// YunTu 云途 Config Dialog
// ============================================================================

export function YunTuSettingsDialog({
  app,
  canManage,
  initiallyOpen = false,
}: {
  app: IntegrationCardApp;
  canManage: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(canManage && initiallyOpen);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<YunTuConfigurationResponse | null>(null);
  const dialogSignal = useRef<AbortSignal | null>(null);
  const hasProductionConfig = config?.configured === true && config.environment === 'production';
  const needsProductionCredentials = config?.configured === true && !hasProductionConfig;
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [sourceKey, setSourceKey] = useState('');
  const [originCode, setOriginCode] = useState('');
  const [testResult, setTestResult] = useState<ShippingTestResponse | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  const secretReveal = useCredentialReveal('yuntu_app_secret', config?.revision, open && canManage && !loading && hasProductionConfig);

  const ready = Boolean(config && !loading && !loadError && busy === null);
  useLayoutEffect(() => {
    setConfig(null);
    setBusy(null);
    setLoading(true);
    setLoadError('');
    setError('');
    setTestResult(null);
    setSavedNotice(false);
    setAppId('');
    setSourceKey('');
    setOriginCode('');
    setAppSecret('');
    secretReveal.clear();
    if (!open || !canManage) return;
    const controller = new AbortController();
    dialogSignal.current = controller.signal;
    void shippingIntegrationsApi
      .getYunTu(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setConfig(data);
        setAppId(data.environment === 'production' ? data.appId ?? '' : '');
        setSourceKey(data.environment === 'production' ? data.sourceKey ?? '' : '');
        setOriginCode(data.environment === 'production' ? data.originCode ?? '' : '');
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError('暂时无法读取云途配置。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, canManage, secretReveal.accountScope]);

  async function handleTest() {
    const signal = dialogSignal.current;
    if (!ready || !signal || signal.aborted || secretReveal.accountScope !== getMemoryCacheScope()) return;
    setBusy('test');
    setError('');
    setSavedNotice(false);
    setTestResult(null);
    try {
      const res = await shippingIntegrationsApi.testYunTu({
        environment: 'production',
        appId: appId.trim() || undefined,
        appSecret: appSecret.trim() || undefined,
        sourceKey: sourceKey.trim() || undefined,
      });
      if (!signal.aborted) setTestResult(res);
    } catch {
      if (!signal.aborted) setError('云途连通测试失败。');
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  async function handleSave() {
    const signal = dialogSignal.current;
    if (!ready || !signal || signal.aborted || secretReveal.accountScope !== getMemoryCacheScope()) return;
    if (!appId.trim()) {
      setError('请填写云途 App ID。');
      return;
    }
    if (!hasProductionConfig && !appSecret.trim()) {
      setError('请填写云途 App Secret。');
      return;
    }
    setBusy('save');
    setError('');
    setSavedNotice(false);
    try {
      const updated = await shippingIntegrationsApi.saveYunTu({
        environment: 'production',
        appId: appId.trim(),
        appSecret: appSecret.trim() || undefined,
        sourceKey: sourceKey.trim() || null,
        originCode: originCode.trim() || null,
        revision: config?.revision ?? null,
      });
      if (secretReveal.accountScope !== getMemoryCacheScope()) return;
      if (!signal.aborted) {
        setConfig(updated);
        setAppSecret('');
        secretReveal.clear();
        setSavedNotice(true);
      }
      await refreshIntegrationAfterWrite('lifecycle');
    } catch {
      if (!signal.aborted) setError('保存云途配置失败。');
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={!canManage} onClick={() => setOpen(true)}>
        配置
      </Button>
      {canManage && open ? (
        <Modal
          close={() => {
            secretReveal.clear();
            setOpen(false);
          }}
          bodyLayout="flush"
          width="wide"
          title={`配置 ${app.name ?? '云途 (YunTu)'}`}
          footer={
            <div className={integrationDialogFooter}>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" disabled={!ready} onClick={handleTest}>
                  {busy === 'test' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  测试认证
                </Button>
                {hasProductionConfig && config?.enabled && !loading && !loadError ? (
                  <ShippingRateTrialButton providerId="yuntu" providerName="云途 (YunTu)" disabled={!ready} />
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  关闭
                </Button>
                <Button type="button" size="sm" disabled={!ready} onClick={handleSave}>
                  {busy === 'save' ? <Spinner className="mr-1.5 size-3.5" /> : null}
                  保存配置
                </Button>
              </div>
            </div>
          }
        >
          <div className="grid gap-4 px-5 py-4">
            <IntegrationDialogIdentity
              id={app.id}
              name={app.name ?? '云途 (YunTu)'}
              purpose={app.purpose}
              badge={statusBadge(hasProductionConfig, config?.enabled, config?.health)}
            />
            <Frame>
              <FrameHeader>
                <FrameTitle>连接配置</FrameTitle>
              </FrameHeader>
              <FramePanel className="grid gap-4" aria-busy={loading || undefined} aria-label={loading ? '正在读取配置' : undefined}>
                {loadError && !loading ? (
                  <Alert variant="error">
                    <CircleAlert className="size-4" />
                    <AlertDescription>{loadError}</AlertDescription>
                  </Alert>
                ) : (
                  <>
                    {!loading && needsProductionCredentials ? (
                      <Alert variant="error">
                        <CircleAlert className="size-4" />
                        <AlertDescription>原配置使用测试凭据，请重新填写正式账号凭据。</AlertDescription>
                      </Alert>
                    ) : null}

                  <div className="grid gap-1.5">
                    <label htmlFor="yuntu-appid" className="text-sm font-medium">
                      云途 App ID
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <Input
                        id="yuntu-appid"
                        name="yuntu-appid"
                        autoComplete="off"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        value={appId}
                        placeholder="输入云途 App ID"
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setAppId(e.target.value)}
                      />
                    )}
                  </div>

                  <div className="grid gap-1.5">
                    <label htmlFor="yuntu-secret" className="text-sm font-medium">
                      云途 App Secret
                    </label>
                    {loading ? <Skeleton className="h-8 w-full" /> : (
                      <IntegrationSecretInput
                        id="yuntu-secret"
                        label="App Secret"
                        value={appSecret}
                        saved={Boolean(hasProductionConfig && config?.hasAppSecret)}
                        revealed={secretReveal.revealed}
                        revealBusy={secretReveal.busy}
                        placeholder={hasProductionConfig && config?.hasAppSecret ? '已保存，留空保留旧值' : '输入云途 App Secret'}
                        onToggleReveal={secretReveal.toggle}
                        onClearReveal={secretReveal.clear}
                        onChange={setAppSecret}
                      />
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="grid gap-1.5">
                      <label htmlFor="yuntu-source" className="text-sm font-medium">
                        SourceKey（可选）
                      </label>
                      {loading ? <Skeleton className="h-8 w-full" /> : (
                        <Input
                          id="yuntu-source"
                          value={sourceKey}
                          placeholder="直客账号可留空"
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSourceKey(e.target.value)}
                        />
                      )}
                    </div>
                    <div className="grid gap-1.5">
                      <label htmlFor="yuntu-origin" className="text-sm font-medium">
                        计费地点（可选）
                      </label>
                      {loading ? <Skeleton className="h-8 w-full" /> : (
                        <Input
                          id="yuntu-origin"
                          value={originCode}
                          placeholder="留空用账号默认值"
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setOriginCode(e.target.value)}
                        />
                      )}
                    </div>
                  </div>

                  {!loading && testResult ? (
                    <Alert variant={testResult.state === 'verified' ? 'success' : 'error'}>
                      {testResult.state === 'verified' ? <CircleCheck className="size-4" /> : <CircleAlert className="size-4" />}
                      <AlertDescription>{testResult.message}</AlertDescription>
                    </Alert>
                  ) : null}
                  {!loading && savedNotice ? (
                    <Alert variant="success">
                      <CircleCheck className="size-4" />
                      <AlertDescription>云途 (YunTu) 配置已保存。</AlertDescription>
                    </Alert>
                  ) : null}
                  {!loading && (error || secretReveal.revealError) ? (
                    <Alert variant="error">
                      <CircleAlert className="size-4" />
                      <AlertDescription>{error || secretReveal.revealError}</AlertDescription>
                    </Alert>
                  ) : null}
                </>
              )}
            </FramePanel>
          </Frame>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
