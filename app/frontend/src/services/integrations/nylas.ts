import { desktopPlatform, isDesktopRuntime, withDesktopCache } from '../../lib/platform/index.ts';
import {
  requestApi,
  requestGeneratedOperation,
  type ApiRouteId,
  type MailAccountsResponse,
  type MailAliasesResponse,
  type MailArchivedResponse,
  type MailConnectionCheckResponse,
  type MailConnectionDetailsResponse,
  type MailConnectionTestResponse,
  type MailContactPictureResponse,
  type MailConversationMeta,
  type MailConversationSearchResponse,
  type MailConversationSplitResponse,
  type MailConversationUnlinkResponse,
  type MailDisconnectedResponse,
  type MailHealthSummaryResponse,
  type MailMessageResponse,
  type MailSignatureResponse,
  type MailSpammedResponse,
  type MailSyncStatus,
  type MailThreadResponse,
  type MailThreadRouteResponse,
  type MailThreadScopeMode,
  type MailSidebarCountsResponse,
  type MailTrashResponse,
  type MailUnreadCountResponse,
  type MailUnreadResponse,
  type MailView,
  type MailWebhookStatusResponse,
  type NylasAuthProvider,
  type NylasAuthorizeResponse,
  type NylasRegion,
  type NylasSaveResponse,
  type NylasStatusResponse,
  type NylasTestRequest,
  type NylasTestResponse,
} from '../http-client.ts';
import { usesLocalAccountApi } from '../auth/account-session.ts';
import { binaryApiHref } from '../http-client.ts';
import type { MailSenderDefaults, MailSenderDefaultsPatch } from '../http-client.ts';

import { retryAfterSeconds, retryMailRead } from './nylas-retry.ts';
import {
  appQueryClient,
  broadcastQueryInvalidation,
  getActiveCacheScopeKey,
  queryKeys,
  removePersistentIdbAccountEntries,
} from '../../lib/query-client.ts';

export interface NylasRequestError extends Error {
  code: string;
  status?: number;
  retryAfter?: number;
}

interface NylasErrorPayload {
  error?: string;
  retryAfter?: number;
}

interface AccountDirectorySlot {
  controller: AbortController;
  expiresAt: number;
  consumers: number;
  pending: boolean;
  promise?: Promise<MailAccountsResponse>;
}

export interface MailRawMessageResult {
  kind: 'message' | 'mime';
  blob: Blob;
}

const errorText: Record<string, string> = {
  mail_inbox_classification_pending: '邮件分类尚未就绪。',
  mail_inbox_classification_unsupported: '此邮箱不提供 Gmail 的重要标记。',
  mail_sync_unavailable: '邮件同步未启用。',
  invalid_input: '请检查连接名称、区域和 API Key。',
  invalid_sender_name: '发件昵称最多 100 个字符，不能包含换行。',
  invalid_mail_reply_to: '请输入有效的回复地址（Reply-To）。',
  invalid_mail_signature: '签名内容过长或包含无效字符，请缩短后保存。',
  provider_auth: 'Nylas 拒绝了凭据。请确认 API Key、区域及权限。',
  provider_limit: 'Nylas 限流，请稍后再试。',
  application_mismatch: '测试的应用和已保存的应用不同，原配置没有更改。',
  callback_unavailable: 'Nylas 尚未确认此回调地址。请在控制台登记后重试。',
  missing_configuration: '邮箱服务尚未完成服务端配置。',
  stale_test: '测试已过期，请重新测试。',
  busy: '有操作正在进行，请稍后重试。',
  mail_not_connected: '没有已授权的邮箱，请先添加邮箱。',
  mail_inbox_unavailable: 'Nylas 未识别到该邮箱的收件箱。',
  mail_folder_unavailable: '邮箱服务商没有提供独立的此类文件夹。',
  mail_cursor_expired: '这个列表已过期，请刷新收件箱后重试。',
  provider_not_found: 'Nylas 找不到这封邮件或该邮箱已断开。',
  invalid_mail_input: '请检查收件人格式、主题和附件。',
  mail_confirmation_mismatch: '请输入当前邮箱的完整地址。',
  login_required: '登录已失效，请重新登录后重试。',
  mail_size_limit: '邮件和附件超过当前可发送的大小。请减少附件。',
  mail_reply_unavailable: '邮箱服务未返回原邮件的回复标识，无法在线程中回复。',
  mail_send_alias_unverified: '此发件别名未验证，请选择已验证的别名或使用主邮箱。',
  mail_send_alias_lookup_failed: '暂时无法核实发件别名，请稍后重试。',
  mail_send_expired: '发送确认已过期。请先查看已发送，避免重复发送。',
  mail_draft_send_active: '这封草稿已经有一笔发送，请查看发送记录。',
  mail_draft_conflict: '邮箱里的草稿已更改。请刷新草稿后再操作。',
  mail_draft_check_unavailable: '未能核对邮箱草稿，邮件未进入发送队列。请稍后重试。',
  mail_send_intent_released: '原发送申请已取消，邮件未重新提交。',
  mail_tracking_unavailable: '邮件跟踪暂不可用，邮件未发送。',
  integration_disabled: '邮件服务当前已停用，请在「设置 → 集成 → 服务连接」重新启用 Nylas。',
  provider_unavailable: '邮箱服务商暂时不可达，请稍后重试。',
  request_not_allowed: '当前请求来源未被服务端允许，请检查服务端配置。',
  database_unavailable: '服务端数据库暂不可用，请稍后重试。',
};

