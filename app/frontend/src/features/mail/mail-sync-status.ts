export type MailSyncState = 'idle' | 'running' | 'retrying' | 'complete' | 'failed';

export interface MailSyncStatusInput {
  enabled?: boolean;
  state?: string;
  syncedCount?: number | null;
  totalCount?: number | null;
  finishedAt?: string | null;
  lastCompletedAt?: string | null;
  lastManualCompletedAt?: string | null;
  lastSyncedAt?: string | null;
  error?: string | null;
  processedHistoryId?: string | null;
  observedLatestHistoryId?: string | null;
  lastObservedAt?: string | null;
  unresolvedBadMessages?: number | null;
}

export type NormalizedMailSyncStatus =
  | { enabled: false; lastSyncedAt?: string }
  | {
      enabled: true;
      state: MailSyncState;
      syncedCount: number | null;
      totalCount: number | null;
      finishedAt: string | null;
      lastCompletedAt: string | null;
      lastManualCompletedAt: string | null;
      lastSyncedAt: string | null;
      error: string | null;
      processedHistoryId: string | null;
      observedLatestHistoryId: string | null;
      lastObservedAt: string | null;
      unresolvedBadMessages: number | null;
    };

const states = new Set<string>(['idle', 'running', 'retrying', 'complete', 'failed']);
const stateAliases: Record<string, MailSyncState> = {
  idle: 'idle',
  active: 'idle',
  running: 'running',
  bootstrapping: 'running',
  syncing: 'running',
  retrying: 'retrying',
  rate_limited: 'retrying',
  repair_pending: 'retrying',
  history_expired: 'retrying',
  complete: 'complete',
  failed: 'failed',
  error: 'failed',
  auth_blocked: 'failed',
  revoked: 'failed',
  reauth_required: 'failed',
};
const errorHints: Record<string, string> = {
  provider_auth: '请重新授权邮箱后再重试。',
  provider_configuration_invalid: 'Google Cloud 应用凭据配置有误，请检查集成设置。',
  provider_limit: '邮箱服务暂时限流，请稍后重试。',
  provider_rejected: '邮箱服务拒绝了同步请求，请检查授权后重试。',
  refresh_revoked: 'Google OAuth 授权已过期或被撤销，请重新授权邮箱。',
};
const timestamp = (value: unknown): string | null =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const historyIdText = (value: unknown): string | null =>
  typeof value === 'string' && /^\d+$/.test(value.trim()) ? value.trim() : null;

export function normalizeMailSyncStatus(
  value: MailSyncStatusInput | null | undefined,
): NormalizedMailSyncStatus | null {
  if (value?.enabled === false) {
    const lastSyncedAt = lastSyncTimestamp(value);
    return lastSyncedAt ? { enabled: false, lastSyncedAt } : { enabled: false };
  }
  const mappedState = value?.state ? (stateAliases[value.state] ?? (states.has(value.state) ? (value.state as MailSyncState) : null)) : null;
  if (!value || !mappedState) return null;
  return {
    enabled: true,
    state: mappedState,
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
    processedHistoryId: historyIdText(value.processedHistoryId),
    observedLatestHistoryId: historyIdText(value.observedLatestHistoryId),
    lastObservedAt: timestamp(value.lastObservedAt),
    unresolvedBadMessages: count(value.unresolvedBadMessages),
  };
}

export const isSyncInProgress = ({ state }: { state?: string } = {}): boolean =>
  state === 'running' || state === 'retrying';

export const syncFailureHint = ({ error }: { error?: string | null } = {}): string =>
  (error ? errorHints[error] : undefined) ?? '可在邮件设置中重试。';

export function lastSyncTimestamp(status: MailSyncStatusInput | null | undefined): string | null {
  return timestamp(status?.lastSyncedAt);
}

export function syncFreshnessAdvanced(
  previous: NormalizedMailSyncStatus | null | undefined,
  current: NormalizedMailSyncStatus,
): boolean {
  if (!current.enabled) return false;
  const next = lastSyncTimestamp(current);
  const before = lastSyncTimestamp(previous);
  return next !== null && (before === null || Date.parse(next) > Date.parse(before));
}

export function syncCountLabel({ syncedCount }: { syncedCount?: number | null } = {}): string {
  return syncedCount == null ? '' : `已同步 ${syncedCount.toLocaleString('zh-CN')} 封邮件`;
}

export function syncProgress({
  syncedCount,
  totalCount,
}: {
  syncedCount?: number | null;
  totalCount?: number | null;
} = {}): { value: number; max: number } | null {
  // A changing provider count isn't a denominator until it covers saved rows.
  return typeof totalCount === 'number' &&
    totalCount > 0 &&
    syncedCount != null &&
    syncedCount <= totalCount
    ? { value: syncedCount, max: totalCount }
    : null;
}

export function syncProgressLabel({
  syncedCount,
  totalCount,
}: {
  syncedCount?: number | null;
  totalCount?: number | null;
} = {}): string {
  if (syncedCount == null) return '';
  if (totalCount == null || totalCount < syncedCount) return syncCountLabel({ syncedCount });
  return `${syncedCount.toLocaleString('zh-CN')} / ${totalCount.toLocaleString('zh-CN')} 封`;
}

export function syncLagSummary(
  status: MailSyncStatusInput | NormalizedMailSyncStatus | null | undefined,
): string | null {
  if (!status || status.enabled === false) return null;
  const processed = historyIdText(status.processedHistoryId);
  const observed = historyIdText(status.observedLatestHistoryId);
  if (observed && processed) {
    return BigInt(observed) > BigInt(processed)
      ? `待追平（已观测 ${observed} / 已处理 ${processed}）`
      : `已追平（水位 ${processed}）`;
  }
  if (processed) return `已处理水位 ${processed}`;
  if (observed) return `已观测目标 ${observed}`;
  return null;
}

export function syncNotification(
  previous: NormalizedMailSyncStatus | null | undefined,
  current: NormalizedMailSyncStatus | null | undefined,
): 'complete' | 'failed' | null {
  if (!previous?.enabled || !current?.enabled) return null;
  if (
    current.state === 'complete' &&
    ((current.lastCompletedAt && current.lastCompletedAt !== previous.lastCompletedAt) ||
      (current.lastManualCompletedAt &&
        current.lastManualCompletedAt !== previous.lastManualCompletedAt))
  ) {
    return 'complete';
  }
  if (
    current.state === 'failed' &&
    (current.finishedAt ? current.finishedAt !== previous.finishedAt : isSyncInProgress(previous))
  ) {
    return 'failed';
  }
  return null;
}
