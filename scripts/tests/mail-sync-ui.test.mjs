import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isSyncInProgress,
  lastSyncTimestamp,
  normalizeMailSyncStatus,
  syncCountLabel,
  syncFreshnessAdvanced,
  syncNotification,
  syncProgress,
  syncProgressLabel,
} from '../../app/frontend/src/features/mail/mail-sync-status.ts';

const dates = ['2026-01-01T12:00:00Z', '2026-01-01T12:01:00Z'];
const status = (state, overrides) =>
  normalizeMailSyncStatus({ state, syncedCount: 12, ...overrides });

test('last sync time only uses the authoritative success marker, not scan or repair progress', () => {
  assert.equal(
    lastSyncTimestamp(status('complete', { lastCompletedAt: dates[0], lastSyncedAt: dates[1] })),
    dates[1],
  );
  assert.equal(
    lastSyncTimestamp(status('retrying', { lastSyncedAt: dates[0], lastCompletedAt: dates[1] })),
    dates[0],
  );
  assert.equal(lastSyncTimestamp(status('retrying', { lastCompletedAt: dates[1] })), null);
  assert.equal(lastSyncTimestamp(status('idle', { lastSyncedAt: 'invalid' })), null);
});

test('desktop refresh follows a forward successful marker, not scan progress or regression', () => {
  const previous = status('complete', { lastSyncedAt: dates[0] });
  assert.equal(
    syncFreshnessAdvanced(null, status('retrying', { lastCompletedAt: dates[1] })),
    false,
  );
  assert.equal(
    syncFreshnessAdvanced(
      previous,
      status('retrying', { lastSyncedAt: dates[0], lastCompletedAt: dates[1] }),
    ),
    false,
  );
  const updated = status('complete', { lastSyncedAt: dates[1] });
  assert.equal(syncFreshnessAdvanced(previous, updated), true);
  assert.equal(syncFreshnessAdvanced(updated, previous), false);
  assert.equal(syncFreshnessAdvanced(previous, status('complete')), false);
});

test('mail sync uses only known comparable counts for determinate progress', () => {
  assert.equal(isSyncInProgress(status('running')), true);
  assert.equal(isSyncInProgress(status('retrying')), true);
  assert.equal(syncCountLabel(status('running')), '已同步 12 封邮件');
  assert.equal(syncProgress(status('running')), null);
  assert.equal(syncProgress(status('running', { totalCount: 11 })), null);
  assert.equal(syncProgressLabel(status('running')), '已同步 12 封邮件');
  assert.equal(syncProgressLabel(status('running', { totalCount: 11 })), '已同步 12 封邮件');
  assert.equal(syncProgressLabel(status('running', { totalCount: 20 })), '12 / 20 封');
  assert.equal(
    syncProgressLabel(status('complete', { syncedCount: 0, totalCount: 0 })),
    '0 / 0 封',
  );
  assert.deepEqual(syncProgress(status('running', { totalCount: 20 })), { value: 12, max: 20 });
  assert.equal(syncProgress(status('running', { syncedCount: -1, totalCount: 20 })), null);
  assert.deepEqual(normalizeMailSyncStatus({ state: 'idle', enabled: false }), { enabled: false });
  assert.equal(normalizeMailSyncStatus({ state: 'future' }), null);
});

test('mail sync toasts report new terminal results but not initial loads or repeat polls', () => {
  const running = status('running');
  const complete = status('complete', { lastCompletedAt: dates[0], finishedAt: dates[0] });
  const failed = status('failed', { lastCompletedAt: dates[0], finishedAt: dates[1] });
  assert.equal(syncNotification(null, complete), null);
  assert.equal(syncNotification(null, failed), null);
  assert.equal(syncNotification(running, complete), 'complete');
  assert.equal(syncNotification(complete, complete), null);
  assert.equal(syncNotification(complete, failed), 'failed');
  assert.equal(syncNotification(failed, failed), null);
  assert.equal(syncNotification(status('retrying', { finishedAt: dates[1] }), failed), null);
  assert.equal(syncNotification(failed, status('retrying')), null);
  assert.equal(syncNotification(status('running', { lastCompletedAt: dates[0] }), complete), null);
  const manual = status('complete', { lastCompletedAt: dates[0], lastManualCompletedAt: dates[1] });
  assert.equal(syncNotification(complete, manual), 'complete');
  assert.equal(syncNotification(manual, manual), null);
  assert.equal(syncNotification(null, manual), null);
});

test('Gmail history-only status changes render and no-op successful checks avoid desktop reads', async () => {
  const { mailSyncStatusChanged, mailSyncRequestNotice } = await import('../../app/frontend/src/features/mail/mail-sync-status.ts');
  const old = status('idle', {
    processedHistoryId: '9007199254740993', observedLatestHistoryId: '9007199254740993',
    unresolvedBadMessages: 0, lastSyncedAt: dates[0],
  });
  const lag = status('idle', { ...old, observedLatestHistoryId: '9007199254740994', lastObservedAt: dates[1] });
  assert.equal(mailSyncStatusChanged(old, lag), true);
  assert.equal(syncFreshnessAdvanced(old, lag), false);
  assert.equal(syncFreshnessAdvanced(old, status('idle', { ...old, lastSyncedAt: dates[1] })), false);
  const processed = status('idle', { ...lag, processedHistoryId: '9007199254740994' });
  assert.ok(syncFreshnessAdvanced(old, processed));
  const bad = status('repair_needed', { ...processed, state: 'repair_needed', unresolvedBadMessages: 2 });
  const repaired = status('idle', { ...processed, unresolvedBadMessages: 1 });
  assert.equal(mailSyncStatusChanged(bad, repaired), true);
  assert.equal(syncFreshnessAdvanced(bad, repaired), true);
  assert.equal(syncFreshnessAdvanced(
    status('idle', { ...old, dataRevision: dates[0] }),
    status('idle', { ...old, dataRevision: dates[1] }),
  ), true);
  assert.match(mailSyncRequestNotice({ requested: false, state: 'reauth_required' }), /授权/);
  assert.match(mailSyncRequestNotice({ requested: false, state: 'rate_limited' }), /限流/);
  assert.match(mailSyncRequestNotice({ requested: false, state: 'syncing' }), /进行中/);
  assert.match(mailSyncRequestNotice({ requested: true, state: 'idle' }), /已完成/);
});
