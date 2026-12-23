import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Languages } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { navigateTo } from '@/lib/browser-navigation';
import { broadcastQueryInvalidation, getMemoryCacheScope } from '@/lib/query-client';
import { listAgentModels, listAgentProviders } from '@/services/agent';
import { getLifecycleSummary, integrationStatuses } from '@/services/integrations/connection-state';
import {
  mailTranslationError,
  mailTranslationKeys,
  mailTranslationProviderLabels,
  useMailTranslationPreferences,
} from '@/features/mail/use-mail-translation';
import {
  saveMailTranslationPreferences,
  type MailTranslationPreferences,
} from '@/services/mail-translation';
import { AccountChoice } from '../components/AccountChoice';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';
import { integrationSettingsPath, settingsSectionPath } from '../settings-sections';

const modes = [
  { value: 'manual', label: '手动翻译' },
  { value: 'automatic', label: '自动翻译' },
] as const;
const providers = Object.entries(mailTranslationProviderLabels).map(([value, label]) => ({
  value,
  label,
}));
const languages = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'zh-TW', label: '繁體中文' },
  { value: 'en', label: 'English' },
  { value: 'ja', label: '日本語' },
  { value: 'ko', label: '한국어' },
  { value: 'es', label: 'Español' },
  { value: 'fr', label: 'Français' },
  { value: 'de', label: 'Deutsch' },
] as const;

