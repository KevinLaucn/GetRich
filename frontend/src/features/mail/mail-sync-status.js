const states = new Set(['idle', 'running', 'retrying', 'complete', 'failed']);
const errorHints = {
  provider_auth: '请重新授权邮箱后再重试。',
  provider_limit: '邮箱服务暂时限流，请稍后重试。',
  provider_rejected: '邮箱服务拒绝了同步请求，请检查授权后重试。',
};
const timestamp = (value) =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

export function normalizeMailSyncStatus(value) {
  if (value?.enabled === false) return { enabled: false };
  if (!states.has(value?.state)) return null;
  return {
    enabled: true,
    state: value.state,
    syncedCount: count(value.syncedCount),
    totalCount: count(value.totalCount),
    finishedAt: timestamp(value.finishedAt),
    lastCompletedAt: timestamp(value.lastCompletedAt),
    lastManualCompletedAt: timestamp(value.lastManualCompletedAt),
    lastSyncedAt: timestamp(value.lastSyncedAt),
    error:
      typeof value.error === 'string' && Object.hasOwn(errorHints, value.error)
        ? value.error
        : null,
  };
}

export const isSyncInProgress = ({ state } = {}) => state === 'running' || state === 'retrying';
export const syncFailureHint = ({ error } = {}) => errorHints[error] ?? '可在邮件设置中重试。';

export function lastSyncTimestamp(status) {
  if (!status || typeof status !== 'object') return null;
  return (
    [status.lastSyncedAt, status.lastManualCompletedAt, status.lastCompletedAt]
      .filter((value) => timestamp(value))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null
  );
}

export function syncCountLabel({ syncedCount } = {}) {
  return syncedCount == null ? '' : `已同步 ${syncedCount.toLocaleString('zh-CN')} 封邮件`;
}

export function syncProgress({ syncedCount, totalCount } = {}) {
  // A changing provider count isn't a denominator until it covers saved rows.
  return totalCount > 0 && syncedCount != null && syncedCount <= totalCount
    ? { value: syncedCount, max: totalCount }
    : null;
}

export function syncRatioLabel({ syncedCount, totalCount } = {}) {
  if (syncedCount == null) return '';
  const total =
    totalCount != null && totalCount >= syncedCount ? totalCount.toLocaleString('zh-CN') : '—';
  return `${syncedCount.toLocaleString('zh-CN')} / ${total} 封`;
}

export function syncNotification(previous, current) {
  if (!previous?.enabled || !current?.enabled) return null;
  if (
    current.state === 'complete' &&
    ((current.lastCompletedAt && current.lastCompletedAt !== previous.lastCompletedAt) ||
      (current.lastManualCompletedAt &&
        current.lastManualCompletedAt !== previous.lastManualCompletedAt))
  )
    return 'complete';
  if (
    current.state === 'failed' &&
    (current.finishedAt ? current.finishedAt !== previous.finishedAt : isSyncInProgress(previous))
  )
    return 'failed';
  return null;
}