export function canUseNylasEndpoint(): boolean {
  if (isDesktopRuntime()) return true;
  if (!window.isSecureContext) return false;
  if (['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) return true;
  return usesLocalAccountApi && window.location.protocol === 'https:';
}

async function requestOnce<T>(
  id: ApiRouteId,
  query?: Record<string, string>,
  payload?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const { response, data } = await requestApi<T & NylasErrorPayload>(id, {
    query,
    payload: payload ?? undefined,
    signal,
  }).catch((error: unknown) => {
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined;
    if (code && code !== 'invalid_response')
      throw Object.assign(new Error(errorText[code] ?? '请求格式不正确。'), {
        code,
        status: (error as { status?: number }).status,
      });
    if (signal?.aborted || id !== 'mailSend') throw error;
    throw Object.assign(new Error('未能确认发送结果。请先查看已发送，重试会沿用同一个发送编号。'), {
      code: 'provider_unavailable',
    });
  });
  if (!response.ok || !data) {
    const errCode = data?.error;
    const error = new Error(
      (errCode ? errorText[errCode] : undefined) ??
        (errCode ? `连接暂未完成（${errCode}），请稍后重试。` : '连接暂未完成，请稍后重试。'),
    ) as NylasRequestError;
    error.code = errCode || 'invalid_response';
    error.status = response.status;
    error.retryAfter =
      typeof data?.retryAfter === 'number' &&
      Number.isInteger(data.retryAfter) &&
      data.retryAfter >= 0
        ? data.retryAfter
        : retryAfterSeconds(response.headers.get('Retry-After'));
    throw error;
  }
  return data;
}

function request<T>(
  id: ApiRouteId,
  query?: Record<string, string>,
  payload?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const operation = () => requestOnce<T>(id, query, payload, signal);
  return !payload && id.startsWith('mail') ? retryMailRead(operation, signal) : operation();
}

export const readNylasConnection = (signal?: AbortSignal): Promise<NylasStatusResponse> =>
  request<NylasStatusResponse>('nylasStatus', undefined, null, signal);

export const testNylasConnection = (values: NylasTestRequest): Promise<NylasTestResponse> =>
  request<NylasTestResponse>('nylasTest', undefined, values);

// Only the account directory is shared. Paging, unread counts and sync have separate lifecycles.
let accountDirectory: AccountDirectorySlot | undefined;
export function invalidateMailAccountDirectory(): void {
  const previous = accountDirectory;
  accountDirectory = undefined;
  previous?.controller.abort();
}

export function readNylasMailAccounts(signal?: AbortSignal): Promise<MailAccountsResponse> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!accountDirectory || accountDirectory.expiresAt <= Date.now()) {
    const controller = new AbortController();
    const slot: AccountDirectorySlot = {
      controller,
      expiresAt: Infinity,
      consumers: 0,
      pending: true,
    };
    accountDirectory = slot;
    slot.promise = request<MailAccountsResponse>('mailAccounts', undefined, null, controller.signal)
      .then((value) => {
        controller.signal.throwIfAborted();
        slot.expiresAt = Date.now() + 3000;
        return value;
      })
      .finally(() => {
        slot.pending = false;
        if (accountDirectory === slot && slot.expiresAt === Infinity) accountDirectory = undefined;
      });
  }
  const slot = accountDirectory;
  slot.consumers++;
  return new Promise<MailAccountsResponse>((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener('abort', onAbort);
      slot.consumers--;
      if (slot.pending && slot.consumers === 0 && accountDirectory === slot)
        invalidateMailAccountDirectory();
    };
    const onAbort = () => {
      done();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    slot.promise!.then(
      (value) => {
        if (!signal?.aborted) {
          done();
          resolve(value);
        }
      },
      (error: unknown) => {
        if (!signal?.aborted) {
          done();
          reject(error);
        }
      },
    );
  });
}

