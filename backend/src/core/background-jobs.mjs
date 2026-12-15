// Internal entry point only. Callers supply an authorized workspace and a dedicated DB connection.
// Jobs carry references, not messages, customer records, tokens or arbitrary executable payloads.
import { randomUUID } from 'node:crypto';

const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const namePattern = /^[a-z][a-z0-9_.-]{0,63}$/;
const refPattern = /^[a-z\d_:.\/-]{1,180}$/i;
function assertValue(condition, field) {
  if (!condition) throw new TypeError('Invalid background job ' + field);
}
const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
const validDate = (value) => value instanceof Date && Number.isFinite(value.getTime());
const shared = 'id, workspace_id AS "workspaceId", queue, job_type AS "kind", subject_ref AS "subjectRef", status, attempts, max_attempts AS "maxAttempts", next_run_at AS "runAt"';
const internal = shared + ', lease_token AS "leaseToken", lease_until AS "leaseUntil"';
const ready = `(status = 'pending' AND next_run_at <= statement_timestamp()) OR
  (status = 'running' AND (lease_until IS NULL OR lease_until <= statement_timestamp()))`;

export function createBackgroundJobQueue(db, { workspaceId, queue }) {
  assertValue(valid(workspaceId, idPattern), 'workspace');
  assertValue(valid(queue, namePattern), 'queue name');
  const one = async (sql, values) => (await db.query(sql, [workspaceId, queue, ...values])).rows[0] ?? null;
  function leaseValues(lease) {
    assertValue(valid(lease?.id, idPattern) && valid(lease?.leaseToken, idPattern), 'lease');
    return [lease.id, lease.leaseToken];
  }
  const owned = "workspace_id = $1 AND queue = $2 AND id = $3 AND lease_token = $4 AND status = 'running' AND lease_until > clock_timestamp()";

  return Object.freeze({
    async enqueue({ kind, subjectRef, dedupeKey, runAt = new Date(), maxAttempts = 5 }) {
      assertValue(valid(kind, namePattern), 'kind');
      assertValue(valid(subjectRef, refPattern) && valid(dedupeKey, refPattern), 'reference');
      assertValue(validDate(runAt), 'run time');
      assertValue(Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 20, 'max attempts');
      const created = await one(`
        INSERT INTO facai.background_jobs (workspace_id, queue, job_type, subject_ref, dedupe_key, next_run_at, max_attempts)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, queue, job_type, dedupe_key) DO NOTHING
        RETURNING ${shared}
      `, [kind, subjectRef, dedupeKey, runAt, maxAttempts]);
      if (created) return { created: true, job: created };
      // Separate statement obtains a fresh snapshot, including a competing committed insert.
      const existing = await one(`
        SELECT ${shared} FROM facai.background_jobs
        WHERE workspace_id = $1 AND queue = $2 AND job_type = $3 AND dedupe_key = $4
      `, [kind, dedupeKey]);
      if (!existing || existing.subjectRef !== subjectRef) throw new Error('Background job dedupe conflict.');
      return { created: false, job: existing };
    },

    async claim(kinds, leaseMs = 60_000) {
      assertValue(Array.isArray(kinds) && kinds.length > 0 && kinds.every((kind) => valid(kind, namePattern)), 'registered kinds');
      assertValue(Number.isInteger(leaseMs) && leaseMs >= 1000 && leaseMs <= 3_600_000, 'lease duration');
      const job = await one(`
        WITH next AS (
          SELECT id, status, attempts, max_attempts FROM facai.background_jobs
          WHERE workspace_id = $1 AND queue = $2 AND job_type = ANY($3::text[]) AND (${ready})
          ORDER BY CASE WHEN status = 'running' THEN lease_until ELSE next_run_at END NULLS FIRST, id
          LIMIT 1 FOR UPDATE SKIP LOCKED
        ), expired AS (
          UPDATE facai.background_job_runs r SET status = 'failed', finished_at = clock_timestamp(), error_code = 'lease_expired'
          FROM next WHERE next.status = 'running' AND r.workspace_id = $1 AND r.job_id = next.id
            AND r.attempt = next.attempts AND r.status = 'running'
        ), changed AS (
          UPDATE facai.background_jobs j SET
            status = CASE WHEN next.attempts < next.max_attempts THEN 'running' ELSE 'failed' END,
            attempts = CASE WHEN next.attempts < next.max_attempts THEN next.attempts + 1 ELSE next.attempts END,
            lease_token = CASE WHEN next.attempts < next.max_attempts THEN $4::uuid END,
            lease_until = CASE WHEN next.attempts < next.max_attempts THEN clock_timestamp() + $5 * interval '1 millisecond' END,
            updated_at = clock_timestamp()
          FROM next WHERE j.workspace_id = $1 AND j.queue = $2 AND j.id = next.id
          RETURNING j.*
        ), started AS (
          INSERT INTO facai.background_job_runs (workspace_id, job_id, attempt, status)
          SELECT workspace_id, id, attempts, 'running' FROM changed WHERE status = 'running'
        )
        SELECT ${internal} FROM changed WHERE status = 'running'
      `, [kinds, randomUUID(), leaseMs]);
      return job;
    },

    async renew(lease, leaseMs = 60_000) {
      assertValue(Number.isInteger(leaseMs) && leaseMs >= 1000 && leaseMs <= 3_600_000, 'lease duration');
      return Boolean(await one(`
        UPDATE facai.background_jobs SET lease_until = clock_timestamp() + $5 * interval '1 millisecond'
        WHERE ${owned} RETURNING id
      `, [...leaseValues(lease), leaseMs]));
    },

    async finish(lease, { status, errorCode = null, retryAt = null }) {
      assertValue(['succeeded', 'failed', 'blocked'].includes(status), 'result');
      assertValue(errorCode === null || valid(errorCode, namePattern), 'error code');
      assertValue(retryAt === null || (status === 'failed' && validDate(retryAt)), 'retry time');
      return one(`
        WITH changed AS (
          UPDATE facai.background_jobs SET
            status = CASE WHEN $5 = 'failed' AND $7::timestamptz IS NOT NULL AND attempts < max_attempts
              THEN 'pending' ELSE $5 END,
            next_run_at = COALESCE($7::timestamptz, next_run_at),
            lease_token = NULL, lease_until = NULL, updated_at = clock_timestamp()
          WHERE ${owned} RETURNING *
        ), finished AS (
          UPDATE facai.background_job_runs r SET status = $5, finished_at = clock_timestamp(), error_code = $6
          FROM changed WHERE r.workspace_id = changed.workspace_id AND r.job_id = changed.id
            AND r.attempt = changed.attempts AND r.status = 'running'
        )
        SELECT ${shared} FROM changed
      `, [...leaseValues(lease), status, errorCode, retryAt]);
    },

    async cancel(id) {
      assertValue(valid(id, idPattern), 'id');
      // Never claim an already-running side effect was cancelled.
      return one(`
        UPDATE facai.background_jobs SET status = 'cancelled', updated_at = clock_timestamp()
        WHERE workspace_id = $1 AND queue = $2 AND id = $3 AND status = 'pending'
        RETURNING ${shared}
      `, [id]);
    },

    async get(id) {
      assertValue(valid(id, idPattern), 'id');
      return one(`SELECT ${shared} FROM facai.background_jobs WHERE workspace_id = $1 AND queue = $2 AND id = $3`, [id]);
    },
  });
}

