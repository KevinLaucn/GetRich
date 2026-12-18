import { usesLocalAccountApi } from '@/services/auth/account-session';
import { isDesktopRuntime } from '@/lib/platform';
import { requestAccountOperation, type ApiContractError } from '@/services/http-client';
import {
  appQueryClient,
  getActiveCacheScopeKey,
  queryKeys,
} from '@/lib/query-client';
import {
  crmStorageKey,
  readCRM,
  saveCRM,
  type CrmChannelIdentity,
  type CrmClassificationItem,
  type CrmDataSnapshot,
  type CrmRecord,
} from './crm-browser-store';
export type CrmDataProfile = { dataSource?: string; fullName?: string; [key: string]: unknown };
import { usesEmptyData, usesExampleData } from '@/config/data-source';
import type {
  CrmBulkPatchRequest,
  CrmClassificationCreateRequest,
  CrmClassificationUpdateRequest,
  CrmContactDetailResponse,
  CrmFileDto,
  CrmFileListResponse,
  CrmFileUploadRequest,
  CrmIdentityAddResponse,
  CrmIdentityInput,
  CrmIdentityLookupResponse,
  CrmMailListResponse,
  CrmRecordCreateRequest,
  CrmRecordDto,
  CrmRecordPatchRequest,
  CrmSnapshotResponse,
  CrmTaskCreateRequest,
  CrmTaskDto,
  CrmTaskListResponse,
  CrmTaskPatchRequest,
} from '@/generated/api/types.gen';

export type { CrmRecord, CrmDataSnapshot, CrmChannelIdentity } from './crm-browser-store';
export type CrmBackendMode = 'example' | 'empty' | 'live' | 'browser';

const MIGRATION_FLAG_PREFIX = 'fcj-crm-migrated-v1:';
const EXAMPLE_TASKS_KEY = 'fcj-crm-example-tasks-v1';

function isFallbackError(error: unknown): boolean {
  const status = (error as Partial<ApiContractError> | null)?.status;
  return status === 404 || status === 503;
}

export function resolveCrmMode(profile: CrmDataProfile | null | undefined): CrmBackendMode {
  if (usesEmptyData(profile)) return 'empty';
  if (usesExampleData(profile)) return 'example';
  if (usesLocalAccountApi || isDesktopRuntime()) return 'live';
  return 'browser';
}

export function toCrmRecord(dto: CrmRecordDto): CrmRecord {
  const salesNumber = dto.salesAmount != null ? Number(dto.salesAmount) : undefined;
  return {
    id: dto.id,
    externalRef: dto.externalRef ?? undefined,
    type: dto.type === 'company' ? 'company' : 'contact',
    name: dto.name,
    status: dto.status,
    contact: dto.contact ?? undefined,
    companyId: dto.companyId ?? null,
    company: dto.company ?? undefined,
    sourceId: dto.sourceId ?? '',
    channel: dto.sourceName ?? undefined,
    levelId: dto.levelId ?? null,
    level: dto.level ?? undefined,
    owner: dto.owner ?? null,
    note: dto.note ?? undefined,
    regionLabel: dto.regionLabel ?? undefined,
    starred: dto.starred,
    orderCount: dto.orderCount ?? undefined,
    salesAmount: dto.salesAmount ?? undefined,
    salesCurrency: dto.salesCurrency ?? undefined,
    sales:
      salesNumber != null && Number.isFinite(salesNumber)
        ? salesNumber
        : undefined,
    lastContactAt: dto.lastContactAt ?? undefined,
    lastContact: dto.lastContactAt ?? undefined,
    contactCount: dto.contactCount ?? undefined,
    identities: (dto.identities ?? []) as CrmChannelIdentity[],
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
    crmSource: 'server',
  };
}

export function toCrmSnapshot(resp: CrmSnapshotResponse): CrmDataSnapshot {
  return {
    sources: resp.sources.map((s) => ({ id: s.id, name: s.name })),
    levels: resp.levels.map((l) => ({ id: l.id, name: l.name })),
    contacts: resp.contacts.map(toCrmRecord),
    companies: resp.companies.map(toCrmRecord),
  };
}

function migrationFlagKey(accountEmail?: string | null): string {
  return `${MIGRATION_FLAG_PREFIX}${encodeURIComponent((accountEmail || 'local').toLowerCase())}`;
}

