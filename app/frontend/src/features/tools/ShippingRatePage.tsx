import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ChevronDown, RefreshCw, Search } from 'lucide-react';
import { useTable, type ColumnDef, type TableFeatures } from '@tanstack/react-table';
import { DataGrid, dataGridFeatures } from '@/components/reui/data-grid/data-grid';
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Combobox,
  ComboboxInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
} from '@/components/ui/combobox';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { CountryCombobox, countryDisplayName } from '@/components/common/CountryCombobox';
import { WorkspaceDatePicker } from '@/components/common/WorkspaceDatePicker';
import {
  WorkspaceTabs,
  WorkspaceTab,
  WorkspaceTabList,
  WorkspaceTabPanel,
} from '@/components/common/WorkspaceTabs';
import {
  shippingAddressFields,
  loadShippingGeography,
  shippingSearchText,
  carrierRegionCode,
  shippingPostalPlaceholder,
  type ShippingRegion,
  type ShippingAddressField,
} from '@/components/common/shipping-address-model';
import { ShippingCustomsFields } from '@/components/common/ShippingCustomsFields';
import {
  emptyCustomsDeclaration,
  hasCrossBorderCustoms,
  parseCustomsDeclaration,
  type CustomsDeclarationFields,
} from '@/components/common/shipping-customs-model';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { workspacePaths } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import { toolsApi } from '@/services/tools';
import type { ShippingRateQuoteResponse } from '@/generated/api/types.gen';
import {
  formatQuotePrice,
  localShipDate,
  quoteRows,
  shippingQuoteError,
  type RateSort,
  type QuoteRow,
} from './shipping-rates-model';

type Settings = {
  originCountry?: string | null;
  originPostalCode?: string | null;
  originCity?: string | null;
  originStateProvince?: string | null;
  availableProviders: Array<{ providerId: string; carrierName: string; environment: string }>;
};

type Criteria = {
  destinationCountry: string;
  destinationPostalCode: string;
  destinationCity: string;
  destinationStateProvince: string;
  weight: string;
  shipDate: string;
  length: string;
  width: string;
  height: string;
};

const columns: ColumnDef<TableFeatures, QuoteRow, unknown>[] = [
  {
    id: 'carrier',
    header: '运输商',
    size: 155,
    cell: ({ row }) => (
      <div className="flex items-center gap-2">
        <IntegrationBrand id={row.original.providerId} compact />
        <span>{row.original.carrierName}</span>
        {row.original.isSandbox && (
          <Badge variant="outline" size="sm">
            测试报价
          </Badge>
        )}
      </div>
    ),
  },
  {
    id: 'service',
    header: '运输服务',
    size: 230,
    cell: ({ row }) => (
      <div className="flex min-w-0 flex-col gap-1">
        <span className="whitespace-normal">{row.original.serviceName}</span>
        {row.original.serviceCode && (
          <span className="text-xs text-muted-foreground">{row.original.serviceCode}</span>
        )}
      </div>
    ),
  },
  {
    id: 'delivery',
    header: '预计送达',
    size: 140,
    cell: ({ row }) => row.original.deliveryDate || '—',
  },
  {
    id: 'transit',
    header: '运输时效',
    size: 110,
    cell: ({ row }) =>
      row.original.transitDays
        ? Number.isFinite(Number(row.original.transitDays))
          ? `${row.original.transitDays} 天`
          : row.original.transitDays
        : '—',
  },
  {
    id: 'billed',
    header: '计费重量',
    size: 105,
    cell: ({ row }) =>
      row.original.billedWeight != null
        ? `${row.original.billedWeight} ${row.original.billedWeightUnit ?? ''}`.trim()
        : '—',
  },
  {
    id: 'price',
    header: '总运费',
    size: 140,
    cell: ({ row }) => (
      <div className="flex flex-col gap-1">
        <span className="font-medium tabular-nums">
          {formatQuotePrice(row.original.totalAmount, row.original.currency)}
        </span>
        <span className="text-xs text-muted-foreground">
          {row.original.rateKind === 'negotiated'
            ? '协议价'
            : row.original.rateKind === 'public'
              ? '公开价'
              : '费率类型未确认'}
        </span>
      </div>
    ),
  },
];

