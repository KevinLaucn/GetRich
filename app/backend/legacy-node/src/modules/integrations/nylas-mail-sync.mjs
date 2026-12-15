import { randomUUID } from 'node:crypto';
import { NylasError } from '../../integrations/nylas/client.mjs';

// Serialize account pages per process. PostgreSQL leases cover restarts and other processes.
const minute = 60_000;
const day = 24 * 60 * minute;
const fullInterval = day;
const repairInterval = 60 * minute;
const webhookIncrementalInterval = 5 * minute;
const pollingIncrementalInterval = 30_000;
const webhookStatusTtl = 30_000;
const requiredWebhookEvents = ['message.created', 'message.updated', 'message.deleted'];
const pageDelay = 1200;
const maxAttempts = 8;
const permanentErrors = new Set(['provider_auth']);
const imapProviders = new Set(['imap', 'yahoo', 'icloud']);
export const usesFolderArchiveEnumeration = (provider) =>
  imapProviders.has(provider?.toLowerCase());

function rows(page) {
  if (!Array.isArray(page?.data)) throw new NylasError('invalid_response');
  return page.data;
}
function pageCursor(page, current) {
  const next = page?.next_cursor;
  if (next == null || next === '') return null;
  if (typeof next !== 'string' || next.length > 8192 || next === current)
    throw new NylasError('invalid_response');
  return next;
}
function validRef(value) {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0')
  );
}
function ensureMessage(data, ref) {
  if (data?.id !== ref || !validRef(data.thread_id) || typeof data.body !== 'string')
    throw new NylasError('invalid_response');
  return data;
}

export function projectArchiveSyncStatus(cp) {
  return {
    enabled: true,
    state: cp.state ?? 'idle',
    syncedCount: cp.syncedCount ?? 0,
    totalCount: null,
    lastCompletedAt: cp.lastCompletedAt ?? null,
    lastManualCompletedAt: cp.lastManualCompletedAt ?? null,
    lastSyncedAt: [cp.lastSyncedAt, cp.lastManualCompletedAt, cp.lastRepairAt, cp.lastFullAt, cp.lastCompletedAt]
      .filter((value) => typeof value === 'string' && Number.isFinite(Date.parse(value)))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null,
    error: cp.error,
    finishedAt: cp.finishedAt,
  };
}