export async function migrateBrowserCrmIfNeeded(
  storageKey: string,
  accountEmail?: string | null,
): Promise<boolean> {
  const flagKey = migrationFlagKey(accountEmail);
  try {
    if (globalThis.localStorage?.getItem(flagKey) === '1') return false;
  } catch {
    return false;
  }
  const local = readCRM(storageKey);
  if (!local.contacts.length && !local.companies.length) {
    try {
      globalThis.localStorage?.setItem(flagKey, '1');
    } catch {
      // ignore storage failures
    }
    return false;
  }
  try {
    await requestAccountOperation('crmImportSnapshot', {
      body: {
        sources: local.sources,
        levels: local.levels,
        companies: local.companies.map((c) => ({
          id: c.id,
          type: 'company',
          name: c.name,
          status: c.status,
          contact: c.contact,
          sourceId: c.sourceId,
          levelId: c.levelId ?? undefined,
          owner: c.owner ?? undefined,
          note: c.note,
        })),
        contacts: local.contacts.map((c) => ({
          id: c.id,
          type: 'contact',
          name: c.name,
          status: c.status,
          contact: c.contact,
          companyId: c.companyId ?? undefined,
          sourceId: c.sourceId,
          levelId: c.levelId ?? undefined,
          owner: c.owner ?? undefined,
          note: c.note,
        })),
      },
    });
    try {
      // Mark migrated without deleting original localStorage records.
      globalThis.localStorage?.setItem(flagKey, '1');
    } catch {
      // ignore
    }
    return true;
  } catch {
    // Keep original localStorage intact on migration failure.
    return false;
  }
}

export async function fetchCrmSnapshot(
  profile: CrmDataProfile | null | undefined,
  accountEmail?: string | null,
  signal?: AbortSignal,
): Promise<{ snapshot: CrmDataSnapshot; source: 'server' | 'browser' }> {
  const mode = resolveCrmMode(profile);
  const storageKey = crmStorageKey(profile, accountEmail ?? '');
  if (mode === 'empty' || mode === 'example' || mode === 'browser') {
    return { snapshot: readCRM(storageKey), source: 'browser' };
  }
  try {
    if (storageKey) {
      await migrateBrowserCrmIfNeeded(storageKey, accountEmail);
    }
    const resp = await requestAccountOperation('crmGetSnapshot', { signal });
    return { snapshot: toCrmSnapshot(resp), source: 'server' };
  } catch (err) {
    if (!signal?.aborted && isFallbackError(err)) {
      return { snapshot: readCRM(storageKey), source: 'browser' };
    }
    throw err;
  }
}

export async function invalidateCrmQueries(): Promise<void> {
  await appQueryClient.invalidateQueries({ queryKey: queryKeys.crm.all });
}

export async function createCrmRecordApi(
  body: CrmRecordCreateRequest,
): Promise<CrmRecord> {
  const dto = await requestAccountOperation('crmCreateRecord', { body });
  await invalidateCrmQueries();
  return toCrmRecord(dto);
}

export async function patchCrmRecordApi(
  kind: 'contact' | 'company',
  id: string,
  body: CrmRecordPatchRequest,
): Promise<CrmRecord> {
  const dto = await requestAccountOperation('crmPatchRecord', {
    path: { kind, id },
    body,
  });
  await invalidateCrmQueries();
  return toCrmRecord(dto);
}

export async function deleteCrmRecordApi(
  kind: 'contact' | 'company',
  id: string,
): Promise<void> {
  await requestAccountOperation('crmDeleteRecord', { path: { kind, id } });
  await invalidateCrmQueries();
}

export async function bulkPatchCrmRecordsApi(
  body: CrmBulkPatchRequest,
): Promise<number> {
  const res = await requestAccountOperation('crmBulkPatch', { body });
  await invalidateCrmQueries();
  return res.updatedCount;
}

export async function createCrmClassificationApi(
  body: CrmClassificationCreateRequest,
): Promise<CrmClassificationItem> {
  const res = await requestAccountOperation('crmCreateClassification', { body });
  await invalidateCrmQueries();
  return { id: res.id, name: res.name };
}

