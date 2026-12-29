import { invalidateTaskQueries } from '@/lib/task-cache';
import { usesAccountApi } from '@/services/auth/account-session';
import { requestAccountOperation, type ApiContractError } from '@/services/http-client';
import {
  appQueryClient,
  getActiveCacheScopeKey,
  getMemoryCacheScope,
  queryKeys,
} from '@/lib/query-client';
import {
  crmStorageKey,
  readCRM,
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
  CrmIdentityKey,
  CrmLinkIdentitiesRequest,
  CrmMailParticipantsData,
  CrmListAddressMailData,
  CrmLookupIdentityData,
  CrmMailListResponse,
  CrmRecordCreateRequest,
  CrmRecordDto,
  CrmRecordPatchRequest,
  CrmSnapshotResponse,
  CrmSearchResponse,
  CrmTaskCreateRequest,
  CrmTaskDto,
  CrmTaskListResponse,
  CrmTaskPatchRequest,
} from '@/generated/api/types.gen';

export type { CrmRecord, CrmDataSnapshot, CrmChannelIdentity } from './crm-browser-store';
export type CrmBackendMode = 'example' | 'empty' | 'live' | 'browser';

const EXAMPLE_TASKS_KEY = 'fcj-crm-example-tasks-v1';

export function resolveCrmMode(profile: CrmDataProfile | null | undefined): CrmBackendMode {
  if (usesEmptyData(profile)) return 'empty';
  if (usesExampleData(profile)) return 'example';
  if (usesAccountApi) return 'live';
  return 'browser';
}

export function toCrmRecord(dto: CrmRecordDto): CrmRecord {
  const salesNumber = dto.salesAmount != null ? Number(dto.salesAmount) : undefined;
  return {
    id: dto.id,
    isChannelProfile: dto.isChannelProfile ?? undefined,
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
    hasPendingTask: dto.hasPendingTask ?? undefined,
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
    sources: resp.sources,
    levels: resp.levels.map((l) => ({ id: l.id, name: l.name })),
    contacts: resp.contacts.map(toCrmRecord),
    companies: resp.companies.map(toCrmRecord),
  };
}