async function updateAccountDirectory<T>(
  id: ApiRouteId,
  query?: Record<string, string>,
  payload?: unknown,
): Promise<T> {
  const result = await request<T>(id, query, payload);
  invalidateMailAccountDirectory();
  return result;
}

export const saveNylasConnection = (testId: string): Promise<NylasSaveResponse> =>
  updateAccountDirectory<NylasSaveResponse>('nylasSave', undefined, { testId });

export const readNylasMailSync = (account: string, signal?: AbortSignal): Promise<MailSyncStatus> =>
  request<MailSyncStatus>('mailSync', { account }, null, signal);

export const retryNylasMailSync = (
  account: string,
  signal?: AbortSignal,
): Promise<MailSyncStatus> => request<MailSyncStatus>('mailSyncRetry', { account }, {}, signal);

export const resyncNylasMail = (account: string, signal?: AbortSignal): Promise<MailSyncStatus> =>
  request<MailSyncStatus>('mailResync', { account }, {}, signal);

export const readNylasMailHealthSummary = (
  signal?: AbortSignal,
): Promise<MailHealthSummaryResponse> =>
  request<MailHealthSummaryResponse>('mailHealthSummary', {}, null, signal);

export const readNylasContactPicture = (
  account: string,
  email: string,
  signal?: AbortSignal,
): Promise<MailContactPictureResponse> =>
  request<MailContactPictureResponse>('mailContactPicture', { account, email }, null, signal);

export const setNylasSenderDefaults = (
  account: string,
  defaults: MailSenderDefaultsPatch,
): Promise<MailSenderDefaults> =>
  updateAccountDirectory<MailSenderDefaults>('mailSenderDefaults', { account }, defaults);

export const archiveNylasThread = (
  account: string,
  thread: string,
): Promise<MailArchivedResponse> =>
  request<MailArchivedResponse>('mailArchive', { account }, { thread });

export const spamNylasThread = (account: string, thread: string): Promise<MailSpammedResponse> =>
  request<MailSpammedResponse>('mailSpam', { account }, { thread });

export const trashNylasThread = (
  account: string,
  thread: string,
  restore = false,
): Promise<MailTrashResponse> =>
  request<MailTrashResponse>(
    'mailTrash',
    { account },
    {
      thread,
      ...(restore ? { restore: true } : {}),
    },
  );

export const readNylasMailboxAliases = (
  account: string,
  signal?: AbortSignal,
): Promise<MailAliasesResponse> =>
  request<MailAliasesResponse>('mailAliases', { account }, null, signal);

export const setNylasMailboxSignature = (
  account: string,
  signatureHtml: string,
): Promise<MailSignatureResponse> =>
  updateAccountDirectory<MailSignatureResponse>('mailSignature', { account }, { signatureHtml });

export const readNylasThreadRoute = (
  thread: string,
  signal?: AbortSignal,
): Promise<MailThreadRouteResponse> =>
  request<MailThreadRouteResponse>('mailThreadRoute', { thread }, null, signal);

export const readNylasUnreadCount = (
  account: string,
  signal?: AbortSignal,
): Promise<MailUnreadCountResponse> =>
  request<MailUnreadCountResponse>('mailUnreadCount', { account }, null, signal);

export const readNylasNotificationPreview = (
  account: string,
  signal?: AbortSignal,
): Promise<unknown> => request<unknown>('mailNotificationPreview', { account }, null, signal);

export const readNylasMailboxCounts = (
  account: string,
  signal?: AbortSignal,
): Promise<MailSidebarCountsResponse> =>
  request<MailSidebarCountsResponse>('mailSidebarCounts', { account }, null, signal);