export function createBackgroundJobRunner(queue, handlers, { leaseMs = 60_000 } = {}) {
  const registry = new Map(Object.entries(handlers));
  assertValue(registry.size > 0 && [...registry].every(([kind, fn]) => valid(kind, namePattern) && typeof fn === 'function'), 'handler registry');
  return async function runNext() {
    const job = await queue.claim([...registry.keys()], leaseMs);
    if (!job) return false;
    const abort = new AbortController();
    let heartbeat;
    const interval = setInterval(() => {
      if (heartbeat || abort.signal.aborted) return;
      heartbeat = queue.renew(job, leaseMs)
        .then((renewed) => { if (!renewed) abort.abort(); })
        .catch(() => abort.abort())
        .finally(() => { heartbeat = null; });
    }, Math.floor(leaseMs / 3));
    let result;
    try {
      const outcome = await registry.get(job.kind)({
        id: job.id, workspaceId: job.workspaceId, subjectRef: job.subjectRef,
        attempt: job.attempts, signal: abort.signal,
      });
      result = outcome?.status === 'blocked'
        ? { status: 'blocked', errorCode: valid(outcome.errorCode, namePattern) ? outcome.errorCode : 'blocked' }
        : { status: 'succeeded' };
    } catch {
      const delay = Math.min(3_600_000, 30_000 * 2 ** (job.attempts - 1));
      result = { status: 'failed', errorCode: 'handler_failed', retryAt: new Date(Date.now() + delay) };
    } finally {
      clearInterval(interval);
      await heartbeat;
    }
    if (!abort.signal.aborted) await queue.finish(job, result);
    return true;
  };
}