export async function updateCrmClassificationApi(
  kind: 'source' | 'level',
  id: string,
  body: CrmClassificationUpdateRequest,
): Promise<CrmClassificationItem> {
  const res = await requestAccountOperation('crmUpdateClassification', {
    path: { kind, id },
    body,
  });
  await invalidateCrmQueries();
  return { id: res.id, name: res.name };
}

export async function deleteCrmClassificationApi(
  kind: 'source' | 'level',
  id: string,
): Promise<void> {
  await requestAccountOperation('crmDeleteClassification', { path: { kind, id } });
  await invalidateCrmQueries();
}

export async function reorderCrmClassificationsApi(
  kind: 'source' | 'level',
  ids: string[],
): Promise<void> {
  await requestAccountOperation('crmReorderClassifications', {
    body: { kind, ids },
  });
  await invalidateCrmQueries();
}

export async function lookupCrmIdentityApi(
  channel: string,
  value: string,
): Promise<CrmIdentityLookupResponse> {
  return requestAccountOperation('crmLookupIdentity', {
    query: { channel, value },
  });
}

export async function addCrmIdentityApi(
  contactId: string,
  body: CrmIdentityInput,
): Promise<CrmIdentityAddResponse> {
  const res = await requestAccountOperation('crmAddIdentity', {
    path: { id: contactId },
    body,
  });
  await invalidateCrmQueries();
  return res;
}

export async function removeCrmIdentityApi(
  contactId: string,
  identityId: string,
): Promise<void> {
  await requestAccountOperation('crmRemoveIdentity', {
    path: { id: contactId, identityId },
  });
  await invalidateCrmQueries();
}

export async function setPrimaryCrmIdentityApi(
  contactId: string,
  identityId: string,
): Promise<void> {
  await requestAccountOperation('crmSetPrimaryIdentity', {
    path: { id: contactId, identityId },
  });
  await invalidateCrmQueries();
}

export async function fetchCrmDetailApi(
  kind: 'contact' | 'company',
  id: string,
  profile: CrmDataProfile | null | undefined,
  accountEmail?: string | null,
  signal?: AbortSignal,
): Promise<CrmContactDetailResponse | null> {
  const mode = resolveCrmMode(profile);
  const storageKey = crmStorageKey(profile, accountEmail ?? '');
  if (mode !== 'live') {
    return buildLocalDetail(readCRM(storageKey), kind, id, mode === 'example');
  }
  try {
    return await requestAccountOperation('crmGetDetail', {
      path: { kind, id },
      signal,
    });
  } catch (err) {
    if (!signal?.aborted && isFallbackError(err)) {
      return buildLocalDetail(readCRM(storageKey), kind, id, false);
    }
    throw err;
  }
}

export async function fetchCrmMailApi(
  kind: 'contact' | 'company',
  id: string,
  params: { accountId?: string; search?: string; cursor?: string; limit?: number },
  profile: CrmDataProfile | null | undefined,
  signal?: AbortSignal,
): Promise<CrmMailListResponse> {
  if (resolveCrmMode(profile) !== 'live') {
    return { threads: [], totalCount: 0 };
  }
  try {
    return await requestAccountOperation('crmListContactMail', {
      path: { kind, id },
      query: {
        accountId: params.accountId,
        search: params.search,
        cursor: params.cursor,
        limit: params.limit,
      },
      signal,
    });
  } catch (err) {
    if (!signal?.aborted && isFallbackError(err)) {
      return { threads: [], totalCount: 0 };
    }
    throw err;
  }
}

export async function fetchCrmFilesApi(
  kind: 'contact' | 'company',
  id: string,
  params: { search?: string; channel?: string; fileType?: string },
  profile: CrmDataProfile | null | undefined,
  signal?: AbortSignal,
): Promise<CrmFileListResponse> {
  if (resolveCrmMode(profile) !== 'live') {
    return { files: [], totalCount: 0 };
  }
  try {
    return await requestAccountOperation('crmListFiles', {
      path: { kind, id },
      query: {
        search: params.search,
        channel: params.channel,
        fileType: params.fileType,
      },
      signal,
    });
  } catch (err) {
    if (!signal?.aborted && isFallbackError(err)) {
      return { files: [], totalCount: 0 };
    }
    throw err;
  }
}