export function createNylasMailSync({
  archive,
  store,
  client,
  webhookDestinationId = '',
  now = Date.now,
  delay = pageDelay,
  log = console.error,
}) {
  let timer,
    busy = false,
    stopped = false;
  const iso = () => new Date(now()).toISOString();
  let webhookStatus;

  async function incrementalInterval(settings) {
    if (!webhookDestinationId) return pollingIncrementalInterval;
    const scope = JSON.stringify([settings.applicationId, settings.region, webhookDestinationId]);
    if (!webhookStatus || webhookStatus.scope !== scope || now() >= webhookStatus.expiresAt) {
      let active = false;
      try {
        const status = await client.webhookDestinationStatus(settings, webhookDestinationId);
        active = status.state === 'active' &&
          requiredWebhookEvents.every((event) => status.messageEvents?.includes(event));
      } catch {
        // An unreadable or failing destination cannot justify slower polling.
      }
      webhookStatus = { scope, active, expiresAt: now() + webhookStatusTtl };
    }
    return webhookStatus.active ? webhookIncrementalInterval : pollingIncrementalInterval;
  }

  async function folders(settings, account) {
    let next = null;
    const found = new Set();
    for (let n = 0; n < 250; n++) {
      const page = await client.folders(settings, account.id, next);
      const pageRows = rows(page);
      await archive.saveFolderRoles?.(settings, account, pageRows).catch(() => {});
      for (const folder of pageRows) if (validRef(folder?.id)) found.add(folder.id);
      next = pageCursor(page, next);
      if (!next) return [...found];
    }
    throw new NylasError('invalid_response');
  }

  async function runPage(settings, account) {
    const lease = randomUUID();
    const claimed = await archive.claim(settings, account, lease);
    if (!claimed) return;
    const cp = { ...claimed };
    delete cp.lease;
    delete cp.leaseUntil;
    delete cp.nextAt;
    const at = iso();
    async function endRun() {
      cp.lastSyncedAt = at;
      const complete = cp.mode === 'full';
      const repair = cp.mode === 'repair';
      if (complete) {
        cp.lastCompletedAt ??= at;
        cp.lastFullAt = at;
      }
      if (complete || repair) cp.lastRepairAt = at;
      if (cp.manualRequestedAt) cp.lastManualCompletedAt = at;
      // Start boundary (not completion time) avoids missing arrivals in long runs.
      if (!repair) cp.lastRunAt = cp.runStartedAt;
      cp.state = 'complete';
      cp.nextAt = new Date(now() + await incrementalInterval(settings)).toISOString();
      for (const k of [
        'mode',
        'folders',
        'folderIndex',
        'cursor',
        'runStartedAt',
        'receivedAfter',
        'phase',
        'repairRefs',
        'repairNextCursor',
        'manualRequestedAt',
      ])
        delete cp[k];
    }
    try {
      if (!cp.mode) {
        cp.mode =
          !cp.lastFullAt || now() - Date.parse(cp.lastFullAt) >= fullInterval
            ? 'full'
            : now() - Date.parse(cp.lastRepairAt ?? cp.lastFullAt) >= repairInterval
              ? 'repair'
              : 'incremental';
        cp.runStartedAt = at;
        if (cp.mode === 'incremental')
          cp.receivedAfter = Math.max(1, Math.floor((Date.parse(cp.lastRunAt) - day) / 1000));
        cp.folderIndex = 0;
        cp.phase = 'listing';
      }
      if (!cp.folders) {
        if (usesFolderArchiveEnumeration(account.provider)) cp.folders = await folders(settings, account);
        else {
          // Background inventory fills special-folder roles without blocking a local read.
          if (archive.saveFolderRoles && cp.mode === 'full') await folders(settings, account).catch(() => {});
          cp.folders = [null];
        }
      }
      if (cp.phase === 'listing' && cp.folderIndex >= cp.folders.length) {
        if (cp.mode === 'full') cp.phase = 'reconciling';
        else await endRun();
      } else if (cp.phase === 'listing') {
        const repair = cp.mode === 'repair';
        const page = await (repair ? client.archiveMessageIds : client.archiveMessages)(
          settings,
          account.id,
          {
            cursor: cp.cursor,
            folder: cp.folders[cp.folderIndex],
            receivedAfter: cp.receivedAfter,
          },
        );
        const messages = rows(page);
        if (
          messages.length > (repair ? 200 : 10) ||
          messages.some((row) => !validRef(row?.id) || (!repair && !validRef(row.thread_id)))
        )
          throw new NylasError('invalid_response');
        const existing = await archive.existing(
          settings,
          account,
          messages.map((row) => row.id),
        );
        const sweep = cp.mode === 'full' ? cp.runStartedAt : null;
        if (repair) {
          cp.repairRefs = [
            ...new Set(messages.map((row) => row.id).filter((id) => !existing.has(id))),
          ];
          cp.repairNextCursor = pageCursor(page, cp.cursor);
          cp.phase = 'repairing';
        } else {
          for (const row of messages) {
            // Single-message responses are the documented full-body source.
            if (existing.has(row.id)) {
              await archive.write(settings, account, row, at, sweep);
            } else {
              const observed = iso();
              let full;
              try {
                full = ensureMessage(
                  (await client.message(settings, account.id, row.id)).data,
                  row.id,
                );
              } catch (error) {
                // Deletion/move can race a list page; a later sweep will recheck it.
                if (error?.code === 'provider_not_found') continue;
                throw error;
              }
              await archive.write(settings, account, { ...row, ...full }, observed, sweep);
              // Pages and IMAP folders can repeat an ID. A successful write is complete
              // for this mailbox immediately, even within the current page.
              existing.add(row.id);
            }
          }
        }
        if (!repair) {
          cp.cursor = pageCursor(page, cp.cursor);
          if (!cp.cursor) cp.folderIndex += 1;
        }
        cp.cursorResets = 0;
      } else if (cp.phase === 'repairing') {
        // ID-only pages can be large; detail work stays bounded by the existing page lease.
        const refs = cp.repairRefs.slice(0, 10);
        const existing = await archive.existing(settings, account, refs);
        for (const ref of refs) {
          if (existing.has(ref)) continue;
          const observed = iso();
          try {
            const full = ensureMessage((await client.message(settings, account.id, ref)).data, ref);
            await archive.write(settings, account, full, observed);
          } catch (error) {
            if (error?.code !== 'provider_not_found') throw error;
          }
        }
        cp.repairRefs = cp.repairRefs.slice(refs.length);
        if (!cp.repairRefs.length) {
          cp.cursor = cp.repairNextCursor;
          if (!cp.cursor) cp.folderIndex += 1;
          delete cp.repairRefs;
          delete cp.repairNextCursor;
          cp.phase = 'listing';
        }
      } else if (cp.phase === 'reconciling') {
        const refs = await archive.missing(settings, account, cp.runStartedAt);
        if (!refs.length) await endRun();
        for (const ref of refs) {
          const observed = iso();
          try {
            const full = ensureMessage((await client.message(settings, account.id, ref)).data, ref);
            await archive.write(settings, account, full, observed, cp.runStartedAt);
          } catch (error) {
            if (error?.code !== 'provider_not_found') throw error;
            // Never evict from an incomplete cursor or from provider pagination alone.
            await archive.markMissing(settings, account, ref, cp.runStartedAt);
          }
        }
      }
      cp.attempts = 0;
      delete cp.error;
    } catch (error) {
      if (error?.code === 'mail_cursor_expired' && cp.cursor && (cp.cursorResets ?? 0) < 2) {
        cp.cursor = null;
        cp.cursorResets = (cp.cursorResets ?? 0) + 1;
      }
      cp.attempts = (cp.attempts ?? 0) + 1;
      const known = [
        'provider_auth',
        'provider_limit',
        'provider_rejected',
        'provider_unavailable',
        'invalid_response',
        'mail_cursor_expired',
      ];
      cp.error = known.includes(error?.code) ? error.code : 'storage_error';
      cp.state =
        permanentErrors.has(cp.error) || cp.attempts >= maxAttempts ? 'failed' : 'retrying';
      const serverWait = /^\d{1,6}$/.test(error?.retryAfter ?? '')
        ? Number(error.retryAfter) * 1000
        : 0;
      const backoff = Math.max(serverWait, Math.min(30 * minute, 15_000 * 2 ** (cp.attempts - 1)));
      cp.nextAt = new Date(now() + backoff).toISOString();
      if (cp.state === 'failed') cp.finishedAt = iso();
    }
    await archive.commit(settings, account, lease, cp);
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      const settings = await store.read();
      for (const account of settings?.accounts ?? []) {
        if (stopped) break;
        await runPage(settings, account).catch(() =>
          log('Mail archive database operation failed.'),
        );
      }
    } catch {
      log('Could not read mail archive accounts.');
    } finally {
      busy = false;
    }
  }

  return {
    archive,
    runPage,
    start() {
      if (!timer) {
        stopped = false;
        timer = setInterval(() => void tick(), delay);
        timer.unref();
      }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
    },
    async status(settings, account) {
      const cp = await archive.status(settings, account);
      return projectArchiveSyncStatus(cp);
    },
    async retry(settings, account) {
      await archive.retry(settings, account);
      return this.status(settings, account);
    },
    async resync(settings, account) {
      const requested = await archive.requestRepair(settings, account);
      return { ...await this.status(settings, account), requested };
    },
  };
}