export const readNylasInbox = (
  account: string,
  cursor?: string | null,
  signal?: AbortSignal,
  view: MailView = 'inbox',
): Promise<unknown> => {
  const nativeReader =
    view === 'important' || view === 'other' || view === 'archive'
      ? undefined
      : () => desktopPlatform.readMailInboxLocal(account, view, cursor);
  if (isDesktopRuntime() && cursor?.startsWith('sqlite:') && nativeReader) {
    return nativeReader().then((page) => {
      signal?.throwIfAborted();
      if (page === null) throw new Error('本地邮件列表已更新，请返回列表开头。');
      return page;
    });
  }
  return withDesktopCache({
    namespace: 'mail-inbox',
    cacheKey: `mail:inbox:${account}:${view === 'archive' || view === 'all' ? `${view}-v2` : view}:${cursor ?? 'first'}`,
    signal,
    // The native projection lacks message-level importance and Gmail's
    // implicit archive. Reuse the scoped server response cache for these views.
    // Server continuation tokens must resolve either on the server or in the
    // exact previously cached page, never as a first-page SQLite read.
    localReader: !cursor ? nativeReader : undefined,
    fetcher: () =>
      retryMailRead(
        () =>
          requestGeneratedOperation('mailInbox', {
            query: { account, view, ...(cursor ? { cursor } : {}) },
            signal,
          }),
        signal,
      ),
  });
};

export const readNylasThread = (
  account: string,
  thread: string,
  cursor?: string | null,
  signal?: AbortSignal,
  archiveOnly = false,
  scope?: MailThreadScopeMode,
): Promise<MailThreadResponse> => {
  if (archiveOnly) {
    return requestGeneratedOperation('mailThread', {
      query: { account, thread, cache: 'archive', ...(scope ? { scope } : {}) },
      signal,
    });
  }
  const readNative = (page: string | null) =>
    desktopPlatform.readMailThreadLocal(
      account,
      thread,
      page,
      scope === 'original_thread',
    ) as Promise<MailThreadResponse | null>;
  if (isDesktopRuntime() && cursor?.startsWith('sqlite-thread:')) {
    return readNative(cursor).then((page) => {
      signal?.throwIfAborted();
      if (page === null) throw new Error('本地邮件线程已更新，请重新打开。');
      return page;
    });
  }
  return withDesktopCache({
    namespace: 'mail-thread',
    cacheKey: `mail:thread:${account}:${thread}:${scope ?? 'conversation'}:${cursor ?? 'first'}`,
    signal,
    localReader: cursor ? undefined : () => readNative(null),
    fetcher: () =>
      retryMailRead(
        () =>
          requestGeneratedOperation('mailThread', {
            query: {
              account,
              thread,
              ...(cursor ? { cursor } : {}),
              ...(scope ? { scope } : {}),
            },
            signal,
          }),
        signal,
      ),
  });
};

export const readNylasMailConversationMeta = (
  account: string,
  target: string,
  signal?: AbortSignal,
): Promise<MailConversationMeta> =>
  retryMailRead(
    () => requestGeneratedOperation('mailConversationMeta', { query: { account, target }, signal }),
    signal,
  );

export const searchNylasMailConversations = (
  account: string,
  q?: string,
  exclude?: string,
  limit = 20,
  signal?: AbortSignal,
): Promise<MailConversationSearchResponse> =>
  retryMailRead(
    () =>
      requestGeneratedOperation('mailConversationSearch', {
        query: {
          account,
          ...(q?.trim() ? { q: q.trim() } : {}),
          ...(exclude ? { exclude } : {}),
          limit,
        },
        signal,
      }),
    signal,
  );

export const mergeNylasMailConversations = (
  account: string,
  targets: string[],
  preferredConversationId?: string,
): Promise<MailConversationMeta> =>
  requestGeneratedOperation('mailConversationMerge', {
    body: {
      account,
      targets,
      ...(preferredConversationId ? { preferredConversationId } : {}),
    },
  });

export const unlinkNylasMailThread = (
  account: string,
  conversationId: string,
  threadId: string,
): Promise<MailConversationUnlinkResponse> =>
  requestGeneratedOperation('mailConversationUnlink', {
    body: {
      account,
      conversationId,
      threadId,
    },
  });

export const splitNylasMailConversation = (
  account: string,
  conversationId: string,
): Promise<MailConversationSplitResponse> =>
  requestGeneratedOperation('mailConversationSplit', {
    body: {
      account,
      conversationId,
    },
  });

export const renameNylasMailConversation = (
  account: string,
  conversationId: string,
  customSubject: string | null,
): Promise<MailConversationMeta> =>
  requestGeneratedOperation('mailConversationRename', {
    body: {
      account,
      conversationId,
      customSubject,
    },
  });