export function searchCrmRecords(q: string, signal?: AbortSignal): Promise<CrmSearchResponse> {
  return requestAccountOperation('crmSearchRecords', { query: { q }, signal });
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
  const resp = await requestAccountOperation('crmGetSnapshot', { signal });
  return { snapshot: toCrmSnapshot(resp), source: 'server' };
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
  let dto: CrmRecordDto;
  try {
    dto = await requestAccountOperation('crmPatchRecord', {
      path: { kind, id },
      body,
    });
  } catch (error) {
    if ((error as ApiContractError)?.code === 'record_modified_concurrently') {
      await invalidateCrmQueries();
    }
    throw error;
  }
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

export async function saveCrmSourcesApi(
  previous: CrmClassificationItem[],
  next: CrmClassificationItem[],
): Promise<void> {
  const ids = new Set(previous.map(({ id }) => id));
  try {
    await requestAccountOperation('crmSaveSources', {
      body: {
        previous: previous.map(({ id, name }) => ({ id, name })),
        items: next.map(({ id, name }) => ({ id: ids.has(id) ? id : null, name })),
      },
    });
  } catch (error) {
    if ((error as ApiContractError)?.status === 409) await invalidateCrmQueries();
    throw error;
  }
  await invalidateCrmQueries();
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

export function resolveCrmIdentitiesApi(identities: CrmIdentityKey[], signal?: AbortSignal) {
  return requestAccountOperation('crmResolveIdentities', { body: { identities }, signal });
}

export async function linkCrmIdentitiesApi(body: CrmLinkIdentitiesRequest) {
  const result = await requestAccountOperation('crmLinkIdentities', { body });
  await invalidateCrmQueries();
  return result.contactId;
}

export function fetchMailParticipants(query: CrmMailParticipantsData['query'], signal: AbortSignal) {
  return requestAccountOperation('crmMailParticipants', { query, signal });
}

export async function lookupCrmIdentityApi(
  channel: string,
  value: string,
  scope?: Pick<CrmLookupIdentityData['query'], 'identityScope' | 'integrationAccountId'>,
  signal?: AbortSignal,
): Promise<CrmIdentityLookupResponse> {
  return requestAccountOperation('crmLookupIdentity', {
    query: { channel, value, ...scope },
    signal,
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
  return requestAccountOperation('crmGetDetail', {
    path: { kind, id },
    signal,
  });
}

export async function fetchCrmMailApi(
  kind: 'contact' | 'company',
  id: string,
  params: { accountId?: string; search?: string; cursor?: string; limit?: number },
  profile: CrmDataProfile | null | undefined,
  signal?: AbortSignal,
): Promise<CrmMailListResponse> {
  if (usesExampleData(profile)) {
    const snapshot = readCRM(crmStorageKey(profile, ''));
    const records = kind === 'company'
      ? [...snapshot.companies.filter(r => r.id === id), ...snapshot.contacts.filter(r => r.companyId === id)]
      : snapshot.contacts.filter(r => r.id === id);
    const emails = records.flatMap(record => [
      record.isChannelProfile ? '' : record.contact ?? '',
      ...(record.identities ?? []).filter(i => i.channel === 'email').map(i => i.externalValue),
    ]);
    const { listDemoContactMail } = await import('./mock/contact-mail');
    return listDemoContactMail(emails, params);
  }
  if (resolveCrmMode(profile) !== 'live') {
    return { threads: [], totalCount: 0 };
  }
  return requestAccountOperation('crmListContactMail', {
    path: { kind, id },
    query: {
      accountId: params.accountId,
      search: params.search,
      cursor: params.cursor,
      limit: params.limit,
    },
    signal,
  });
}

export function fetchCrmAddressMailApi(
  email: string,
  params: Omit<CrmListAddressMailData['query'], 'email'>,
  signal?: AbortSignal,
): Promise<CrmMailListResponse> {
  return requestAccountOperation('crmListAddressMail', { query: { email, ...params }, signal });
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
  return requestAccountOperation('crmListFiles', {
    path: { kind, id },
    query: {
      search: params.search,
      channel: params.channel,
      fileType: params.fileType,
    },
    signal,
  });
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
  cursor?: string,
): Promise<CrmTaskListResponse> {
  const mode = resolveCrmMode(profile);
  if (mode !== 'live') {
    return readLocalTasks(kind, id, status);
  }
  return requestAccountOperation('crmListTasks', {
    query: {
      contactId: kind === 'contact' ? id : undefined,
      companyId: kind === 'company' ? id : undefined,
      status: status === 'all' ? undefined : status,
      limit: 50,
      cursor,
    },
    signal,
  });
}

export async function createCrmTaskApi(
  body: CrmTaskCreateRequest,
  profile: CrmDataProfile | null | undefined,
): Promise<CrmTaskDto> {
  const scope = getMemoryCacheScope();
  if (resolveCrmMode(profile) !== 'live') {
    const task = createLocalTask(body);
    invalidateTaskQueries(scope);
    return task;
  }
  const task = await requestAccountOperation('crmCreateTask', { body });
  invalidateTaskQueries(scope);
  return task;
}

export async function patchCrmTaskApi(
  id: string,
  body: CrmTaskPatchRequest,
  profile: CrmDataProfile | null | undefined,
): Promise<CrmTaskDto> {
  const scope = getMemoryCacheScope();
  if (resolveCrmMode(profile) !== 'live') {
    const task = patchLocalTask(id, body);
    invalidateTaskQueries(scope);
    return task;
  }
  const task = await requestAccountOperation('crmPatchTask', {
    path: { id },
    body,
  });
  invalidateTaskQueries(scope);
  return task;
}

export async function deleteCrmTaskApi(
  id: string,
  profile: CrmDataProfile | null | undefined,
): Promise<void> {
  const scope = getMemoryCacheScope();
  if (resolveCrmMode(profile) !== 'live') {
    deleteLocalTask(id);
    invalidateTaskQueries(scope);
    return;
  }
  await requestAccountOperation('crmDeleteTask', { path: { id } });
  invalidateTaskQueries(scope);
}

export function crmScopeKey(): string {
  return getActiveCacheScopeKey() || 'default';
}

async function buildLocalDetail(
  snap: CrmDataSnapshot,
  kind: 'contact' | 'company',
  id: string,
  isExample: boolean,
): Promise<CrmContactDetailResponse | null> {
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
  const tasks = isExample ? readLocalTasks(kind, id, 'pending') : { tasks: [], pendingCount: 0 };
  const mail = isExample ? await fetchCrmMailApi(kind, id, { limit: 10 }, { dataSource: 'sample' }) : null;
  const chats = isExample && kind === 'contact'
    ? (await import('./mock/contact-conversations')).listDemoContactConversations(raw)
    : [];
  const threads = mail?.threads.map(({ thread, accountId }) => ({
    id: thread.id, channel: 'email', accountId, subjectOrTitle: thread.subject || '（无主题）',
    occurredAt: thread.timestamp ? new Date(thread.timestamp * 1000).toISOString() : '',
    targetType: 'mail_thread', targetId: thread.id,
  })) ?? [];
  return {
    record,
    companyContacts,
    recentTasks: tasks.tasks.slice(0, 5),
    recentCommunications: [...chats, ...threads]
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, 10),
    mailCount: mail?.totalCount ?? 0,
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
    salesAmount: rec.salesAmount ?? (rec.sales != null ? String(rec.sales) : undefined),
    salesCurrency: rec.salesCurrency,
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

export function examplePendingRecordIds(kind: 'contact' | 'company') {
  return new Set(readAllLocalTasks().filter(t => !t.completedAt)
    .map(t => kind === 'company' ? t.companyId : t.contactId).filter(Boolean));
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