export async function uploadCrmFileApi(body: CrmFileUploadRequest): Promise<CrmFileDto> {
  const file = await requestAccountOperation('crmUploadFile', { body });
  await invalidateCrmQueries();
  return file;
}

export async function deleteCrmFileApi(id: string): Promise<void> {
  await requestAccountOperation('crmDeleteFile', { path: { id } });
  await invalidateCrmQueries();
}

export async function fetchCrmTasksApi(
  kind: 'contact' | 'company',
  id: string,
  status: 'all' | 'pending' | 'completed',
  profile: CrmDataProfile | null | undefined,
  signal?: AbortSignal,
): Promise<CrmTaskListResponse> {
  const mode = resolveCrmMode(profile);
  if (mode !== 'live') {
    return readLocalTasks(kind, id, status);
  }
  try {
    return await requestAccountOperation('crmListTasks', {
      query: {
        contactId: kind === 'contact' ? id : undefined,
        companyId: kind === 'company' ? id : undefined,
        status: status === 'all' ? undefined : status,
      },
      signal,
    });
  } catch (err) {
    if (!signal?.aborted && isFallbackError(err)) {
      return readLocalTasks(kind, id, status);
    }
    throw err;
  }
}

export async function createCrmTaskApi(
  body: CrmTaskCreateRequest,
  profile: CrmDataProfile | null | undefined,
): Promise<CrmTaskDto> {
  if (resolveCrmMode(profile) !== 'live') {
    const task = createLocalTask(body);
    await invalidateCrmQueries();
    return task;
  }
  try {
    const task = await requestAccountOperation('crmCreateTask', { body });
    await invalidateCrmQueries();
    return task;
  } catch (err) {
    if (isFallbackError(err)) {
      const task = createLocalTask(body);
      await invalidateCrmQueries();
      return task;
    }
    throw err;
  }
}

export async function patchCrmTaskApi(
  id: string,
  body: CrmTaskPatchRequest,
  profile: CrmDataProfile | null | undefined,
): Promise<CrmTaskDto> {
  if (resolveCrmMode(profile) !== 'live') {
    const task = patchLocalTask(id, body);
    await invalidateCrmQueries();
    return task;
  }
  try {
    const task = await requestAccountOperation('crmPatchTask', {
      path: { id },
      body,
    });
    await invalidateCrmQueries();
    return task;
  } catch (err) {
    if (isFallbackError(err)) {
      const task = patchLocalTask(id, body);
      await invalidateCrmQueries();
      return task;
    }
    throw err;
  }
}

export async function deleteCrmTaskApi(
  id: string,
  profile: CrmDataProfile | null | undefined,
): Promise<void> {
  if (resolveCrmMode(profile) !== 'live') {
    deleteLocalTask(id);
    await invalidateCrmQueries();
    return;
  }
  try {
    await requestAccountOperation('crmDeleteTask', { path: { id } });
    await invalidateCrmQueries();
  } catch (err) {
    if (isFallbackError(err)) {
      deleteLocalTask(id);
      await invalidateCrmQueries();
      return;
    }
    throw err;
  }
}

export function crmScopeKey(): string {
  return getActiveCacheScopeKey() || 'default';
}

function buildLocalDetail(
  snap: CrmDataSnapshot,
  kind: 'contact' | 'company',
  id: string,
  _isExample: boolean,
): CrmContactDetailResponse | null {
  const list = kind === 'company' ? snap.companies : snap.contacts;
  const raw = list.find((r) => r.id === id);
  if (!raw) return null;
  const record = toLocalDto(raw, snap);
  const companyContacts = (
    kind === 'company'
      ? snap.contacts.filter((c) => c.companyId === id)
      : raw.companyId
        ? snap.contacts.filter((c) => c.companyId === raw.companyId && c.id !== id)
        : []
  ).map((c) => toLocalDto(c, snap));
  const tasks = readLocalTasks(kind, id, 'pending');
  return {
    record,
    companyContacts,
    recentTasks: tasks.tasks.slice(0, 5),
    recentCommunications: [],
    mailCount: 0,
    fileCount: 0,
    pendingTaskCount: tasks.pendingCount,
  };
}