export function MailTranslationSettings({
  canManageIntegration,
}: {
  canManageIntegration: boolean;
}) {
  const client = useQueryClient();
  const { query, queryKey, scope } = useMailTranslationPreferences(true);
  const integrationSnapshot = useSyncExternalStore(
    integrationStatuses.subscribe,
    integrationStatuses.getSnapshot,
  );
  const mutationKey = ['mail-translation', 'save-preferences', scope] as const;
  const saveFilter = { mutationKey, exact: true } as const;
  const saving = useIsMutating(saveFilter) > 0;
  const mutation = useMutation({
    mutationKey,
    onMutate: ({
      key,
    }: {
      key: typeof queryKey;
      scope: string;
      body: MailTranslationPreferences;
    }) => client.cancelQueries({ queryKey: key, exact: true }),
    mutationFn: ({ scope: owner, body }) => {
      if (getMemoryCacheScope() !== owner) throw new Error('Mail translation session changed');
      // Once authorized, a write may commit even after leaving this view. Let it
      // settle into the shared query rather than cancelling its only response.
      return saveMailTranslationPreferences(body);
    },
    onSuccess: (next, { key, scope: owner }) => {
      if (getMemoryCacheScope() !== owner) return;
      client.setQueryData(key, next);
      void client.invalidateQueries({ queryKey: mailTranslationKeys.message(owner) });
      broadcastQueryInvalidation(mailTranslationKeys.preferences);
    },
    onError: (_error, { key, scope: owner }) => {
      if (getMemoryCacheScope() !== owner) return;
      // A lost response is not proof the write failed. Re-read the authority.
      void client.invalidateQueries({ queryKey: key, exact: true });
    },
  });
  const saveError =
    mutation.isError && mutation.variables?.scope === scope
      ? `未能确认邮件翻译设置已保存。${mailTranslationError(mutation.error)}`
      : '';
  useEffect(() => {
    if (canManageIntegration) void integrationStatuses.refresh('lifecycle');
  }, [canManageIntegration, scope]);

  const loading = query.isPending;
  const data = query.data;
  const disabled = saving || !data || !canManageIntegration;
  const mode = data?.mode ?? 'manual';
  const provider = data?.provider ?? 'google';
  const target = data?.targetLanguage ?? 'zh-CN';
  const providerLabel = mailTranslationProviderLabels[provider];

  const aiProvidersQuery = useQuery({
    queryKey: ['agent', 'providers', 'mail-translation', scope],
    queryFn: () => listAgentProviders(),
    enabled: canManageIntegration && provider === 'ai',
    staleTime: 30_000,
  });
  const aiModelsQuery = useQuery({
    queryKey: ['agent', 'models', 'mail-translation', scope],
    queryFn: () => listAgentModels(),
    enabled: canManageIntegration && provider === 'ai',
    staleTime: 30_000,
  });

  const connectedProviders = useMemo(
    () =>
      (aiProvidersQuery.data?.items ?? []).filter(
        (item) => item.enabled && item.state === 'connected',
      ),
    [aiProvidersQuery.data?.items],
  );
  const connectedProviderIds = useMemo(
    () => new Set(connectedProviders.map((item) => item.providerId)),
    [connectedProviders],
  );
  const availableModels = useMemo(() => {
    const providerNames = new Map(
      connectedProviders.map((item) => [item.providerId, item.displayName]),
    );
    return (aiModelsQuery.data?.items ?? []).filter((model) =>
      connectedProviderIds.has(model.providerId),
    ).map((model) => ({
      value: `${model.providerId}::${model.modelId}`,
      label: `${providerNames.get(model.providerId) ?? model.providerId} · ${model.displayName}`,
    }));
  }, [aiModelsQuery.data?.items, connectedProviderIds, connectedProviders]);

  const selectedAiModelValue = useMemo(() => {
    const current =
      data?.aiProviderId && data?.aiModelId ? `${data.aiProviderId}::${data.aiModelId}` : '';
    if (current && availableModels.some((item) => item.value === current)) {
      return current;
    }
    return availableModels[0]?.value ?? '';
  }, [availableModels, data?.aiModelId, data?.aiProviderId]);
  const aiModelOptions = useMemo(() => availableModels, [availableModels]);

  const integrationId = provider === 'ai' ? 'openai-codex' : 'google-translate';
  const link =
    provider === 'ai'
      ? `${settingsSectionPath('connections')}?category=ai`
      : integrationSettingsPath('google-translate');
  const integration = getLifecycleSummary(integrationSnapshot, integrationId);
  const integrationNotice =
    provider === 'ai'
      ? aiProvidersQuery.isPending
        ? '正在识别系统已连接的 AI 服务与模型…'
        : connectedProviders.length > 0
          ? `已自动识别系统 AI 服务：${connectedProviders.map((item) => item.displayName).join('、')}。`
          : '尚未连接任何系统 AI 服务，请先前往服务连接授权或配置。'
      : !integration
        ? `管理 ${providerLabel} 的配置与启用状态。`
        : !integration.configured
          ? `尚未配置 ${providerLabel}，暂时不能翻译。`
          : !integration.enabled
            ? `${providerLabel} 已停用，暂时不能翻译。`
            : integration.health === 'healthy'
              ? `${providerLabel} 已连接。`
              : `可在服务连接中检查 ${providerLabel} 是否可用。`;
  const languageOptions = languages.some(({ value }) => value === target)
    ? languages
    : [...languages, { value: target, label: target }];

  function update(patch: Partial<MailTranslationPreferences>) {
    if (!data || !canManageIntegration || client.isMutating(saveFilter)) return;
    mutation.mutate({ key: queryKey, scope, body: { ...data, ...patch } });
  }

  return (
    <SettingsGroup id="mail-translation" title="邮件翻译" icon={Languages}>
      <SettingsRow
        title="开启邮件翻译"
        labelFor="mail-translation-enabled"
        loading={loading}
        description={
          canManageIntegration
            ? '打开邮件时始终先显示原文，点击翻译图标才请求译文。'
            : '邮箱管理员可修改翻译设置。打开邮件时始终先显示原文。'
        }
      >
        <Switch
          id="mail-translation-enabled"
          aria-label="开启邮件翻译"
          checked={data?.enabled ?? false}
          disabled={disabled}
          aria-busy={saving}
          onCheckedChange={(enabled: boolean) => void update({ enabled })}
        />
      </SettingsRow>
      {data?.enabled ? (
        <>
          <SettingsRow
            title="翻译方式"
            loading={loading}
            description={
              mode === 'automatic'
                ? '仅在后台翻译开启后收到的新邮件；旧邮件仍可手动翻译。'
                : '仅点击翻译图标后提交；历史邮件不会批量翻译。'
            }
          >
            <AccountChoice
              label="翻译方式"
              options={modes}
              value={mode}
              disabled={disabled}
              onChange={(value) => {
                if (value === 'manual' || value === 'automatic') void update({ mode: value });
              }}
            />
          </SettingsRow>
          <SettingsRow
            title="翻译服务"
            loading={loading}
            description={
              provider === 'ai'
                ? '仅发送待翻译的邮件正文，不发送附件。使用当前账号已连接的 AI 模型。'
                : `启用后，待翻译的邮件正文会发送至 ${providerLabel}，不发送附件。`
            }
          >
            <AccountChoice
              label="翻译服务"
              options={providers}
              value={provider}
              disabled={disabled}
              onChange={(value) => {
                if (value === 'google') {
                  void update({ provider: 'google' });
                } else if (value === 'ai') {
                  const first = availableModels[0]?.value;
                  if (!data?.aiModelId && first) {
                    const sep = first.indexOf('::');
                    void update({
                      provider: 'ai',
                      aiProviderId: sep > 0 ? first.slice(0, sep) : null,
                      aiModelId: sep > 0 ? first.slice(sep + 2) : null,
                    });
                  } else {
                    void update({ provider: 'ai' });
                  }
                }
              }}
            />
          </SettingsRow>
          {provider === 'ai' ? (
            <SettingsRow
              title="AI 翻译模型"
              loading={loading || (canManageIntegration && aiModelsQuery.isPending)}
              description="仅列出当前账号可用的翻译模型，作为独立的邮件翻译偏好保存。"
            >
              <AccountChoice
                label="AI 翻译模型"
                options={aiModelOptions}
                value={selectedAiModelValue}
                placeholder="暂无可用模型"
                singleLine
                disabled={disabled || availableModels.length === 0}
                onChange={(value) => {
                  const sep = value.indexOf('::');
                  if (sep <= 0) return;
                  void update({
                    aiProviderId: value.slice(0, sep),
                    aiModelId: value.slice(sep + 2),
                  });
                }}
              />
            </SettingsRow>
          ) : null}
        </>
      ) : null}
      <SettingsRow title="目标语言" loading={loading}>
        <AccountChoice
          label="目标语言"
          options={languageOptions}
          value={target}
          disabled={disabled}
          onChange={(targetLanguage) => void update({ targetLanguage })}
        />
      </SettingsRow>
      {canManageIntegration && (
        <SettingsRow title="服务连接" description={integrationNotice}>
          <Button
            type="button"
            size="sm"
            variant="outline"
            nativeButton={false}
            render={
              <a
                href={link}
                onClick={(event) => {
                  if (event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
                  event.preventDefault();
                  navigateTo(link);
                }}
              />
            }
          >
            配置服务
          </Button>
        </SettingsRow>
      )}
      {query.isError && !data && (
        <SettingsRow title={<span role="alert">未能读取邮件翻译设置。</span>}>
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
            重试
          </Button>
        </SettingsRow>
      )}
      {saveError && <SettingsRow title={<span role="alert">{saveError}</span>} />}
    </SettingsGroup>
  );
}
