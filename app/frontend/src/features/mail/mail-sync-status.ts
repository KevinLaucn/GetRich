import type { NotificationInput } from '@/components/common/notifications';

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
  lastReceivedAt?: string | null;
  error?: string | null;
  processedHistoryId?: string | null;
  observedLatestHistoryId?: string | null;
  lastObservedAt?: string | null;
  unresolvedBadMessages?: number | null;
  dataRevision?: string | null;
}

export type NormalizedMailSyncStatus =
  | { enabled: false; lastSyncedAt?: string; lastReceivedAt?: string }
  | {
      enabled: true;
      state: MailSyncState;
      syncedCount: number | null;
      totalCount: number | null;
      finishedAt: string | null;
      lastCompletedAt: string | null;
      lastManualCompletedAt: string | null;
      lastSyncedAt: string | null;
      lastReceivedAt: string | null;
      error: string | null;
      processedHistoryId: string | null;
      observedLatestHistoryId: string | null;
      lastObservedAt: string | null;
      unresolvedBadMessages: number | null;
      dataRevision: string | null;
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
  repair_needed: 'retrying',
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
    const lastReceivedAt = timestamp(value.lastReceivedAt);
    return {
      enabled: false,
      ...(lastSyncedAt ? { lastSyncedAt } : {}),
      ...(lastReceivedAt ? { lastReceivedAt } : {}),
    };
  }
  if (!value) return null;
  const mappedState = value.state
    ? (Object.hasOwn(stateAliases, value.state) ? stateAliases[value.state] :
      (states.has(value.state) ? (value.state as MailSyncState) : null))
    : null;
  if (!mappedState) return null;
  return {
    enabled: true,
    state: mappedState,
    syncedCount: count(value.syncedCount),
    totalCount: count(value.totalCount),
    finishedAt: timestamp(value.finishedAt),
    lastCompletedAt: timestamp(value.lastCompletedAt),
    lastManualCompletedAt: timestamp(value.lastManualCompletedAt),
    lastSyncedAt: timestamp(value.lastSyncedAt),
    lastReceivedAt: timestamp(value.lastReceivedAt),
    error:
      typeof value.error === 'string' && Object.hasOwn(errorHints, value.error)
        ? value.error
        : null,
    processedHistoryId: historyIdText(value.processedHistoryId),
    observedLatestHistoryId: historyIdText(value.observedLatestHistoryId),
    lastObservedAt: timestamp(value.lastObservedAt),
    unresolvedBadMessages: count(value.unresolvedBadMessages),
    dataRevision: historyIdText(value.dataRevision) ?? timestamp(value.dataRevision),
  };
}

export function mailSyncStatusChanged(last: NormalizedMailSyncStatus | null, next: NormalizedMailSyncStatus): boolean {
  if (!last || last.enabled !== next.enabled) return true;
  if (!last.enabled || !next.enabled) return last.lastSyncedAt !== next.lastSyncedAt || last.lastReceivedAt !== next.lastReceivedAt;
  return (Object.keys(next) as Array<keyof typeof next>).some((key) => last[key] !== next[key]);
}

