import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ChevronDown, Search } from 'lucide-react';
import { useTable, type ColumnDef, type TableFeatures } from '@tanstack/react-table';
import { DataGrid, dataGridFeatures } from '@/components/reui/data-grid/data-grid';
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { CountryCombobox } from '@/components/common/CountryCombobox';
import {
  shippingAddressFields,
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
  const addressFields = shippingAddressFields(criteria.destinationCountry, hasUps);
  const upsUsCityHint =
    criteria.destinationCountry === 'US' &&
    settings.availableProviders.some((p) => p.providerId === 'ups');
  const [response, setResponse] = useState<ShippingRateQuoteResponse | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [provider, setProvider] = useState('all');
  const [sort, setSort] = useState<RateSort>('price');
  const controller = useRef<AbortController | null>(null);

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
    }
    setCriteria((current) => ({
      ...current,
      ...(key === 'destinationCountry' && value !== current.destinationCountry
        ? { destinationStateProvince: '', destinationCity: '', destinationPostalCode: '' }
        : {}),
      [key]: value,
    }));
  }

  async function query(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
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
    setResponse(null);
    setProvider('all');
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
      };
      const data = await toolsApi.quoteRates(body, next.signal);
      if (controller.current === next && !next.signal.aborted) setResponse(data);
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
        placeholder: '邮政编码',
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
        <Input
          id={id}
          value={criteria[key]}
          placeholder={placeholder}
          onChange={(event) => edit(key, event.target.value)}
        />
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
          onClick={() => navigateTo('/app/tools')}
        >
          <ArrowLeft aria-hidden="true" />
        </Button>
        <h1 className="text-lg font-medium">运费查询</h1>
      </div>
      <Frame spacing="default">
        <FramePanel fit={undefined} className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            发货地区：
            {[
              settings.originCountry,
              settings.originPostalCode,
              settings.originStateProvince,
              settings.originCity,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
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
                <Label htmlFor="shipping-weight">包裹重量（kg）</Label>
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
                <Input
                  required
                  id="shipping-date"
                  type="date"
                  min={localShipDate()}
                  value={criteria.shipDate}
                  onChange={(event) => edit('shipDate', event.target.value)}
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
                  更多地址字段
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
            </div>
            {addressMore && (
              <div className="grid gap-3 sm:grid-cols-2">
                {addressFields.additional.map(renderAddressField)}
              </div>
            )}
            {needsCity && !criteria.destinationCity.trim() && (
              <p className="text-sm text-muted-foreground">
                香港、阿联酋的 FedEx / UPS
                报价需要目的城市；没有邮编可留空。未填写城市仍可查询其他运输商。
              </p>
            )}
            {upsUsCityHint && !criteria.destinationCity.trim() && (
              <p className="text-sm text-muted-foreground">
                UPS
                美国路线建议填写目的城市，以获取指定发货日期的时效；仅填写邮编时可能只返回普通运价。
              </p>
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
            {showCustoms && !customsOpen && (
              <p className="text-xs text-muted-foreground">
                {hasFedex ? 'FedEx 跨境报价需要真实货品申报。' : ''}
                {hasUps ? 'UPS 可查询普通运价；真实申报信息可用于指定日期时效。' : ''}
                可展开货品申报填写。
                {hasFedex && settings.availableProviders.some((p) => p.providerId !== 'fedex')
                  ? '不填写仍可查询其他运输商。'
                  : ''}
              </p>
            )}
            {showCustoms && customsOpen && (
              <ShippingCustomsFields
                idPrefix="shipping-customs"
                fedexRequired={hasFedex}
                upsDateOptional={hasUps}
                otherCarriersAvailable={settings.availableProviders.some(
                  (p) => p.providerId !== 'fedex',
                )}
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
      <Frame spacing="sm">
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
          <FrameTitle>
            查询结果 {response && <span className="text-muted-foreground">（{rows.length}）</span>}
          </FrameTitle>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={provider}
              onValueChange={(value: string | null) => value && setProvider(value)}
            >
              <SelectTrigger aria-label="筛选运输商">
                <SelectValue>
                  {provider === 'all'
                    ? '全部运输商'
                    : settings.availableProviders.find((item) => item.providerId === provider)
                        ?.carrierName}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部运输商</SelectItem>
                {settings.availableProviders.map((item) => (
                  <SelectItem key={item.providerId} value={item.providerId}>
                    {item.carrierName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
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
        </FrameHeader>
        <FramePanel fit={undefined} className="min-w-0">
          <div aria-live="polite" className="flex flex-col gap-3">
            {pending && (
              <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Spinner /> 正在向运输商查询，请稍候…
              </p>
            )}
            {!pending && !response && (
              <p className="py-4 text-center text-sm text-muted-foreground">
                填写查询条件后，获取运输商实时报价。
              </p>
            )}
            {response?.carriers.map((carrier) =>
              !carrier.success ? (
                <div key={carrier.providerId} className="flex flex-wrap items-center gap-2 text-sm">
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
            {response?.carriers
              .filter((carrier) => carrier.warning)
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
            <div className="min-w-0 overflow-x-auto">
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
              金额以运输商返回的币种为准。报价不保证包含关税、清关及实际发生的额外费用；预计时效以运输商实际履约为准。测试报价不代表实际运费。
            </p>
          )}
        </FramePanel>
      </Frame>
    </>
  );
}
