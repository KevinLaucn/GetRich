import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isSyncInProgress,
  lastSyncTimestamp,
  mailSyncFeedback,
  normalizeMailSyncStatus,
  syncCountLabel,
  syncFreshnessAdvanced,
  syncNotification,
  syncProgress,
  syncProgressLabel,
  syncLagSummary,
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
  assert.equal(syncProgressLabel(status('running')), '12 封邮件');
  assert.equal(syncProgressLabel(status('running', { totalCount: 11 })), '12 封邮件');
  assert.equal(syncProgressLabel(status('running', { totalCount: 20 })), '12 / 20 封邮件');
  assert.equal(
    syncProgressLabel(status('complete', { syncedCount: 0, totalCount: 0 })),
    '0 / 0 封邮件',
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
  assert.equal(mailSyncRequestNotice({ requested: true, state: 'idle' }), '已提交同步请求');
});

test('mail progress has a trustworthy denominator, follows the same job, and never calls admission completion', () => {
  const running = status('syncing', { totalCount: 20, lastSyncedAt: dates[0] });
  const progress = mailSyncFeedback(undefined, running);
  assert.equal(progress.event, 'syncRunning');
  assert.equal(progress.progress, 60);
  assert.equal(mailSyncFeedback(running, running), null);
  assert.equal(mailSyncFeedback(running, running, undefined, true).progress, 60);
  assert.equal(mailSyncFeedback(running, status('running', { totalCount: 10 })).progress, undefined);
  const idle = status('idle', { lastSyncedAt: dates[0] });
  assert.equal(mailSyncFeedback(idle, idle, { state: 'idle', requested: true }).tone, 'info');
  assert.equal(mailSyncFeedback(running, idle), 'dismiss');
  assert.equal(mailSyncFeedback(status('running', { lastSyncedAt: dates[1] }), idle), 'dismiss');
  assert.equal(mailSyncFeedback(running, status('idle', { lastSyncedAt: dates[1] })).event, 'syncCompleted');
  assert.equal(mailSyncFeedback(running, status('failed')).event, 'syncFailed');
  assert.equal(mailSyncFeedback(undefined, status('failed')), null);
  assert.equal(mailSyncFeedback(running, { enabled: false }), 'dismiss');
  assert.equal(mailSyncFeedback(undefined, status('rate_limited'), { state: 'rate_limited', requested: false }).tone, 'error');
  const retry = mailSyncFeedback(running, status('rate_limited', { error: 'provider_limit' }));
  assert.equal(retry.event, 'syncRunning');
  assert.match(retry.title, /等待重试/);
});

test('canonical archive revision is compared as an exact integer including microseconds and zero', () => {
  const old = status('idle', { dataRevision: '1798120000123456', lastSyncedAt: dates[0], processedHistoryId: '10' });
  assert.equal(old.dataRevision, '1798120000123456');
  assert.equal(syncFreshnessAdvanced(old, status('idle', { ...old, lastSyncedAt: dates[1], processedHistoryId: '11' })), false);
  assert.equal(syncFreshnessAdvanced(old, status('idle', { ...old, dataRevision: '1798120000123457' })), true);
  assert.equal(syncFreshnessAdvanced(old, status('idle', { ...old, dataRevision: '1798120000123455' })), false);
  assert.equal(syncFreshnessAdvanced(status('idle', { dataRevision: '0' }), status('idle', { dataRevision: '1' })), true);
  assert.equal(syncFreshnessAdvanced(status('idle', { dataRevision: '0' }), status('idle', { dataRevision: '0' })), false);
});

test('mailbox polling independently advances while a slow mailbox remains in-flight, and stops when hidden', async () => {
  const { createMailboxPoller } = await import('../../app/frontend/src/features/mail/mail-sync-poller.ts');
  const reads = [], timers = new Map();
  let visible = true, seq = 0, releaseSlow;
  const poller = createMailboxPoller({
    ids: ['slow','active','idle'],
    read: async (id) => {
      reads.push(id);
      if (id === 'slow') await new Promise(resolve => { releaseSlow = resolve; });
      return id === 'active' ? 4_000 : 30_000;
    },
    canPoll: () => visible,
    schedule: (fn, delay) => { timers.set(++seq, { fn, delay }); return seq; },
    cancel: (key) => timers.delete(key),
  });
  poller.resume();
  await Promise.resolve();
  assert.deepEqual(reads, ['slow','active','idle']);
  assert.deepEqual([...timers.values()].map(t => t.delay), [4_000, 30_000]);
  const fast = [...timers.entries()].find(([,t]) => t.delay === 4_000);
  timers.delete(fast[0]); fast[1].fn();
  await Promise.resolve();
  assert.deepEqual(reads, ['slow','active','idle','active'], 'slow request and active cadence do not trigger idle requests');
  visible = false; poller.resume();
  assert.equal(timers.size, 0);
  releaseSlow(); await Promise.resolve();
  await Promise.resolve();
  assert.equal(timers.size, 0, 'hidden completion does not schedule a poll');
  poller.dispose();
});