export function mailSyncRequestNotice(value: MailSyncStatusInput & { requested?: boolean | null }) {
  // The POST persists an intent and may return the previous idle snapshot.
  if (value.requested) return value.state === 'bootstrapping' || value.state === 'syncing'
    ? '已开始重新同步' : '已提交同步请求';
  if (value.state === 'rate_limited') return '邮箱服务暂时限流，请稍后重试。';
  if (['auth_blocked', 'revoked', 'reauth_required'].includes(value.state ?? '') || value.error === 'provider_auth')
    return '邮箱授权已失效，请重新授权。';
  if (value.state === 'syncing') return '同步正在进行中';
  if (value.enabled === false) return '自动同步已关闭。';
  return '尚未启动同步，请稍后重试。';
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
  if (current.dataRevision !== null) {
    const before = previous?.enabled ? previous.dataRevision : null;
    if (!before) return true;
    if (/^\d+$/.test(current.dataRevision)) {
      if (!/^\d+$/.test(before)) return true; // first canonical revision after updating
      return BigInt(current.dataRevision) > BigInt(before);
    }
    return !/^\d+$/.test(before) && Date.parse(current.dataRevision) > Date.parse(before);
  }
  if (current.processedHistoryId !== null) {
    const before = previous?.enabled ? previous : null;
    if (!before || before.processedHistoryId === null) return true;
    return BigInt(current.processedHistoryId) > BigInt(before.processedHistoryId) ||
      (current.unresolvedBadMessages !== null && before.unresolvedBadMessages !== null &&
       current.unresolvedBadMessages < before.unresolvedBadMessages) ||
      (current.lastCompletedAt !== null && current.lastCompletedAt !== before.lastCompletedAt);
  }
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
  if (totalCount == null || totalCount < syncedCount) return `${syncedCount.toLocaleString('zh-CN')} 封邮件`;
  return `${syncedCount.toLocaleString('zh-CN')} / ${totalCount.toLocaleString('zh-CN')} 封邮件`;
}

export function syncLagSummary(
  status: MailSyncStatusInput | NormalizedMailSyncStatus | null | undefined,
): string | null {
  if (!status || status.enabled === false) return null;
  const processed = historyIdText(status.processedHistoryId);
  const observed = historyIdText(status.observedLatestHistoryId);
  if (observed && processed) {
    return BigInt(observed) > BigInt(processed)
      ? `待同步（Gmail ${observed} / 本地 ${processed}）`
      : `已同步至 ${processed}`;
  }
  if (processed) return `本地已同步至 ${processed}`;
  if (observed) return `Gmail 最新 ${observed}`;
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

/** Only a job observed during this session may announce completion. A
 * changing Gmail denominator or a fresh idle snapshot alone is not proof. */
export function mailSyncFeedback(
  previous: NormalizedMailSyncStatus | undefined,
  current: NormalizedMailSyncStatus,
  request?: MailSyncStatusInput & { requested?: boolean | null },
  resumeProgress = false,
): NotificationInput | 'dismiss' | null {
  const running = previous?.enabled && isSyncInProgress(previous);
  if (request && !request.requested && (!current.enabled || current.state !== 'running')) {
    return { tone: 'error', event: 'syncFailed', title: mailSyncRequestNotice(request) };
  }
  if (!current.enabled) return running ? 'dismiss' : null;
  if (current.state === 'running' || (current.state === 'retrying' && running)) {
    if (!request && !resumeProgress && running && current.state === previous.state && current.syncedCount === previous.syncedCount &&
      current.totalCount === previous.totalCount && current.error === previous.error) return null;
    const progress = syncProgress(current);
    const label = syncProgressLabel(current);
    return {
      event: 'syncRunning', tone: 'progress',
      title: current.state === 'running' ? '正在同步邮件' : current.error === 'provider_limit' ? '同步限流，等待重试' : '等待同步重试',
      description: label ? `已同步 ${label}` : undefined,
      progress: progress ? Math.floor(progress.value * 100 / progress.max) : undefined,
    };
  }
  if (request) return { tone: 'info', title: mailSyncRequestNotice(request) };
  const terminal = syncNotification(previous, current);
  if (terminal === 'failed' || (running && current.state === 'failed')) {
    return { tone: 'error', event: 'syncFailed', title: '邮件同步失败', description: syncFailureHint(current) };
  }
  if (!running) return null;
  const advanced = current.lastSyncedAt &&
    (!previous.lastSyncedAt || Date.parse(current.lastSyncedAt) > Date.parse(previous.lastSyncedAt));
  if (terminal === 'complete' || (current.state === 'idle' && advanced)) {
    return { tone: 'success', event: 'syncCompleted', title: '邮件同步完成', description: syncCountLabel(current) };
  }
  return 'dismiss';
}