export const readNylasMessage = (
  account: string,
  thread: string,
  message: string,
  signal?: AbortSignal,
): Promise<MailMessageResponse> =>
  withDesktopCache({
    namespace: 'mail-message',
    cacheKey: `mail:message:${account}:${thread}:${message}`,
    signal,
    localReader: () =>
      desktopPlatform.readMailMessageLocal(
        account,
        thread,
        message,
      ) as Promise<MailMessageResponse | null>,
    fetcher: () =>
      request<MailMessageResponse>('mailMessage', { account, thread, message }, null, signal),
  });

// Compose receives a bounded original, never a truncated local reader snapshot.
export const readNylasComposeOriginal = (
  account: string,
  thread: string,
  message: string,
  signal?: AbortSignal,
): Promise<MailMessageResponse> =>
  request<MailMessageResponse>(
    'mailMessage',
    { account, thread, message, purpose: 'compose' },
    null,
    signal,
  );

export const readNylasInlineImage = (
  account: string,
  thread: string,
  message: string,
  cid: string,
  signal?: AbortSignal,
  purpose?: 'forward',
): Promise<unknown> =>
  request<unknown>(
    'mailInlineImage',
    { account, thread, message, cid, ...(purpose ? { purpose } : {}) },
    null,
    signal,
  );

export async function readNylasRawMessage(
  account: string,
  thread: string,
  message: string,
  signal?: AbortSignal,
): Promise<MailRawMessageResult> {
  const { response } = await requestApi('mailRawMessage', {
    query: { account, thread, message },
    signal,
  });
  if (response.status === 413) throw new Error('原文超过下载上限，请从原邮箱下载。');
  if (!response.ok) throw new Error('无法读取此邮件的原始 MIME，请从原邮箱查看。');
  const kind = response.headers.get('X-GetRich-Mail-Source');
  if (
    (kind !== 'message' && kind !== 'mime') ||
    response.headers.get('Content-Type')?.split(';')[0] !== 'application/octet-stream'
  )
    throw new Error('邮件原文格式无效。');
  return { kind, blob: await response.blob() };
}

export const nylasPdfPreviewHref = (
  account: string,
  thread: string,
  message: string,
  attachment: string,
) => binaryApiHref('mailAttachment', { account, thread, message, attachment, preview: 'pdf' });

export async function readNylasPdfPreview(
  account: string,
  thread: string,
  message: string,
  attachment: string,
  signal: AbortSignal,
): Promise<Blob> {
  const { response } = await requestApi('mailAttachment', {
    query: { account, thread, message, attachment, preview: 'pdf' },
    signal,
  });
  if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'application/pdf') {
    throw new Error('无法预览此 PDF，请下载附件后查看。');
  }
  const blob = await response.blob();
  if ((await blob.slice(0, 5).text()) !== '%PDF-') throw new Error('PDF 附件格式无法验证。');
  return blob;
}

export async function readNylasAttachment(
  account: string,
  thread: string,
  message: string,
  attachment: string,
  signal?: AbortSignal,
  maxBytes?: number,
): Promise<Blob> {
  const { response, data } = await requestApi<NylasErrorPayload>('mailAttachment', {
    query: {
      account,
      thread,
      message,
      attachment,
      ...(maxBytes === undefined ? {} : { maxBytes: String(maxBytes) }),
    },
    signal,
  });
  if (!response.ok) {
    const { error } = data ?? {};
    throw new Error(
      error === 'mail_size_limit' || response.status === 413
        ? '附件超过当前下载上限，请从原邮箱下载。'
        : '暂时无法下载附件，请确认原邮件和邮箱授权仍可用。',
    );
  }
  if (maxBytes === undefined) return response.blob();
  const sizeError = '该附件超过当前操作的大小上限。';
  const declaredSize = response.headers.get('Content-Length');
  if (declaredSize && Number(declaredSize) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error(sizeError);
  }
  if (!response.body) return new Blob();
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(sizeError);
      chunks.push(new Uint8Array(value));
    }
  } catch (cause) {
    void reader.cancel().catch(() => {});
    throw cause;
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks);
}

export const updateNylasUnread = (
  account: string,
  thread: string,
  unread: boolean,
  message?: string,
): Promise<MailUnreadResponse> =>
  request<MailUnreadResponse>(
    'mailUnread',
    { account },
    { thread, unread, ...(message ? { message } : {}) },
  );

export type MailSendQueuedResponse = import('@/generated/api').MailSentResponse;

export const updateNylasStar = (account: string, thread: string, starred: boolean) =>
  requestGeneratedOperation('mailStar', { query: { account }, body: { thread, starred } });

export type MailSendStatusResult = import('@/generated/api').MailSendStatusResponse;

