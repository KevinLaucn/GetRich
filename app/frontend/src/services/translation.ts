import {
  requestAccountOperation,
  type MailTranslationPreferences,
  type TextTranslationRequest,
} from './http-client.ts';

export type { MailTranslationPreferences as TranslationPreferences };

// This retains the existing preferences route/key namespace to avoid separate
// per-module settings or migrations. Automatic/enablement flags remain mail-specific.
export const translationPreferencesKey = ['mail-translation', 'preferences'] as const;

export function readTranslationPreferences(signal?: AbortSignal) {
  return requestAccountOperation('mailTranslationPreferencesGet', { signal });
}

export function saveTranslationPreferences(body: MailTranslationPreferences, signal?: AbortSignal) {
  return requestAccountOperation('mailTranslationPreferencesUpdate', { body, signal });
}

export function runTextTranslation(body: TextTranslationRequest, signal?: AbortSignal) {
  return requestAccountOperation('translationTextRun', { body, signal });
}

export const translationProviderLabels = {
  google: 'Google Translate',
  ai: 'AI 翻译（系统模型）',
} satisfies Record<MailTranslationPreferences['provider'], string>;

const commonErrors: Record<string, string> = {
  empty_text: '此内容没有可翻译的正文。',
  text_too_long: '此内容太长，暂时无法翻译全文。',
  missing_configuration: '翻译服务尚未配置，请前往服务连接。',
  integration_disabled: '所选翻译服务已停用，请前往服务连接启用。',
  invalid_key: '翻译服务未通过授权，请前往服务连接检查密钥。',
  insufficient_access: '翻译服务权限不足，请前往服务连接检查配置。',
  rate_limited: '翻译服务暂时达到限额，请稍后重试。',
  provider_limit: '翻译服务暂时达到限额，请稍后重试。',
  settings_changed: '翻译设置已变更，请重试。',
  configuration_unverified: 'AI 翻译尚未验证，请前往服务连接测试配置。',
  translation_incomplete: '未收到完整译文，原文不受影响。请稍后重试。',
  translation_refused: '翻译服务未能处理此内容，可切回原文。',
  provider_unavailable: '翻译服务暂时不可用，原文不受影响。',
  model_unavailable: '所选 AI 模型不可用，请检查翻译设置。',
};
const mailErrors: Record<string, string> = {
  empty_text: '此邮件没有可翻译的正文。',
  source_missing: '暂时没有可用的邮件正文。请加载正文后重试。',
  source_changed: '邮件正文已更新，请重新翻译。',
  text_too_long: '这封邮件太长，暂时无法翻译全文。',
  mail_translation_disabled: '邮件翻译已关闭。',
  settings_changed: '邮件翻译设置已变更，请重试。',
  mail_cursor_expired: '邮件标识已过期，请返回列表重新打开。',
  translation_refused: '翻译服务未能处理这封邮件，可切回原文。',
};

export function translationError(error: unknown, code?: string | null, domain?: 'mail'): string {
  const knownCode =
    code ??
    (typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '');
  if (domain === 'mail' && Object.hasOwn(mailErrors, knownCode)) return mailErrors[knownCode];
  return Object.hasOwn(commonErrors, knownCode)
    ? commonErrors[knownCode]
    : '暂时无法翻译，原文不受影响。';
}