function toLocalDto(rec: CrmRecord, snap: CrmDataSnapshot): CrmRecordDto {
  const sourceName = snap.sources.find((s) => s.id === rec.sourceId)?.name;
  const levelName = rec.levelId ? snap.levels.find((l) => l.id === rec.levelId)?.name : undefined;
  const companyName =
    rec.type === 'contact' && rec.companyId
      ? snap.companies.find((c) => c.id === rec.companyId)?.name
      : undefined;
  const now = new Date().toISOString();
  return {
    id: rec.id,
    externalRef: rec.externalRef,
    type: rec.type,
    name: rec.name,
    status: rec.status,
    contact: rec.contact,
    companyId: rec.companyId ?? undefined,
    company: companyName,
    sourceId: rec.sourceId,
    sourceName,
    levelId: rec.levelId ?? undefined,
    level: levelName,
    owner: rec.owner ?? undefined,
    note: rec.note,
    regionLabel: rec.regionLabel,
    starred: Boolean(rec.starred),
    orderCount: rec.orderCount,
    salesAmount: rec.sales != null ? String(rec.sales) : undefined,
    lastContactAt: rec.lastContactAt ?? rec.lastContact,
    contactCount:
      rec.type === 'company'
        ? snap.contacts.filter((c) => c.companyId === rec.id).length
        : undefined,
    identities: (rec.identities ?? []) as CrmRecordDto['identities'],
    createdAt: rec.createdAt ?? now,
    updatedAt: rec.updatedAt ?? now,
  };
}

function readAllLocalTasks(): CrmTaskDto[] {
  try {
    const raw = globalThis.localStorage?.getItem(EXAMPLE_TASKS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CrmTaskDto[]) : [];
  } catch {
    return [];
  }
}

function writeAllLocalTasks(tasks: CrmTaskDto[]): void {
  try {
    globalThis.localStorage?.setItem(EXAMPLE_TASKS_KEY, JSON.stringify(tasks));
  } catch {
    // ignore
  }
}

function readLocalTasks(
  kind: 'contact' | 'company',
  id: string,
  status: 'all' | 'pending' | 'completed',
): CrmTaskListResponse {
  const all = readAllLocalTasks().filter((t) =>
    kind === 'company' ? t.companyId === id : t.contactId === id,
  );
  const pendingCount = all.filter((t) => !t.completedAt).length;
  const tasks =
    status === 'pending'
      ? all.filter((t) => !t.completedAt)
      : status === 'completed'
        ? all.filter((t) => Boolean(t.completedAt))
        : all;
  return { tasks, totalCount: all.length, pendingCount };
}

function createLocalTask(body: CrmTaskCreateRequest): CrmTaskDto {
  const now = new Date().toISOString();
  const task: CrmTaskDto = {
    id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    contactId: body.contactId,
    companyId: body.companyId,
    title: body.title.trim(),
    description: body.description,
    assignee: body.assignee,
    dueAt: body.dueAt,
    targetType: body.targetType,
    targetId: body.targetId,
    createdAt: now,
    updatedAt: now,
  };
  writeAllLocalTasks([task, ...readAllLocalTasks()]);
  return task;
}

function patchLocalTask(id: string, body: CrmTaskPatchRequest): CrmTaskDto {
  const now = new Date().toISOString();
  let updated: CrmTaskDto | null = null;
  const next = readAllLocalTasks().map((t) => {
    if (t.id !== id) return t;
    updated = {
      ...t,
      title: body.title ?? t.title,
      description: body.description === undefined ? t.description : body.description ?? undefined,
      assignee: body.assignee === undefined ? t.assignee : body.assignee ?? undefined,
      dueAt: body.dueAt === undefined ? t.dueAt : body.dueAt ?? undefined,
      completedAt:
        body.completed === undefined
          ? t.completedAt
          : body.completed
            ? t.completedAt ?? now
            : undefined,
      updatedAt: now,
    };
    return updated;
  });
  writeAllLocalTasks(next);
  if (!updated) throw new Error('Task not found');
  return updated;
}

function deleteLocalTask(id: string): void {
  writeAllLocalTasks(readAllLocalTasks().filter((t) => t.id !== id));
}

export function saveLocalCrmFallback(storageKey: string, next: CrmDataSnapshot): boolean {
  try {
    saveCRM(next, storageKey);
    return true;
  } catch {
    return false;
  }
}
