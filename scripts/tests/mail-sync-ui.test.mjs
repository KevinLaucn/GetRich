import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isSyncInProgress,
  lastSyncTimestamp,
  normalizeMailSyncStatus,
  syncCountLabel,
  syncNotification,
  syncProgress,
  syncProgressLabel,
} from '../../app/frontend/src/features/mail/mail-sync-status.ts';

const dates = ['2026-01-01T12:00:00Z', '2026-01-01T12:01:00Z'];
const status = (state, overrides) =>
  normalizeMailSyncStatus({ state, syncedCount: 12, ...overrides });

test('last sync time uses the latest successful completion, never a failed attempt', () => {
  assert.equal(lastSyncTimestamp(status('complete', { lastCompletedAt: dates[0], lastSyncedAt: dates[1] })), dates[1]);
  assert.equal(lastSyncTimestamp(status('complete', { lastCompletedAt: dates[0], lastManualCompletedAt: dates[1] })), dates[1]);
  assert.equal(lastSyncTimestamp(status('failed', { lastCompletedAt: dates[0], finishedAt: dates[1] })), dates[0]);
  assert.equal(lastSyncTimestamp(status('idle', { lastSyncedAt: 'invalid' })), null);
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
  assert.equal(syncProgressLabel(status('complete', { syncedCount: 0, totalCount: 0 })), '0 / 0 封');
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