export function ShippingRatePage({ settings }: { settings: Settings }) {
  const [criteria, setCriteria] = useState<Criteria>(() => ({
    destinationCountry: '',
    destinationPostalCode: '',
    destinationCity: '',
    destinationStateProvince: '',
    weight: '',
    shipDate: localShipDate(),
    length: '',
    width: '',
    height: '',
  }));
  const [advanced, setAdvanced] = useState(false);
  const [addressMore, setAddressMore] = useState(false);
  const [geography, setGeography] = useState<{ country: string; regions: ShippingRegion[] }>({
    country: '',
    regions: [],
  });
  const [regionCode, setRegionCode] = useState('');
  const [regionSearch, setRegionSearch] = useState('');
  const regions = geography.country === criteria.destinationCountry ? geography.regions : [];
  const regionMap = useMemo(() => new Map(regions.map((region) => [region[0], region])), [regions]);
  const regionOptions = useMemo(() => {
    const codes = [...regionMap.keys()];
    const manual = carrierRegionCode(regionSearch);
    if (manual && !regionMap.has(manual)) codes.push(manual);
    return codes;
  }, [regionMap, regionSearch]);
  const cityOptions = useMemo(() => {
    const query = shippingSearchText(criteria.destinationCity);
    const source = regionCode
      ? (regionMap.get(regionCode)?.[3] ?? [])
      : regions.flatMap((region) => region[3]);
    const matches = new Set<string>();
    for (const [name, native] of source) {
      if (!query || shippingSearchText(`${name} ${native ?? ''}`).includes(query))
        matches.add(name);
      if (matches.size >= 60) break;
    }
    if (criteria.destinationCity.trim()) matches.add(criteria.destinationCity.trim());
    return [...matches];
  }, [regions, regionMap, regionCode, criteria.destinationCity]);
  const [customsOpen, setCustomsOpen] = useState(false);
  const [customs, setCustoms] = useState(emptyCustomsDeclaration);
  const hasFedex = settings.availableProviders.some((p) => p.providerId === 'fedex');
  const hasUps = settings.availableProviders.some((p) => p.providerId === 'ups');
  const showCustoms = hasCrossBorderCustoms(
    settings.originCountry,
    criteria.destinationCountry,
    settings.availableProviders.map((p) => p.providerId),
  );
  const needsCity =
    ['HK', 'AE'].includes(criteria.destinationCountry) &&
    settings.availableProviders.some((p) => ['fedex', 'ups'].includes(p.providerId));
  const addressFields = shippingAddressFields(criteria.destinationCountry);
  const upsUsCityHint =
    criteria.destinationCountry === 'US' &&
    settings.availableProviders.some((p) => p.providerId === 'ups');
  const [response, setResponse] = useState<ShippingRateQuoteResponse | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [provider, setProvider] = useState('all');
  const [sort, setSort] = useState<RateSort>('price');
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    const country = criteria.destinationCountry;
    void loadShippingGeography(country)
      .then((regions) => {
        if (active) setGeography({ country, regions });
      })
      .catch(() => {
        if (active) setGeography({ country, regions: [] });
      });
    return () => {
      active = false;
    };
  }, [criteria.destinationCountry]);

  useEffect(
    () => () => {
      controller.current?.abort();
      controller.current = null;
    },
    [],
  );
  function clearQuote() {
    controller.current?.abort();
    controller.current = null;
    setPending(false);
    setResponse(null);
    setError('');
  }
  function editCustoms(fields: CustomsDeclarationFields) {
    clearQuote();
    setCustoms(fields);
  }
  function edit(key: keyof Criteria, value: string) {
    clearQuote();
    if (key === 'destinationCountry' && value !== criteria.destinationCountry) {
      setCustoms(emptyCustomsDeclaration());
      setAddressMore(false);
      setCustomsOpen(false);
      setRegionCode('');
      setRegionSearch('');
    }
    setCriteria((current) => ({
      ...current,
      ...(key === 'destinationCountry' && value !== current.destinationCountry
        ? { destinationStateProvince: '', destinationCity: '', destinationPostalCode: '' }
        : {}),
      [key]: value,
    }));
  }

  function selectRegion(code: string) {
    if (code === regionCode) return;
    clearQuote();
    setRegionCode(code);
    setRegionSearch('');
    setCriteria((current) => ({
      ...current,
      destinationStateProvince: carrierRegionCode(code),
      destinationCity: '',
    }));
  }

  async function query(event?: FormEvent<HTMLFormElement>, forceRefresh = false) {
    event?.preventDefault();
    if (controller.current) return;
    const weight = Number(criteria.weight);
    if (
      !criteria.destinationCountry ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      !criteria.shipDate ||
      criteria.shipDate < localShipDate()
    ) {
      setError('请填写目的国家/地区、有效重量和发货日期。');
      return;
    }
    const dimensions = [criteria.length, criteria.width, criteria.height];
    if (
      dimensions.some(Boolean) &&
      !dimensions.every(
        (value) => value !== '' && Number.isFinite(Number(value)) && Number(value) > 0,
      )
    ) {
      setError('请填写完整且有效的长、宽、高，或全部留空。');
      setAdvanced(true);
      return;
    }
    const customsResult = showCustoms ? parseCustomsDeclaration(customs, weight) : {};
    if (customsResult.error) {
      setError(customsResult.error);
      setCustomsOpen(true);
      return;
    }
    const next = new AbortController();
    controller.current = next;
    setPending(true);
    setError('');
    if (!forceRefresh) setProvider('all');
    try {
      const body = {
        destinationCountry: criteria.destinationCountry,
        destinationPostalCode: criteria.destinationPostalCode.trim() || null,
        destinationCity: criteria.destinationCity.trim() || null,
        destinationStateProvince: criteria.destinationStateProvince.trim() || null,
        weight,
        weightUnit: 'kg' as const,
        shipDate: criteria.shipDate,
        ...(dimensions.every(Boolean)
          ? {
              length: Number(criteria.length),
              width: Number(criteria.width),
              height: Number(criteria.height),
              dimensionUnit: 'cm' as const,
            }
          : {}),
        ...(customsResult.declaration ? { customsDeclaration: customsResult.declaration } : {}),
        providers: settings.availableProviders.map((item) => item.providerId),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      };
      const data = await toolsApi.quoteRates(body, next.signal);
      if (controller.current === next && !next.signal.aborted) {
        if (
          forceRefresh &&
          !data.carriers.some((carrier) => carrier.success && carrier.quotes.length)
        ) {
          setError('重新报价失败，保留上次报价。');
        } else {
          setResponse(data);
        }
      }
    } catch (failure) {
      if (controller.current === next && !next.signal.aborted)
        setError(shippingQuoteError(failure));
    } finally {
      if (controller.current === next) {
        controller.current = null;
        setPending(false);
      }
    }
  }

  const rows = useMemo(() => quoteRows(response, provider, sort), [response, provider, sort]);
  const carrierReports = response?.carriers.filter(
    (carrier) => provider === 'all' || carrier.providerId === provider,
  );
  const originLabel = settings.originCountry
    ? countryDisplayName(settings.originCountry)
    : '未设置';
  const providerTabs = [{ providerId: 'all', carrierName: '全部' }, ...settings.availableProviders];
  const table = useTable({
    features: dataGridFeatures,
    data: rows,
    columns,
    getRowId: (row: QuoteRow) => row.id,
    state: { pagination: { pageIndex: 0, pageSize: Math.max(rows.length, 1) } },
  });

  function renderAddressField(field: ShippingAddressField) {
    const meta = {
      postal: {
        id: 'shipping-postcode',
        label: '目的邮编',
        key: 'destinationPostalCode',
        placeholder: shippingPostalPlaceholder(criteria.destinationCountry),
      },
      city: {
        id: 'shipping-destinationCity',
        label: '目的城市',
        key: 'destinationCity',
        placeholder: '城市名称',
      },
      state: {
        id: 'shipping-destinationStateProvince',
        label: '目的州/省',
        key: 'destinationStateProvince',
        placeholder: '州/省代码（选填）',
      },
    } as const;
    const { id, label, key, placeholder } = meta[field];
    return (
      <div key={field} className="flex min-w-0 flex-col gap-2">
        <Label htmlFor={id}>{label}</Label>
        {field === 'state' && regions.length ? (
          <>
            <Combobox
              items={regionOptions}
              value={regionCode || criteria.destinationStateProvince || null}
              onValueChange={(code: string | null) => selectRegion(code ?? '')}
              onInputValueChange={(value: string, details: { reason: string }) => {
                if (details.reason === 'input-change') setRegionSearch(value);
              }}
              itemToStringLabel={(code: string) => regionMap.get(code)?.[1] ?? code}
              itemToStringValue={(code: string) => code}
              filter={(code: string, query: string) => {
                const region = regionMap.get(code);
                const exact = query.normalize('NFKC').trim().toUpperCase();
                if (regionMap.has(exact)) return code === exact;
                return shippingSearchText(
                  `${code} ${region?.[1] ?? ''} ${region?.[2] ?? ''}`,
                ).includes(shippingSearchText(query));
              }}
            >
              <ComboboxInput id={id} placeholder="搜索州/省或代码" className="w-full" showClear />
              <ComboboxContent>
                <ComboboxEmpty>无匹配地区</ComboboxEmpty>
                <ComboboxList>
                  {(code: string) => (
                    <ComboboxItem key={code} value={code}>
                      <span className="min-w-0 flex-1 truncate">
                        {regionMap.get(code)?.[1] ?? code}
                      </span>
                      <small className="shrink-0 text-muted-foreground">{code}</small>
                    </ComboboxItem>
                  )}
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
            {regionCode && !carrierRegionCode(regionCode) && (
              <small className="text-muted-foreground">用于筛选城市，不传递该地区代码。</small>
            )}
          </>
        ) : field === 'city' && regions.length ? (
          <Combobox
            items={cityOptions}
            value={criteria.destinationCity || null}
            inputValue={criteria.destinationCity}
            onInputValueChange={(value: string, details: { reason: string }) => {
              if (details.reason === 'input-change' && value !== criteria.destinationCity)
                edit(key, value);
            }}
            onValueChange={(value: string | null) => {
              if ((value ?? '') !== criteria.destinationCity) edit(key, value ?? '');
            }}
            filter={() => true}
          >
            <ComboboxInput id={id} placeholder="搜索或填写城市" className="w-full" showClear />
            <ComboboxContent>
              <ComboboxEmpty>可直接填写城市</ComboboxEmpty>
              <ComboboxList>
                {(name: string) => (
                  <ComboboxItem key={name} value={name}>
                    {name}
                  </ComboboxItem>
                )}
              </ComboboxList>
            </ComboboxContent>
          </Combobox>
        ) : (
          <Input
            id={id}
            value={criteria[key]}
            placeholder={placeholder}
            onChange={(event) => edit(key, event.target.value)}
          />
        )}
      </div>
    );
  }
  return (
    <>
      <div className="flex items-center gap-3">
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回工具"
          onClick={() => navigateTo(workspacePaths.tools)}
        >
          <ArrowLeft aria-hidden="true" />
        </Button>
        <h1 className="text-lg font-medium">运费查询</h1>
      </div>
      <Frame spacing="sm">
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <FrameTitle>查询条件</FrameTitle>
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            发货地：<span className="font-medium text-foreground">{originLabel}</span>
          </p>
        </FrameHeader>
        <FramePanel fit={undefined} className="flex flex-col gap-3">
          <form onSubmit={query} className="flex flex-col gap-3">
            <div
              className={`grid items-end gap-3 sm:grid-cols-2 ${
                addressFields.primary.length === 2
                  ? 'xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.25fr)_auto]'
                  : addressFields.primary.length === 1
                    ? 'xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.25fr)_auto]'
                    : 'xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.25fr)_auto]'
              }`}
            >
              <div className="flex min-w-0 flex-col gap-2">
                <Label htmlFor="shipping-country">目的国家/地区</Label>
                <CountryCombobox
                  id="shipping-country"
                  value={criteria.destinationCountry}
                  onValueChange={(value) => edit('destinationCountry', value)}
                  placeholder="搜索国家或地区"
                />
              </div>
              {addressFields.primary.map(renderAddressField)}
              <div className="flex min-w-0 flex-col gap-2">
                <Label htmlFor="shipping-weight">重量（kg）</Label>
                <Input
                  required
                  id="shipping-weight"
                  type="number"
                  min={0.001}
                  step="any"
                  value={criteria.weight}
                  onChange={(event) => edit('weight', event.target.value)}
                  placeholder="重量"
                />
              </div>
              <div className="flex min-w-0 flex-col gap-2">
                <Label htmlFor="shipping-date">发货日期</Label>
                <WorkspaceDatePicker
                  required
                  id="shipping-date"
                  min={localShipDate()}
                  value={criteria.shipDate}
                  onValueChange={(value) => edit('shipDate', value)}
                  className="w-full"
                />
              </div>
              <Button
                type="submit"
                disabled={
                  pending ||
                  !criteria.destinationCountry ||
                  !criteria.weight ||
                  !settings.availableProviders.length
                }
              >
                {pending ? <Spinner /> : <Search aria-hidden="true" />}
                {pending ? '查询中…' : '查询运费'}
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {addressFields.additional.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={addressMore}
                  onClick={() => setAddressMore(!addressMore)}
                >
                  <ChevronDown
                    aria-hidden="true"
                    className={addressMore ? 'rotate-180' : undefined}
                  />{' '}
                  更多地址
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={advanced}
                onClick={() => setAdvanced(!advanced)}
              >
                <ChevronDown aria-hidden="true" className={advanced ? 'rotate-180' : undefined} />{' '}
                包裹尺寸
              </Button>
              {showCustoms && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={customsOpen}
                  onClick={() => setCustomsOpen(!customsOpen)}
                >
                  <ChevronDown
                    aria-hidden="true"
                    className={customsOpen ? 'rotate-180' : undefined}
                  />{' '}
                  跨境货品申报（仅询价）
                </Button>
              )}
              {upsUsCityHint && !criteria.destinationCity.trim() && (
                <span className="text-xs text-muted-foreground">UPS 预计送达需填写城市。</span>
              )}
            </div>
            {addressMore && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  {[...addressFields.additional]
                    .sort((a, b) => (a === 'state' ? -1 : b === 'state' ? 1 : 0))
                    .map(renderAddressField)}
                </div>
                {regions.length > 0 && (
                  <a
                    className="self-start text-xs text-muted-foreground hover:underline"
                    href="https://github.com/dr5hn/countries-states-cities-database"
                    target="_blank"
                    rel="noreferrer"
                  >
                    地区数据：Countries States Cities Database（ODbL）
                  </a>
                )}
              </>
            )}
            {needsCity && !criteria.destinationCity.trim() && (
              <p className="text-sm text-muted-foreground">FedEx / UPS 需填写目的城市。</p>
            )}
            {advanced && (
              <div className="grid gap-3 sm:grid-cols-3">
                {(
                  [
                    ['length', '长（cm）'],
                    ['width', '宽（cm）'],
                    ['height', '高（cm）'],
                  ] as const
                ).map(([key, label]) => (
                  <div className="flex min-w-0 flex-col gap-2" key={key}>
                    <Label htmlFor={`shipping-${key}`}>{label}</Label>
                    <Input
                      id={`shipping-${key}`}
                      type="number"
                      min={0.01}
                      step="any"
                      value={criteria[key]}
                      onChange={(event) => edit(key, event.target.value)}
                    />
                  </div>
                ))}
              </div>
            )}
            {showCustoms && customsOpen && (
              <ShippingCustomsFields
                idPrefix="shipping-customs"
                fedexDateOptional={hasFedex}
                upsDateOptional={hasUps}
                value={customs}
                onChange={editCustoms}
              />
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </form>
        </FramePanel>
      </Frame>
      <WorkspaceTabs value={provider} onValueChange={setProvider} className="min-w-0">
        <Frame spacing="sm">
          <FrameHeader className="flex-row flex-wrap items-center gap-3">
            <FrameTitle>
              查询结果{' '}
              {response && <span className="text-muted-foreground">（{rows.length}）</span>}
            </FrameTitle>
            <div className="order-1 ml-auto flex flex-wrap items-center gap-2 sm:order-2">
              {response?.snapshot && (
                <span className="text-xs text-muted-foreground">
                  {response.snapshot.hit ? '快照' : '报价于'}{' '}
                  {new Date(response.snapshot.capturedAt).toLocaleString('zh-CN', {
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  })}
                </span>
              )}
              {response && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => void query(undefined, true)}
                >
                  {pending ? <Spinner /> : <RefreshCw aria-hidden="true" />}
                  重新报价
                </Button>
              )}
              <Select
                value={sort}
                onValueChange={(value: RateSort | null) => value && setSort(value)}
              >
                <SelectTrigger aria-label="排序方式">
                  <SelectValue>
                    {{ price: '价格（按币种分组）', transit: '运输时效', carrier: '运输商' }[sort]}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="price">价格（按币种分组）</SelectItem>
                  <SelectItem value="transit">运输时效</SelectItem>
                  <SelectItem value="carrier">运输商</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <WorkspaceTabList
              density="compact"
              aria-label="运输商"
              className="order-2 h-auto max-w-full flex-wrap justify-start sm:order-1"
            >
              {providerTabs.map(({ providerId, carrierName }) => (
                <WorkspaceTab key={providerId} value={providerId} className="min-w-0 shrink-0 px-2">
                  {providerId !== 'all' && <IntegrationBrand id={providerId} compact />}
                  {carrierName}
                </WorkspaceTab>
              ))}
            </WorkspaceTabList>
          </FrameHeader>
          {providerTabs.map(({ providerId }) => (
            <WorkspaceTabPanel key={providerId} value={providerId} className="min-w-0">
              {providerId === provider && (
                <FramePanel fit={undefined} className="min-w-0">
                  <div aria-live="polite" className="flex flex-col gap-3">
                    {pending && (
                      <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                        <Spinner /> {response ? '正在更新报价…' : '正在向运输商查询，请稍候…'}
                      </p>
                    )}
                    {!pending && !response && (
                      <p className="py-4 text-center text-sm text-muted-foreground">
                        填写查询条件后，获取运输商实时报价。
                      </p>
                    )}
                    {carrierReports?.map((carrier) =>
                      !carrier.success ? (
                        <div
                          key={carrier.providerId}
                          className="flex flex-wrap items-center gap-2 text-sm"
                        >
                          <IntegrationBrand id={carrier.providerId} compact />
                          <span>{carrier.carrierName}</span>
                          <Badge variant="destructive-light" size="sm">
                            查询失败
                          </Badge>
                          <span className="min-w-0 break-words text-muted-foreground">
                            {carrier.error || '运输商未返回有效结果。'}
                          </span>
                        </div>
                      ) : !carrier.quotes.length ? (
                        <div
                          key={carrier.providerId}
                          className="flex items-center gap-2 text-sm text-muted-foreground"
                        >
                          <IntegrationBrand id={carrier.providerId} compact />
                          {carrier.carrierName}：未返回可用报价
                        </div>
                      ) : null,
                    )}
                    {carrierReports
                      ?.filter((carrier) => carrier.warning)
                      .map((carrier) => (
                        <div key={carrier.providerId} className="flex items-start gap-2 text-sm">
                          <IntegrationBrand id={carrier.providerId} compact />
                          <span className="min-w-0 break-words text-muted-foreground">
                            {carrier.carrierName}：{carrier.warning}
                          </span>
                        </div>
                      ))}
                    {response && rows.length === 0 && (
                      <p className="py-4 text-center text-sm text-muted-foreground">
                        当前筛选下没有可用报价。
                      </p>
                    )}
                  </div>
                  {rows.length > 0 && (
                    <div
                      className={
                        carrierReports?.some(
                          (carrier) =>
                            !carrier.success || !carrier.quotes.length || carrier.warning,
                        )
                          ? 'mt-3 min-w-0 overflow-x-auto'
                          : 'min-w-0 overflow-x-auto'
                      }
                    >
                      <DataGrid
                        table={table}
                        recordCount={rows.length}
                        tableLayout={{ dense: true, headerBackground: true, rowBorder: true }}
                      >
                        <DataGridTable />
                      </DataGrid>
                    </div>
                  )}
                  {response && (
                    <p className="mt-3 text-xs text-muted-foreground">
                      报价可能不含关税及清关费用，最终费用与时效以运输商为准。
                      {rows.some((row) => row.isSandbox) ? '测试报价不代表实际运费。' : ''}
                    </p>
                  )}
                </FramePanel>
              )}
            </WorkspaceTabPanel>
          ))}
        </Frame>
      </WorkspaceTabs>
    </>
  );
}
