import { useState } from 'react';
import { Truck } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/reui/badge';
import { notify } from '@/components/common/notifications';
import { CountryCombobox, isIsoCountryCode } from '@/components/common/CountryCombobox';
import {
  shippingAddressFields,
  isShippingPostalMarket,
  type ShippingAddressField,
} from '@/components/common/shipping-address-model';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { settingsSectionPath } from '../settings-sections';
import { navigateTo } from '@/lib/browser-navigation';
import { useToolsSettings } from '@/features/tools/useToolsSettings';
import { toolsSettingsKey, toolsApi, invalidateToolsSettings } from '@/services/tools';
import { appQueryClient, getMemoryCacheScope } from '@/lib/query-client';

type Settings = NonNullable<ReturnType<typeof useToolsSettings>['data']>;
type Draft = {
  enabled: boolean;
  originCountry: string;
  originPostalCode: string;
  originCity: string;
  originStateProvince: string;
};
function fromSettings(data: Settings): Draft {
  return {
    enabled: data.enabled,
    originCountry: data.originCountry ?? '',
    originPostalCode: data.originPostalCode ?? '',
    originCity: data.originCity ?? '',
    originStateProvince: data.originStateProvince ?? '',
  };
}

function ShippingSettingsForm({ data }: { data: Settings }) {
  const [draft, setDraft] = useState(() => fromSettings(data));
  const [pending, setPending] = useState(false);
  const [addressMore, setAddressMore] = useState(false);
  const patch = (value: Partial<Draft>) => setDraft((current) => ({ ...current, ...value }));
  const validCountry = isIsoCountryCode(draft.originCountry);
  const dirty = JSON.stringify(draft) !== JSON.stringify(fromSettings(data));
  const editable = data.canManage && !pending;
  const hasFedex = data.availableProviders.some(({ providerId }) => providerId === 'fedex');
  const hasUps = data.availableProviders.some(({ providerId }) => providerId === 'ups');
  const hasExpress = hasFedex || hasUps;
  const hasYuntuForOrigin =
    draft.originCountry === 'CN' &&
    data.availableProviders.some(({ providerId }) => providerId === 'yuntu');
  const needsPostal =
    isShippingPostalMarket(draft.originCountry) && hasExpress && !hasYuntuForOrigin;
  const originUsable =
    validCountry &&
    (hasYuntuForOrigin ||
      (hasExpress &&
        (!needsPostal || draft.originPostalCode.trim()) &&
        (draft.originPostalCode.trim() || draft.originCity.trim())));
  const fields = shippingAddressFields(draft.originCountry);
  function renderAddressField(field: ShippingAddressField) {
    if (field === 'postal')
      return (
        <SettingsRow key={field} title="默认发货邮编" labelFor="shipping-origin-postal">
          <Input
            id="shipping-origin-postal"
            value={draft.originPostalCode}
            onChange={(e) => patch({ originPostalCode: e.target.value })}
            disabled={!editable}
            placeholder={needsPostal ? '必填' : '选填'}
            autoComplete="postal-code"
          />
        </SettingsRow>
      );
    if (field === 'city')
      return (
        <SettingsRow key={field} title="默认发货城市" labelFor="shipping-origin-city">
          <Input
            id="shipping-origin-city"
            value={draft.originCity}
            onChange={(e) => patch({ originCity: e.target.value })}
            disabled={!editable}
            placeholder={['HK', 'AE'].includes(draft.originCountry) && hasExpress ? '必填' : '选填'}
            autoComplete="address-level2"
          />
        </SettingsRow>
      );
    return (
      <SettingsRow
        key={field}
        title="发货州 / 省"
        labelFor="shipping-origin-state"
        description="按实际发货地址选填州省代码。"
      >
        <Input
          id="shipping-origin-state"
          value={draft.originStateProvince}
          onChange={(e) => patch({ originStateProvince: e.target.value })}
          disabled={!editable}
          placeholder="选填州 / 省代码"
          autoComplete="address-level1"
        />
      </SettingsRow>
    );
  }
  const canSave = editable && dirty && (!draft.enabled || (data.available && originUsable));
  async function save() {
    if (!canSave) return;
    const scope = getMemoryCacheScope();
    setPending(true);
    try {
      await appQueryClient.cancelQueries({ queryKey: toolsSettingsKey(scope), exact: true });
      if (getMemoryCacheScope() !== scope) return;
      const updated = await toolsApi.updateSettings({
        enabled: draft.enabled,
        originCountry: draft.originCountry || null,
        originPostalCode: draft.originPostalCode.trim() || null,
        originCity: draft.originCity.trim() || null,
        originStateProvince: draft.originStateProvince.trim() || null,
        revision: data.revision ?? null,
      });
      if (getMemoryCacheScope() !== scope) return;
      await appQueryClient.cancelQueries({ queryKey: toolsSettingsKey(scope), exact: true });
      if (getMemoryCacheScope() !== scope) return;
      appQueryClient.setQueryData(toolsSettingsKey(scope), updated);
      void invalidateToolsSettings(scope);
      setDraft(fromSettings(updated));
      notify.success({ title: '已保存运费查询设置' });
    } catch {
      if (getMemoryCacheScope() === scope) {
        notify.error({ title: '未能保存功能设置，请确认物流集成及设置状态后重试。' });
        void invalidateToolsSettings(scope);
      }
    } finally {
      setPending(false);
    }
  }
  return (
    <SettingsGroup
      id="shipping-tool"
      title="运费查询"
      icon={Truck}
      description="统一查询已连接物流服务的运费。开启后在左侧显示工具入口。"
    >
      <SettingsRow
        title="启用运费查询"
        description={
          data.available
            ? '启用前请选择默认发货国家或地区，并填写对应物流服务所需的邮编、州省，再保存设置。'
            : '至少需要连接一个支持运费查询的物流服务。'
        }
      >
        <Switch
          checked={draft.enabled}
          onCheckedChange={(enabled: boolean) => patch({ enabled })}
          disabled={!editable || (!draft.enabled && (!data.available || !originUsable))}
          aria-label="启用运费查询"
        />
      </SettingsRow>
      <SettingsRow title="可用物流服务">
        {data.availableProviders.length ? (
          <div className="flex flex-wrap justify-end gap-1">
            {data.availableProviders.map((provider) => (
              <Badge key={provider.providerId} variant="outline">
                {provider.carrierName}
              </Badge>
            ))}
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigateTo(settingsSectionPath('connections') + '?category=shipping')}
          >
            连接物流服务
          </Button>
        )}
      </SettingsRow>
      <SettingsRow
        title="默认发货国家或地区"
        labelFor="shipping-origin-country"
        description="计算运费时使用此发货地。"
      >
        <CountryCombobox
          id="shipping-origin-country"
          value={draft.originCountry}
          onValueChange={(originCountry) => {
            if (originCountry !== draft.originCountry) {
              setAddressMore(false);
              patch({
                originCountry,
                originPostalCode: '',
                originCity: '',
                originStateProvince: '',
              });
            }
          }}
          disabled={!editable}
        />
      </SettingsRow>
      {fields.primary.map(renderAddressField)}
      {fields.additional.length > 0 && (
        <SettingsRow title="其他地址信息">
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={addressMore}
            onClick={() => setAddressMore(!addressMore)}
          >
            {addressMore ? '收起地址字段' : '更多地址字段'}
          </Button>
        </SettingsRow>
      )}
      {addressMore && fields.additional.map(renderAddressField)}
      <SettingsRow
        title={data.effectiveEnabled ? '运费查询已启用' : '运费查询未启用'}
        description={
          !data.canManage
            ? '仅管理员可以管理功能配置。'
            : data.enabled && !data.available
              ? '物流连接不可用，工具入口暂时隐藏。'
              : data.enabled && !data.effectiveEnabled
                ? '当前发货地不符合已连接的物流服务要求，工具入口暂时隐藏。'
                : undefined
        }
      >
        <Button size="sm" disabled={!canSave} onClick={save}>
          {pending ? '正在保存…' : '保存设置'}
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}

export function FeaturesSettings({ live }: { live: boolean }) {
  const query = useToolsSettings(live);
  if (!live || !query.eligible)
    return (
      <SettingsGroup id="shipping-tool" title="运费查询" icon={Truck}>
        <SettingsRow title="切换到真实数据后可配置" />
      </SettingsGroup>
    );
  if (query.isPending)
    return (
      <SettingsGroup id="shipping-tool" title="运费查询" icon={Truck}>
        <SettingsRow title="启用运费查询" loading>
          <Switch aria-label="启用运费查询" disabled />
        </SettingsRow>
      </SettingsGroup>
    );
  if (query.isError || !query.data)
    return (
      <SettingsGroup id="shipping-tool" title="运费查询" icon={Truck}>
        <SettingsRow title="暂时无法读取功能配置">
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
            重试
          </Button>
        </SettingsRow>
      </SettingsGroup>
    );
  return (
    <ShippingSettingsForm
      key={`${getMemoryCacheScope()}:${query.data.revision ?? ''}`}
      data={query.data}
    />
  );
}
