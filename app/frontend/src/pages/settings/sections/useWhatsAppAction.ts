import { useEffect, useRef, useState } from 'react';
import { getMemoryCacheScope } from '@/lib/query-client';

const messages = new Map([
  ['integration_changed', '配置已在其他窗口更新，请重新读取。'],
  ['integration_disabled', '请先启用并验证 WhatsApp 官方接入。'],
  ['whatsapp_template_changed', '模板内容或审批状态已变更，请刷新列表。'],
  ['whatsapp_template_parameters', '请核对模板参数的数量和格式。替换参数后正文最多 1024 字。'],
  ['whatsapp_recipient_not_allowed', '请在 Meta 的 API 设置中添加并验证测试接收号码，再重试。'],
  ['whatsapp_token_invalid', '访问令牌已失效，请更新后重试。'],
  ['whatsapp_phone_missing', '当前授权下未找到该号码，请核对业务账号、号码和访问权限。'],
  ['whatsapp_permission_denied', '请核对 WhatsApp 账号及应用权限。'],
  ['whatsapp_invalid_target', '请核对账号、号码 ID 及测试接收号码。'],
  ['whatsapp_rate_limited', '请求过于频繁，请稍后重试。'],
  ['whatsapp_refused', '平台拒绝了请求，请核对模板和测试号码。'],
  ['whatsapp_resolution_unavailable', '发送满一分钟后才能记录结果。若已超过一分钟，请重新核对上次发送。'],
  ['whatsapp_request_conflict', '这次请求已处理或内容已改变，请核对上次发送。'],
  ['invalid_request', '请检查输入内容、参数和长度。'],
]);

export function useWhatsAppAction(scope: string, refresh: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);
  async function run<T>(perform: (signal: AbortSignal) => Promise<T>, ok: (result: T) => void,
    fallback: string, onError?: (code: string) => void) {
    if (pending.current || scope !== getMemoryCacheScope()) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && scope === getMemoryCacheScope();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      const result = await perform(controller.signal);
      if (current()) ok(result);
    } catch (reason) {
      const code = reason && typeof reason === 'object' && 'code' in reason ? String(reason.code) : '';
      if (current()) {
        setError(messages.get(code) ?? fallback);
        onError?.(code);
        if (['integration_changed', 'integration_disabled', 'whatsapp_token_invalid', 'whatsapp_phone_missing'].includes(code)) await refresh();
      }
    } finally {
      if (current()) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  return { busy, error, run, refresh, clearError: () => setError('') };
}