test('semantic commit refreshes exact visible thread after pending initial GET; no-op and unrelated bodies stay untouched', async () => {
  const { QueryClient, QueryObserver } = await import('@tanstack/react-query');
  const { refreshCommittedMailReader } = await import('../../app/frontend/src/features/mail/mail-committed-reader.ts');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const key = ['mail','box','thread','selected','pages','scope','revision','conversation'];
  const body = ['mail','box','thread','selected','body','scope','one','revision'];
  const other = ['mail','box','thread','different','pages','scope','revision','conversation'];
  let release, reads = 0, bodyReads = 0, otherReads = 0;
  const observer = new QueryObserver(client, { queryKey: key, queryFn: async () => {
    reads += 1;
    if (reads === 1) return new Promise(resolve => { release = resolve; });
    return 'committed';
  }});
  const bodyObserver = new QueryObserver(client, { queryKey: body, queryFn: async () => ++bodyReads });
  const otherObserver = new QueryObserver(client, { queryKey: other, queryFn: async () => ++otherReads });
  const unsubscribe = [observer.subscribe(()=>{}), bodyObserver.subscribe(()=>{}), otherObserver.subscribe(()=>{})];
  const old = status('idle', { dataRevision: '100' });
  const unchanged = status('idle', { dataRevision: '100', lastSyncedAt: dates[1] });
  if (syncFreshnessAdvanced(old, unchanged)) await refreshCommittedMailReader(client, key, () => true);
  assert.equal(reads, 1);
  const committed = status('idle', { dataRevision: '101' });
  assert.ok(syncFreshnessAdvanced(old, committed));
  const refresh = refreshCommittedMailReader(client, key, () => true);
  assert.equal(reads, 1, 'do not start a competing initial request');
  release('old');
  await refresh;
  assert.equal(client.getQueryData(key), 'committed');
  assert.equal(reads, 2);
  assert.equal(bodyReads, 1); assert.equal(otherReads, 1);
  await refreshCommittedMailReader(client, key, () => false);
  assert.equal(reads, 2, 'obsolete renderer may not refetch');
  for (const stop of unsubscribe) stop();
  client.clear();
});

test('due mailbox status micro-batches preserve independent outcomes and retirement', async () => {
  const { createMailSyncMicrobatch } = await import('../../app/frontend/src/features/mail/mail-sync-microbatch.ts');
  const seen = [];
  const batch = createMailSyncMicrobatch({
    delayMs: 1, limit: 2,
    read: async (ids) => {
      seen.push(ids);
      return new Map(ids.map(id => [id, id === 'disconnected' ?
        { status: 'rejected', reason: Error('not connected') } :
        { status: 'fulfilled', value: id }]));
    },
  });
  const scope = new AbortController();
  const retired = new AbortController();
  const jobs = [
    batch.read('a', scope.signal), batch.read('disconnected', scope.signal),
    batch.read('b', scope.signal), batch.read('b', scope.signal),
    batch.read('retired', retired.signal),
  ];
  retired.abort();
  const results = await Promise.allSettled(jobs);
  assert.deepEqual(seen, [['a','disconnected'],['b']]);
  assert.deepEqual(results.map(r=>r.status), ['fulfilled','rejected','fulfilled','fulfilled','rejected']);
  assert.equal(results[2].value,'b');
  assert.match(results[1].reason.message,/not connected/);
  batch.dispose();
  await assert.rejects(batch.read('a', scope.signal), /cancelled/);
});

test('late batch response cannot repopulate obsolete scope and pending read is cancelled', async () => {
  const { createMailSyncMicrobatch } = await import('../../app/frontend/src/features/mail/mail-sync-microbatch.ts');
  let release, activeSignal;
  const scope = new AbortController();
  const batch = createMailSyncMicrobatch({ delayMs: 0, read: (ids, signal) => {
    activeSignal = signal;
    return new Promise(resolve => { release = () => resolve(new Map(ids.map(id=>[id,{status:'fulfilled',value:'old'}]))); });
  }});
  const pending = batch.read('old-account',scope.signal);
  const result = assert.rejects(pending,/cancelled/);
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(activeSignal);
  batch.dispose();
  assert.equal(activeSignal.aborted,true);
  release();
  await result;
});

test('Gmail History cursor labels distinguish observed from processed', () => {
  assert.equal(syncLagSummary({ observedLatestHistoryId: '855106' }), 'Gmail 最新 855106');
  assert.equal(syncLagSummary({ observedLatestHistoryId: '855106', processedHistoryId: '855060' }), '待同步（Gmail 855106 / 本地 855060）');
  assert.equal(syncLagSummary({ observedLatestHistoryId: '855106', processedHistoryId: '855106' }), '已同步至 855106');
});

test('latest locally synchronized inbound receipt and successful check are independent, including paused sync', () => {
  const old = status('idle', { lastSyncedAt: dates[0], lastReceivedAt: dates[0], dataRevision: '100' });
  const checked = status('idle', { lastSyncedAt: dates[1], lastReceivedAt: dates[0], dataRevision: '100' });
  assert.equal(checked.lastReceivedAt, dates[0]);
  assert.equal(syncFreshnessAdvanced(old, checked), false);
  assert.equal(normalizeMailSyncStatus({ enabled: false, lastSyncedAt: dates[1], lastReceivedAt: dates[0] }).lastReceivedAt, dates[0]);
  assert.equal(status('idle', { lastReceivedAt: 'bad' }).lastReceivedAt, null);
});