export type MailSendCancelResult = import('@/generated/api').MailSendCancelResponse;
export type MailSendHistory = import('@/generated/api').MailSendHistoryResponse;

export const sendNylasMessage = (
  account: string,
  payload: Record<string, unknown>,
): Promise<MailSendQueuedResponse> =>
  request<MailSendQueuedResponse>('mailSend', { account }, payload);

export const readNylasSendStatus = (
  jobId: string,
  signal?: AbortSignal,
): Promise<MailSendStatusResult> =>
  request<MailSendStatusResult>('mailSendStatus', { jobId }, undefined, signal);

export const cancelNylasSend = (jobId: string): Promise<MailSendCancelResult> =>
  request<MailSendCancelResult>('mailSendCancel', { jobId });

export const releaseNylasSend = (account: string, requestKey: string) =>
  requestGeneratedOperation('mailSendRelease', { path: { jobId: requestKey }, body: { account } });

export const readNylasSendHistory = (
  account: string,
  signal?: AbortSignal,
): Promise<MailSendHistory> =>
  request<MailSendHistory>(
    'mailSendHistory',
    { account, includeThreadRefs: 'true' },
    undefined,
    signal,
  );

export const checkNylasMailboxConnection = (
  account: string,
  signal?: AbortSignal,
): Promise<MailConnectionCheckResponse> =>
  request<MailConnectionCheckResponse>('mailConnectionCheck', { account }, null, signal);

export const readNylasMailboxConnectionDetails = (
  account: string,
  signal?: AbortSignal,
): Promise<MailConnectionDetailsResponse> =>
  request<MailConnectionDetailsResponse>('mailConnectionDetails', { account }, null, signal);

export const testNylasMailboxConnection = (
  account: string,
  signal?: AbortSignal,
): Promise<MailConnectionTestResponse> =>
  request<MailConnectionTestResponse>('mailConnectionTest', { account }, null, signal);

export const readNylasMailboxWebhook = (
  account: string,
  signal?: AbortSignal,
): Promise<MailWebhookStatusResponse> =>
  request<MailWebhookStatusResponse>('mailWebhookStatus', { account }, null, signal);

export const disconnectNylasMailbox = async (
  account: string,
  confirmEmail: string,
): Promise<MailDisconnectedResponse> => {
  const result = await updateAccountDirectory<MailDisconnectedResponse>(
    'mailDisconnect',
    { account },
    { confirmEmail },
  );
  if (result.disconnected) {
    const accountKey = queryKeys.mail.account(account);
    void appQueryClient.cancelQueries({ queryKey: accountKey });
    appQueryClient.removeQueries({ queryKey: accountKey });
    const scopeKey = getActiveCacheScopeKey();
    if (scopeKey) {
      void removePersistentIdbAccountEntries(scopeKey, account);
    }
    broadcastQueryInvalidation(accountKey);
  }
  return result;
};

export async function authorizeNylasMailbox(
  region: NylasRegion,
  returnTo?: string,
  provider?: NylasAuthProvider,
  reauthorizeEmail?: string,
): Promise<void> {
  const { url } = await request<NylasAuthorizeResponse>('nylasAuthorize', undefined, {
    ...(returnTo ? { returnTo } : {}),
    ...(provider ? { provider } : {}),
    ...(reauthorizeEmail ? { reauthorizeEmail } : {}),
  });
  const target = new URL(url);
  const origins: Record<NylasRegion, string> = {
    us: 'https://api.us.nylas.com',
    eu: 'https://api.eu.nylas.com',
  };
  if (
    target.origin !== origins[region] ||
    target.pathname !== '/v3/connect/auth' ||
    target.username ||
    target.password
  ) {
    throw new Error('授权地址无效。');
  }
  window.location.assign(target.href);
}

export const listProviderMailDrafts = (account: string, cursor?: string, signal?: AbortSignal) =>
  requestGeneratedOperation('listNylasMailDrafts', { query: { account, cursor }, signal });

export const saveProviderMailDraft = (
  account: string,
  body: import('@/generated/api/types.gen').MailDraftWrite,
) => requestGeneratedOperation('saveNylasMailDraft', { query: { account }, body });

export const discardProviderMailDraft = (
  account: string,
  body: import('@/generated/api/types.gen').MailDraftDiscard,
) => requestGeneratedOperation('discardNylasMailDraft', { query: { account }, body });

export const readProviderMailDraftVersion = (account: string, id: string, signal?: AbortSignal) =>
  requestGeneratedOperation('readNylasMailDraftVersion', { query: { account, id }, signal });
