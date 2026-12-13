const root = '/api/integrations/nylas';
export const localNylasSetupUrl = 'http://localhost:4180/settings/connections?category=mail';
const errorText = {
  invalid_input: '请检查连接名称、区域和 API Key。',
  provider_auth: 'Nylas 拒绝了凭据。请确认 API Key、区域及权限。',
  provider_limit: 'Nylas 限流，请稍后再试。',
  application_mismatch: '测试的应用和已保存的应用不同，原配置没有更改。',
  callback_unavailable: 'Nylas 尚未确认此回调地址。请在控制台登记后重试。',
  missing_configuration: '请先保存 Nylas 应用配置。',
  stale_test: '测试已过期，请重新测试。',
  busy: '有操作正在进行，请稍后重试。',
  mail_not_connected: '没有已授权的邮箱，请先添加邮箱。',
  mail_inbox_unavailable: 'Nylas 未识别到该邮箱的收件箱。',
  mail_folder_unavailable: '邮箱服务商没有提供独立的此类文件夹。',
  mail_cursor_expired: '这个列表已过期，请刷新收件箱后重试。',
  provider_not_found: 'Nylas 找不到这封邮件或该邮箱已断开。',
};

export function canUseLocalNylasEndpoint() {
  return window.isSecureContext && window.location.hostname === 'localhost';
}

async function request(path, payload, signal) {
  const response = await fetch(root + path, {
    method: payload ? 'POST' : 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal,
    ...(payload
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
      : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(errorText[data?.error] ?? '连接暂未完成，请稍后重试。');
    error.retryAfter = Number.isInteger(data?.retryAfter) ? data.retryAfter : 0;
    throw error;
  }
  return data;
}

export const readNylasConnection = (signal) => request('/status', null, signal);
export const testNylasConnection = (values) => request('/test', values);
export const saveNylasConnection = (testId) => request('/save', { testId });
export const readNylasMailAccounts = (signal) => request('/mail/accounts', null, signal);
export const readNylasInbox = (account, cursor, signal, view = 'inbox') =>
  request(
    '/mail/inbox?' + new URLSearchParams({ account, view, ...(cursor ? { cursor } : {}) }),
    null,
    signal,
  );
export const readNylasThread = (account, thread, cursor, signal) =>
  request(
    '/mail/thread?' + new URLSearchParams({ account, thread, ...(cursor ? { cursor } : {}) }),
    null,
    signal,
  );
export async function authorizeNylasMailbox(region) {
  const { url } = await request('/authorize', {});
  const target = new URL(url);
  const origins = { us: 'https://api.us.nylas.com', eu: 'https://api.eu.nylas.com' };
  if (
    target.origin !== origins[region] ||
    target.pathname !== '/v3/connect/auth' ||
    target.username ||
    target.password
  ) {
    throw new Error('授权地址无效。');
  }
  window.location.assign(target.href);
}
