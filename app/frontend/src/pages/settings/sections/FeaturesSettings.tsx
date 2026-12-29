import { useRef, useState } from 'react';
import { HardDrive, Truck } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { notify } from '@/components/common/notifications';
import { CountryCombobox, isIsoCountryCode } from '@/components/common/CountryCombobox';
import { isShippingPostalMarket } from '@/components/common/shipping-address-model';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { settingsSectionPath } from '../settings-sections';
import { navigateTo } from '@/lib/browser-navigation';
import { useToolsSettings } from '@/features/tools/useToolsSettings';
import { toolsSettingsKey, toolsApi, invalidateToolsSettings } from '@/services/tools';
import { useWebDavSettings } from '@/features/webdav/useWebDavSettings';
import { webdavErrorMessage } from '@/features/webdav/webdav-format';
import { invalidateWebDavSettings, webdavApi, webdavSettingsKey } from '@/services/webdav';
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

function ShippingSettingsForm({ data, scope }: { data: Settings; scope: string }) {
  const [draft, setDraft] = useState(() => fromSettings(data));
  const [pending, setPending] = useState(false);
  const writeBusy = useRef(false);
  const editable = data.canManage && !pending;
  const hasExpress = data.availableProviders.some(({ providerId }) =>
    providerId === 'fedex' || providerId === 'ups',
  );
  const yuntuAvailable = data.availableProviders.some(({ providerId }) => providerId === 'yuntu');
  const originUsable = (value: Draft) =>
    isIsoCountryCode(value.originCountry) &&
    ((value.originCountry === 'CN' && yuntuAvailable) ||
      (hasExpress &&
        (isShippingPostalMarket(value.originCountry)
          ? !!value.originPostalCode.trim()
          : !!(value.originPostalCode.trim() || value.originCity.trim()))));
  const postalMarket = isShippingPostalMarket(draft.originCountry);
  const needsLocation = hasExpress && !(draft.originCountry === 'CN' && yuntuAvailable) &&
    (postalMarket || !draft.originPostalCode.trim());
  const dirty = JSON.stringify(draft) !== JSON.stringify(fromSettings(data));

  async function save(next: Draft) {
    if (!data.canManage || getMemoryCacheScope() !== scope || writeBusy.current ||
        JSON.stringify(next) === JSON.stringify(fromSettings(data)) ||
        (next.enabled && (!data.available || !originUsable(next)))) return;
    writeBusy.current = true;
    setPending(true);
    try {
      await appQueryClient.cancelQueries({ queryKey: toolsSettingsKey(scope), exact: true });
      if (getMemoryCacheScope() !== scope) return;
      const updated = await toolsApi.updateSettings({
        enabled: next.enabled,
        originCountry: next.originCountry || null,
        originPostalCode: next.originPostalCode.trim() || null,
        originCity: next.originCity.trim() || null,
        originStateProvince: next.originStateProvince.trim() || null,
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
      writeBusy.current = false;
      setPending(false);
    }
  }
  // Keep the currently saved configuration active while an edited origin is incomplete.
  // The enable switch always writes the current valid draft in one revision-checked request.
  function saveOrigin(next: Draft) {
    if (isIsoCountryCode(next.originCountry) && (!data.available || originUsable(next)))
      void save(next);
  }

  return (
    <SettingsGroup id="shipping-tool" title="运费查询" icon={Truck}>
      <SettingsRow
        title="启用运费查询"
        description={
          !data.canManage
            ? '仅管理员可以管理功能配置。'
            : pending
              ? '正在保存…'
              : !data.available
                ? '至少需要连接一个支持运费查询的物流服务。'
                : dirty && !originUsable(draft)
                  ? '补全发货地后生效。'
                  : data.enabled && !data.effectiveEnabled
                    ? '发货地不符合物流服务要求。'
                    : undefined
        }
      >
        <Switch
          checked={data.enabled}
          onCheckedChange={(enabled: boolean) => {
            // Turning off is allowed even if the draft is unfinished. Preserve the
            // last saved origin in that case instead of erasing hidden address data.
            const origin = originUsable(draft) ? draft : fromSettings(data);
            void save({ ...origin, enabled });
          }}
          disabled={!editable || (!data.enabled && (!data.available || !originUsable(draft)))}
          aria-label="启用运费查询"
          aria-busy={pending || undefined}
        />
      </SettingsRow>
      <SettingsRow title="可用物流">
        {data.availableProviders.length ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {data.availableProviders.map((provider) => (
              <ActionTooltip
                key={provider.providerId}
                label={provider.carrierName}
                trigger={
                  <span role="img" aria-label={provider.carrierName}>
                    <IntegrationBrand id={provider.providerId} compact />
                  </span>
                }
              />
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
      <SettingsRow title="默认发货地" labelFor="shipping-origin-country">
        <CountryCombobox
          id="shipping-origin-country"
          value={draft.originCountry}
          onValueChange={(originCountry) => {
            if (originCountry === draft.originCountry) return;
            const saved = fromSettings(data);
            const next = originCountry === saved.originCountry
              ? { ...saved, enabled: data.enabled }
              : { ...draft, originCountry, originPostalCode: '', originCity: '', originStateProvince: '' };
            setDraft(next);
            saveOrigin(next);
          }}
          disabled={!editable}
        />
      </SettingsRow>
      {draft.originCountry && (hasExpress || !data.available) && (
        <SettingsRow
          title={postalMarket ? '默认发货邮编' : '默认发货城市'}
          labelFor={postalMarket ? 'shipping-origin-postal' : 'shipping-origin-city'}
        >
          <Input
            id={postalMarket ? 'shipping-origin-postal' : 'shipping-origin-city'}
            value={postalMarket ? draft.originPostalCode : draft.originCity}
            onChange={(e) => setDraft((current) => ({
              ...current,
              [postalMarket ? 'originPostalCode' : 'originCity']: e.target.value,
            }))}
            onBlur={(e) => {
              // Pointer/keyboard movement to the switch must not start a separate
              // write that prevents its immediate enable/disable request.
              if (!(e.relatedTarget instanceof HTMLElement && e.relatedTarget.closest('[data-slot="switch"]')))
                saveOrigin(draft);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) saveOrigin(draft);
            }}
            disabled={!editable}
            placeholder={needsLocation ? '必填' : '选填'}
            autoComplete={postalMarket ? 'postal-code' : 'address-level2'}
            maxLength={postalMarket ? 32 : 128}
          />
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

const webdavDescription = '启用后，可在「工具」中打开 WebDAV，管理远程文件与访问凭据。';

function WebDavFeatureGroup({ live }: { live: boolean }) {
  const query = useWebDavSettings(live);
  const [pending, setPending] = useState(false);
  const writeBusy = useRef(false);

  if (!live || !query.eligible) {
    return (
      <SettingsGroup
        id="webdav-feature"
        title="WebDAV"
        description={webdavDescription}
        icon={HardDrive}
      >
        <SettingsRow title="切换到真实数据后可配置" />
      </SettingsGroup>
    );
  }

  if (query.isPending) {
    return (
      <SettingsGroup
        id="webdav-feature"
        title="WebDAV"
        description={webdavDescription}
        icon={HardDrive}
      >
        <SettingsRow title="启用 WebDAV" description="允许通过 WebDAV 协议访问和同步文件。" loading>
          <Switch aria-label="启用 WebDAV" disabled />
        </SettingsRow>
      </SettingsGroup>
    );
  }

  if (query.isError || !query.data) {
    return (
      <SettingsGroup
        id="webdav-feature"
        title="WebDAV"
        description={webdavDescription}
        icon={HardDrive}
      >
        <SettingsRow title="暂时无法读取 WebDAV 功能配置">
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
            重试
          </Button>
        </SettingsRow>
      </SettingsGroup>
    );
  }

  const data = query.data;
  const scope = query.scope;
  const r2Ready = data.r2Configured && data.storageState === 'healthy';
  const editable = data.canManage && !pending;

  const description = !data.canManage
    ? '仅管理员可以修改 WebDAV 功能开关。'
    : pending
      ? '正在保存…'
      : !data.r2Configured
        ? '尚未配置 Cloudflare R2 私有存储，无法启用。'
        : data.storageState !== 'healthy'
          ? data.storageMessage || 'R2 存储当前不可用，请检查存储配置。'
          : '允许通过 WebDAV 协议访问和同步文件。';

  async function toggleEnabled(nextEnabled: boolean) {
    if (!data.canManage || writeBusy.current || getMemoryCacheScope() !== scope) return;
    if (nextEnabled && !r2Ready) {
      notify.error({ title: data.storageMessage || 'R2 存储未就绪，无法启用 WebDAV。' });
      return;
    }
    writeBusy.current = true;
    setPending(true);
    try {
      await appQueryClient.cancelQueries({ queryKey: webdavSettingsKey(scope), exact: true });
      if (getMemoryCacheScope() !== scope) return;
      const updated = await webdavApi.updateSettings({
        enabled: nextEnabled,
        revision: data.revision ?? null,
      });
      if (getMemoryCacheScope() !== scope) return;
      appQueryClient.setQueryData(webdavSettingsKey(scope), updated);
      void invalidateWebDavSettings(scope);
      notify.success({ title: nextEnabled ? '已启用 WebDAV 服务' : '已关闭 WebDAV 服务' });
    } catch (error) {
      if (getMemoryCacheScope() === scope) {
        notify.error({ title: webdavErrorMessage(error, '未能保存 WebDAV 功能设置，请重试。') });
        void invalidateWebDavSettings(scope);
      }
    } finally {
      writeBusy.current = false;
      setPending(false);
    }
  }

  return (
    <SettingsGroup
      id="webdav-feature"
      title="WebDAV"
      description={webdavDescription}
      icon={HardDrive}
    >
      <SettingsRow
        title="启用 WebDAV"
        description={description}
      >
        <Switch
          checked={data.enabled}
          onCheckedChange={(checked: boolean) => void toggleEnabled(checked)}
          disabled={!editable || (!data.enabled && !r2Ready)}
          aria-label="启用 WebDAV"
          aria-busy={pending || undefined}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}

export function FeaturesSettings({ live }: { live: boolean }) {
  const query = useToolsSettings(live);
  const scope = getMemoryCacheScope();
  const shippingSection =
    !live || !query.eligible ? (
      <SettingsGroup id="shipping-tool" title="运费查询" icon={Truck}>
        <SettingsRow title="切换到真实数据后可配置" />
      </SettingsGroup>
    ) : query.isPending ? (
      <SettingsGroup id="shipping-tool" title="运费查询" icon={Truck}>
        <SettingsRow title="启用运费查询" loading>
          <Switch aria-label="启用运费查询" disabled />
        </SettingsRow>
      </SettingsGroup>
    ) : query.isError || !query.data ? (
      <SettingsGroup id="shipping-tool" title="运费查询" icon={Truck}>
        <SettingsRow title="暂时无法读取功能配置">
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
            重试
          </Button>
        </SettingsRow>
      </SettingsGroup>
    ) : (
      <ShippingSettingsForm
        key={`${scope}:${query.data.revision ?? ''}`}
        scope={scope}
        data={query.data}
      />
    );

  return (
    <div className="space-y-6">
      {shippingSection}
      <WebDavFeatureGroup live={live} />
    </div>
  );
}
