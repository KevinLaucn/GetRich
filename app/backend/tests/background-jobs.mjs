import assert from 'node:assert/strict';
import pg from 'pg';
import { createBackgroundJobQueue, createBackgroundJobRunner } from '../legacy-node/src/core/background-jobs.mjs';

const [port, password] = [process.env.GETRICH_JOB_FIXTURE_PORT, process.env.GETRICH_JOB_FIXTURE_PASSWORD];
assert.match(port ?? '', /^\d+$/);
assert.match(password ?? '', /^[a-f\d]{64}$/);
const db = new pg.Pool({ host: '127.0.0.1', port: Number(port), user: 'facai_owner', database: 'facai',
  password, max: 6, connectionTimeoutMillis: 4000, statement_timeout: 4000 });
try {
  const { rows: [workspace] } = await db.query("SELECT id FROM facai.workspaces WHERE slug = 'studio'");
  const { rows: [other] } = await db.query("INSERT INTO facai.workspaces (slug, name) VALUES ('jobs-fixture','Jobs fixture') RETURNING id");
  const queue = createBackgroundJobQueue(db, { workspaceId: workspace.id, queue: 'reminders' });
  const otherQueue = createBackgroundJobQueue(db, { workspaceId: other.id, queue: 'reminders' });
  const params = { kind: 'crm.followup', subjectRef: 'customer-1', dedupeKey: 'followup-1', maxAttempts: 2 };
  const [left, right] = await Promise.all([queue.enqueue(params), queue.enqueue(params)]);
  assert.notEqual(left.created, right.created);
  assert.equal(left.job.id, right.job.id);
  await assert.rejects(queue.enqueue({ ...params, subjectRef: 'customer-2' }), /dedupe conflict/);
  assert.equal(await otherQueue.get(left.job.id), null);
  assert.equal(await otherQueue.claim([params.kind]), null);
  assert.equal(await queue.claim(['unregistered']), null);

  const [first, empty] = (await Promise.all([queue.claim([params.kind]), queue.claim([params.kind])]))
    .sort((a, b) => Number(Boolean(b)) - Number(Boolean(a)));
  assert.equal(first.attempts, 1);
  assert.equal(empty, null);
  assert.equal(await queue.cancel(first.id), null);
  const retry = await queue.finish(first, { status: 'failed', errorCode: 'test_retry', retryAt: new Date(0) });
  assert.equal(retry.status, 'pending');
  const second = await queue.claim([params.kind]);
  assert.equal(second.attempts, 2);
  assert.equal(await queue.finish(first, { status: 'succeeded' }), null);
  assert.equal(await queue.renew(first), false);
  assert.equal(await queue.renew(second), true);
  assert.equal((await queue.finish(second, { status: 'failed', retryAt: new Date(0) })).status, 'failed');

  const future = await queue.enqueue({ ...params, dedupeKey: 'future', runAt: new Date(Date.now() + 3600_000) });
  assert.equal(await queue.claim([params.kind]), null);
  assert.equal((await queue.cancel(future.job.id)).status, 'cancelled');

  const orphan = await queue.enqueue({ ...params, dedupeKey: 'orphan' });
  const lost = await queue.claim([params.kind]);
  await db.query("UPDATE facai.background_jobs SET lease_until = now() - interval '1 second' WHERE workspace_id=$1 AND id=$2", [workspace.id, lost.id]);
  const recovered = await queue.claim([params.kind]);
  assert.equal(recovered.id, orphan.job.id);
  assert.notEqual(recovered.leaseToken, lost.leaseToken);
  assert.equal(await queue.finish(lost, { status: 'succeeded' }), null);
  await db.query("UPDATE facai.background_jobs SET lease_until = now() - interval '1 second' WHERE workspace_id=$1 AND id=$2", [workspace.id, recovered.id]);
  assert.equal(await queue.claim([params.kind]), null);
  assert.equal((await queue.get(orphan.job.id)).status, 'failed');
  const expired = await db.query('SELECT status, error_code FROM facai.background_job_runs WHERE workspace_id=$1 AND job_id=$2 ORDER BY attempt', [workspace.id, orphan.job.id]);
  assert.deepEqual(expired.rows, Array.from({ length: 2 }, () => ({ status: 'failed', error_code: 'lease_expired' })));

  let ran = 0;
  const runNext = createBackgroundJobRunner(queue, {
    'crm.followup': ({ subjectRef, signal }) => {
      assert.equal(subjectRef, 'customer-1');
      assert.equal(signal.aborted, false);
      ran += 1;
      if (ran === 2) return { status: 'blocked', errorCode: 'needs_auth' };
      if (ran === 3) throw new Error('fixture secret not persisted');
    },
  });
  for (const [sequence, status] of ['succeeded', 'blocked', 'pending'].entries()) {
    const { job } = await queue.enqueue({ ...params, dedupeKey: 'worker-' + sequence });
    assert.equal(await runNext(), true);
    assert.equal((await queue.get(job.id)).status, status);
  }
  assert.equal(await runNext(), false);
  assert.equal(ran, 3);
  console.log('Passed: background jobs (dedupe, workspace scope, concurrent claim, cancellation, retry, lease recovery, handler results).');
} finally {
  await db.end();
}
