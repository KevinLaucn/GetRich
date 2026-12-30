import { registerSessionRuntimeReset } from '../../lib/session-runtime-reset.ts';
import {
  desktopPlatform,
  getActiveDesktopServer,
  isDesktopRuntime,
  withDesktopCache,
} from '../../lib/platform/index.ts';
import {
  requestAccountOperation,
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
  type MailNotificationPreviewResponse,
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
} from '../http-client.ts';
import { usesWebAccountApi } from '../auth/account-session.ts';
import { binaryApiHref } from '../http-client.ts';
import type { MailSenderDefaults, MailSenderDefaultsPatch } from '../http-client.ts';

import { mailSendRejectionReason } from '../../lib/mail-send-presentation.ts';
import { removeMailSentReceipts } from '../../lib/mail-receipt-journal.ts';
import { retryAfterSeconds, retryMailRead } from './mail-retry.ts';
import {
  appQueryClient,
  broadcastQueryInvalidation,
  getActiveCacheScopeKey,
  getMemoryCacheScope,
  subscribeCacheScope,
  queryKeys,
  removePersistentIdbAccountEntries,
} from '../../lib/query-client.ts';

export interface MailRequestError extends Error {
  code: string;
  status?: number;
  retryAfter?: number;
}

interface MailErrorPayload {
  error?: string;
  retryAfter?: number;
}

interface AccountDirectorySlot {
  scope: string;
  controller: AbortController;
  expiresAt: number;
  startedAt: number;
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
  provider_auth: 'Gmail 拒绝了凭据。请重新授权邮箱或检查 Google Cloud 配置。',
  provider_configuration_invalid: 'Google Cloud 应用凭据配置有误，请检查 Gmail 集成设置。',
  mail_mutation_pending: '邮件操作已受理，等待同步。',
  mail_mutation_partial: '部分邮件操作尚未完成，请核对同步后的状态。',
  mail_mutation_busy: '该会话存在尚未同步的同类操作，请稍后重试。',
  provider_request_rejected: '邮箱服务商拒绝了请求，请核对状态后重试。',
  provider_limit: 'Gmail API 限流，请稍后再试。',
  application_mismatch: '测试的应用和已保存的应用不同，原配置没有更改。',
  callback_unavailable: '回调地址尚未生效，请检查 Google Cloud OAuth 重定向 URI。',
  missing_configuration: '邮箱服务尚未完成服务端配置。',
  stale_test: '测试已过期，请重新测试。',
  busy: '有操作正在进行，请稍后重试。',
  mail_not_connected: '没有已授权的邮箱，请先添加邮箱。',
  mail_inbox_unavailable: '未识别到该邮箱的收件箱。',
  mail_folder_unavailable: '邮箱服务商没有提供独立的此类标签/文件夹。',
  mail_cursor_expired: '这个列表已过期，请刷新收件箱后重试。',
  provider_not_found: '找不到这封邮件或该邮箱已断开。',
  mail_body_changed: '这封邮件的同步状态已变化，请重新打开。',
  invalid_mail_input: '请检查收件人格式、主题和附件。',
  mail_confirmation_mismatch: '请输入当前邮箱的完整地址。',
  login_required: '登录已失效，请重新登录后重试。',
  mail_size_limit: '邮件和附件超过当前可发送的大小。请减少附件。',
  staged_attachment_removed: '附件已被移除，请重新添加后再发送。',
  staged_attachment_preparation_changed: '附件准备已被另一次编辑替换，请重新确认草稿后再发送。',
  mail_reply_unavailable: '邮箱服务未返回原邮件的回复标识，无法在线程中回复。',
  mail_recipient_visibility_conflict: '同一邮箱同时出现在公开收件人与密送中，请确认可见范围后再发送。',
  mail_send_alias_unverified: '此发件别名未验证，请选择已验证的别名或使用主邮箱。',
  mail_send_alias_lookup_failed: '暂时无法核实发件别名，请稍后重试。',
  mail_send_expired: '发送确认已过期。请先查看已发送，避免重复发送。',
  mail_draft_send_active: '这封草稿已经有一笔发送，请查看发送记录。',
  mail_draft_conflict: '邮箱里的草稿已更改。请刷新草稿后再操作。',
  mail_draft_not_found: '邮箱里的草稿已不存在，邮件未发送。请核实本地草稿。',
  identity_changed_reauth_required: '发件邮箱授权已变更，邮件未发送。请核实草稿后重新提交。',
  mail_draft_check_unavailable: '未能核对邮箱草稿，邮件未进入发送队列。请稍后重试。',
  mail_send_intent_released: '原发送申请已取消，邮件未重新提交。',
  mail_tracking_unavailable: '邮件跟踪暂不可用，邮件未发送。',
  integration_disabled: '邮件服务当前已停用，请在「设置 → 集成 → 服务连接」重新启用 Gmail。',
  provider_unavailable: '邮箱服务商暂时不可达，请稍后重试。',
  request_not_allowed: '当前请求来源未被服务端允许，请检查服务端配置。',
  database_unavailable: '服务端数据库暂不可用，请稍后重试。',
};

export function canUseMailEndpoint(): boolean {
  if (isDesktopRuntime()) return true;
  if (!window.isSecureContext) return false;
  if (['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) return true;
  return usesWebAccountApi && window.location.protocol === 'https:';
}

async function requestOnce<T>(
  id: ApiRouteId,
  query?: Record<string, string>,
  payload?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const { response, data } = await requestApi<T & MailErrorPayload>(id, {
    query,
    payload: payload ?? undefined,
    signal,
  }).catch((error: unknown) => {
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined;
    if (code && code !== 'invalid_response')
      throw Object.assign(new Error((id === 'mailSend' ? mailSendRejectionReason(code) : undefined) ?? errorText[code] ?? '请求格式不正确。'), {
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
      (id === 'mailSend' ? mailSendRejectionReason(errCode) : undefined) ??
      (errCode ? errorText[errCode] : undefined) ??
        (errCode ? `连接暂未完成（${errCode}），请稍后重试。` : '连接暂未完成，请稍后重试。'),
    ) as MailRequestError;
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

// Only the account directory is shared. Paging, unread counts and sync have separate lifecycles.
let accountDirectory: AccountDirectorySlot | undefined;
export function invalidateMailAccountDirectory(): void {
  const previous = accountDirectory;
  accountDirectory = undefined;
  previous?.controller.abort();
}

registerSessionRuntimeReset('mailDirectory', invalidateMailAccountDirectory);

export function readMailAccounts(
  signal?: AbortSignal,
  options?: { fresh?: boolean; onVerified?: (directory: MailAccountsResponse, startedAt: number, isCurrent: () => boolean) => void },
): Promise<MailAccountsResponse> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const scope = getMemoryCacheScope();
  if (accountDirectory && accountDirectory.scope !== scope) invalidateMailAccountDirectory();
  // Local destructive reconciliation must not consume a completed 3-second
  // cache hit. Concurrent actual directory fetches still share the request.
  if (options?.fresh && accountDirectory && !accountDirectory.pending) invalidateMailAccountDirectory();
  if (!accountDirectory || accountDirectory.expiresAt <= Date.now()) {
    const controller = new AbortController();
    const slot: AccountDirectorySlot = {
      scope, controller,
      expiresAt: Infinity,
      startedAt: Date.now(),
      consumers: 0,
      pending: true,
    };
    accountDirectory = slot;
    // Gmail returns authorization lifecycle fields. Use the generated
    // OpenAPI response rather than the pre-Gmail strict legacy validator.
    slot.promise = retryMailRead(
      () => requestGeneratedOperation('mailAccounts', { signal: controller.signal }),
      controller.signal,
    )
      .then((value) => {
        controller.signal.throwIfAborted();
        if (scope !== getMemoryCacheScope()) throw new DOMException('Mailbox session changed', 'AbortError');
        slot.expiresAt = Date.now() + 3000;
        return value;
      })
      .finally(() => {
        slot.pending = false;
        if (accountDirectory === slot && slot.expiresAt === Infinity) accountDirectory = undefined;
      });
  }
  const slot = accountDirectory;
  const isNetworkFetch = slot.pending;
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
          if (scope !== getMemoryCacheScope() || slot.controller.signal.aborted) reject(new DOMException('Mailbox session changed', 'AbortError'));
          else {
            const current = () => accountDirectory === slot && !slot.controller.signal.aborted && scope === getMemoryCacheScope();
            if (isNetworkFetch && current()) options?.onVerified?.(value, slot.startedAt, current);
            resolve(value);
          }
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

// The Gmail status DTO carries native cursor, revision and receipt fields.
// Use its generated contract for both reads and explicit sync actions, rather
// than the old strict response validator which rejects a successful
// Gmail resync after the server has already accepted the request.
async function requestSyncAction(
  id: 'mailSyncRetry' | 'mailResync',
  account: string,
  signal?: AbortSignal,
): Promise<MailSyncStatus> {
  try {
    return await requestGeneratedOperation(id, { query: { account }, body: {}, signal });
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && errorText[error.code]) {
      error.message = errorText[error.code];
    }
    throw error;
  }
}

export const readMailSync = (account: string, signal?: AbortSignal): Promise<MailSyncStatus> =>
  retryMailRead(() => requestGeneratedOperation('mailSync', { query: { account }, signal }), signal);

/** The common HTTP adapter validates the generated Rust/OpenAPI operation;
 * map individual outcomes to settled reads so one disconnected account cannot
 * reject other mailboxes that share a status request. */
export async function readMailSyncBatch(accounts: readonly string[], signal?: AbortSignal) {
  const result = await requestGeneratedOperation('mailSyncBatch', {
    query: { accounts: accounts.join(',') }, signal,
  });
  const byAccount = new Map<string, PromiseSettledResult<MailSyncStatus>>();
  for (const item of result.items) {
    if (!accounts.includes(item.account) || byAccount.has(item.account)) {
      throw new Error('Invalid mailbox status batch.');
    }
    byAccount.set(item.account, item.outcome === 'ok'
      ? { status: 'fulfilled', value: item.status }
      : { status: 'rejected', reason: Object.assign(new Error('Mailbox status unavailable.'), { code: item.error, status: 409 }) });
  }
  return byAccount;
}

export const retryMailSync = (
  account: string,
  signal?: AbortSignal,
): Promise<MailSyncStatus> => requestSyncAction('mailSyncRetry', account, signal);

export const resyncMail = (account: string, signal?: AbortSignal): Promise<MailSyncStatus> =>
  requestSyncAction('mailResync', account, signal);

export const readMailHealthSummary = (
  signal?: AbortSignal,
): Promise<MailHealthSummaryResponse> =>
  request<MailHealthSummaryResponse>('mailHealthSummary', {}, null, signal);

export const readMailContactPicture = (
  account: string,
  email: string,
  signal?: AbortSignal,
): Promise<MailContactPictureResponse> =>
  request<MailContactPictureResponse>('mailContactPicture', { account, email }, null, signal);

export const setMailSenderDefaults = (
  account: string,
  defaults: MailSenderDefaultsPatch,
): Promise<MailSenderDefaults> =>
  updateAccountDirectory<MailSenderDefaults>('mailSenderDefaults', { account }, defaults);

export const archiveMailThread = (
  account: string,
  thread: string,
  restore = false,
): Promise<MailArchivedResponse> =>
  friendlyMutationRequest(requestGeneratedOperation('mailArchive', { query: { account }, body: { thread, ...(restore ? { restore: true } : {}) } }));

export const spamMailThread = (account: string, thread: string): Promise<MailSpammedResponse> =>
  friendlyMutationRequest(requestGeneratedOperation('mailSpam', { query: { account, async: true }, body: { thread } }));

export const trashMailThread = (
  account: string,
  thread: string,
  restore = false,
): Promise<MailTrashResponse> =>
  friendlyMutationRequest(requestGeneratedOperation('mailTrash', {
    query: { account, async: true },
    body: {
      thread,
      ...(restore ? { restore: true } : {}),
    },
  }));

export const readMailboxAliases = (
  account: string,
  signal?: AbortSignal,
): Promise<MailAliasesResponse> =>
  request<MailAliasesResponse>('mailAliases', { account }, null, signal);

export const setMailboxSignature = (
  account: string,
  signatureHtml: string,
): Promise<MailSignatureResponse> =>
  updateAccountDirectory<MailSignatureResponse>('mailSignature', { account }, { signatureHtml });

export const resolveMailThreadRoute = (
  thread: string,
  signal?: AbortSignal,
): Promise<MailThreadRouteResponse> =>
  request<MailThreadRouteResponse>('mailThreadRoute', { thread }, null, signal);

export const readMailUnreadCount = (
  account: string,
  signal?: AbortSignal,
): Promise<MailUnreadCountResponse> =>
  request<MailUnreadCountResponse>('mailUnreadCount', { account }, null, signal);

export const readMailNotificationPreview = (
  account: string,
  signal?: AbortSignal,
): Promise<MailNotificationPreviewResponse> =>
  request<MailNotificationPreviewResponse>('mailNotificationPreview', { account }, null, signal);

export const readMailCounts = (
  account: string,
  signal?: AbortSignal,
): Promise<MailSidebarCountsResponse> =>
  request<MailSidebarCountsResponse>('mailSidebarCounts', { account }, null, signal);

export const normalizeMailSearch = (value: string) => value.trim();

export const mailSearchInputError = (value: string): string | null =>
  new TextEncoder().encode(value).length > 200
    ? '搜索词太长，请缩短后重试'
    : /\p{Cc}/u.test(value) ? '搜索词包含无效字符' : null;

export const readMailTracking = (account: string, refs: string[], signal: AbortSignal) =>
  requestGeneratedOperation('mailTracking', { query: { account, refs: refs.join(',') }, signal });

export const readMailInbox = (
  account: string,
  cursor?: string | null,
  signal?: AbortSignal,
  view: MailView = 'inbox',
  search = '',
): Promise<unknown> => {
  const term = normalizeMailSearch(search);
  if (term) {
    // SQLite and desktop response snapshots do not index the server search.
    // Never return an ordinary first page as a successful historical search.
    return retryMailRead(() => readAuthoritativeMailInbox(account, view, cursor, signal, term), signal);
  }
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

export const readMailThread = (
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
  // A fallback cache entry can contain the previous server's "archive" source.
  // It does not prove that the current thread has no older messages.
  let receivedFromServer = false;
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
      ).then((page) => {
        receivedFromServer = true;
        return page;
      }),
  }).then((page) => receivedFromServer || page.source === 'sqlite'
    ? page
    : { ...page, source: 'desktop-cache' });
};

export const readMailConversationMeta = (
  account: string,
  target: string,
  signal?: AbortSignal,
): Promise<MailConversationMeta> =>
  retryMailRead(
    () => requestGeneratedOperation('mailConversationMeta', { query: { account, target }, signal }),
    signal,
  );

export const searchMailConversations = (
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

export const mergeMailConversations = (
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

export const unlinkMailThread = (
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

export const splitMailConversation = (
  account: string,
  conversationId: string,
): Promise<MailConversationSplitResponse> =>
  requestGeneratedOperation('mailConversationSplit', {
    body: {
      account,
      conversationId,
    },
  });

export const renameMailConversation = (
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

export const readMailMessage = (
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
export const readMailComposeOriginal = (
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

export const readMailInlineImage = (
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

export async function readMailRawMessage(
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

export const mailPdfPreviewHref = (
  account: string,
  thread: string,
  message: string,
  attachment: string,
) => binaryApiHref('mailAttachment', { account, thread, message, attachment, preview: 'pdf' });

export async function readMailPdfPreview(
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

export async function readMailAttachmentWithVariant(
  account: string,
  thread: string,
  message: string,
  attachment: string,
  signal?: AbortSignal,
  maxBytes?: number,
  preview?: 'pdf' | 'thumb',
  derivedOnly = false,
): Promise<{ blob: Blob; originalFallback: boolean }> {
  const { response, data } = await requestApi<MailErrorPayload>('mailAttachment', {
    query: {
      account,
      thread,
      message,
      attachment,
      ...(maxBytes === undefined ? {} : { maxBytes: String(maxBytes) }),
      ...(preview === undefined ? {} : { preview }),
    },
    signal,
  });
  if (!derivedOnly && preview === 'thumb' && (response.status === 400 || response.status === 415)) {
    signal?.throwIfAborted();
    const original = await readMailAttachmentWithVariant(account, thread, message, attachment, signal, maxBytes);
    return { ...original, originalFallback: true };
  }
  if (!response.ok) {
    const { error } = data ?? {};
    throw Object.assign(new Error(
      error === 'mail_size_limit' || response.status === 413
        ? '附件超过当前下载上限，请从原邮箱下载。'
        : '暂时无法下载附件，请确认原邮件和邮箱授权仍可用。',
    ), { status: response.status, code: error });
  }
  const originalFallback = response.headers.get('x-getrich-mail-variant') === 'original-fallback';
  if (!preview && response.headers.get('x-getrich-mail-variant') === 'thumbnail') {
    void response.body?.cancel().catch(() => {});
    throw new Error('未能获取附件原件，请重试。');
  }
  if (derivedOnly && (
    response.headers.get('x-getrich-mail-variant') !== 'thumbnail' ||
    response.headers.get('Content-Type')?.split(';')[0] !== 'image/webp'
  )) {
    void response.body?.cancel().catch(() => {});
    throw new Error('该附件没有可用的缩略图。');
  }
  const responseLimit = derivedOnly ? 512 * 1024 : maxBytes;
  if (responseLimit === undefined) return { blob: await response.blob(), originalFallback };
  const sizeError = '该附件超过当前操作的大小上限。';
  const declaredSize = response.headers.get('Content-Length');
  if (declaredSize && Number(declaredSize) > responseLimit) {
    void response.body?.cancel().catch(() => {});
    throw new Error(sizeError);
  }
  if (!response.body) return { blob: new Blob(), originalFallback };
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > responseLimit) throw new Error(sizeError);
      chunks.push(new Uint8Array(value));
    }
  } catch (cause) {
    void reader.cancel().catch(() => {});
    throw cause;
  } finally {
    reader.releaseLock();
  }
  return { blob: new Blob(chunks, { type: response.headers.get('Content-Type')?.split(';')[0] || 'application/octet-stream' }), originalFallback };
}

export async function readMailAttachment(
  account: string,
  thread: string,
  message: string,
  attachment: string,
  signal?: AbortSignal,
  maxBytes?: number,
  preview?: 'pdf' | 'thumb',
): Promise<Blob> {
  const { blob } = await readMailAttachmentWithVariant(
    account,
    thread,
    message,
    attachment,
    signal,
    maxBytes,
    preview,
  );
  return blob;
}

/** Legacy servers return the SPA API fallback's exact not_found error.
 * A resource/provider 404, authorization failure, or malformed response is
 * never evidence that staging is absent. Call only for staging operations. */
export function isMailStagingUnavailable(error: unknown): boolean {
  const failure = error as { status?: number; code?: string } | undefined;
  return failure?.status === 405 || failure?.status === 501 ||
    (failure?.status === 404 && failure.code === 'not_found');
}

export interface StagedDraftAttachmentMeta {
  id: string;
  filename: string;
  contentType: string;
  contentId?: string | null;
  byteSize: number;
  sha256: string;
  authGeneration: number;
}

export async function uploadMailDraftAttachment(
  account: string,
  draftLocalId: string,
  file: Blob,
  filename: string,
  options?: {
    contentType?: string;
    contentId?: string;
    sha256?: string;
    clientUploadKey?: string;
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
  },
): Promise<StagedDraftAttachmentMeta> {
  const { uploadBinaryApi } = await import('@/services/http-client');
  const query: Record<string, string> = {
    account,
    draftLocalId,
    filename,
  };
  if (options?.contentType) query.contentType = options.contentType;
  if (options?.contentId) query.contentId = options.contentId;
  if (options?.sha256) query.sha256 = options.sha256;
  if (options?.clientUploadKey) query.clientUploadKey = options.clientUploadKey;
  return uploadBinaryApi<StagedDraftAttachmentMeta>(
    'mailDraftAttachmentUpload',
    query,
    file,
    {
      contentType: options?.contentType || file.type || 'application/octet-stream',
      signal: options?.signal,
      onProgress: options?.onProgress,
    },
  );
}

export async function stageMailDraftAttachmentFromMessage(
  body: {
    account: string;
    draftLocalId: string;
    thread: string;
    message: string;
    partType: 'attachment' | 'cid';
    partId: string;
    clientUploadKey?: string;
  },
  signal?: AbortSignal,
): Promise<StagedDraftAttachmentMeta> {
  return request<StagedDraftAttachmentMeta>(
    'mailDraftAttachmentStageFromMessage',
    undefined,
    body,
    signal,
  );
}

export async function listMailDraftAttachments(
  account: string,
  draftLocalId: string,
  signal?: AbortSignal,
): Promise<StagedDraftAttachmentMeta[]> {
  const res = await request<{ attachments: StagedDraftAttachmentMeta[] }>(
    'mailDraftAttachmentList',
    { account, draftLocalId },
    null,
    signal,
  );
  return res.attachments ?? [];
}

export async function deleteMailDraftAttachment(
  account: string,
  draftLocalId: string,
  attachmentId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await request<{ deleted: boolean }>(
    'mailDraftAttachmentDelete',
    { account, draftLocalId, attachmentId },
    null,
    signal,
  );
  return Boolean(res.deleted);
}

/** Revoke a user-removed file selection even when its upload has no response ID yet. */
export async function revokeMailDraftAttachmentKey(
  account: string,
  draftLocalId: string,
  clientUploadKey: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await request<{ deleted: boolean }>(
    'mailDraftAttachmentDelete',
    { account, draftLocalId, clientUploadKey },
    null,
    signal,
  );
  return Boolean(res.deleted);
}

/** Fence disposable CID/forward preparation attempts; never touches selected files or bound jobs. */
export async function prepareMailDraftAttachments(
  account: string,
  draftLocalId: string,
  prepareKey: string,
  finishPreparation = false,
): Promise<boolean> {
  const res = await requestOnce<{ deleted: boolean }>(
    'mailDraftAttachmentDelete',
    { account, draftLocalId, prepareKey, finishPreparation: String(finishPreparation) },
    null,
  );
  return Boolean(res.deleted);
}

export async function discardMailDraftAttachments(
  account: string,
  draftLocalId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await request<{ deleted: boolean }>(
    'mailDraftAttachmentDelete',
    { account, draftLocalId },
    null,
    signal,
  );
  return Boolean(res.deleted);
}

export const updateMailUnread = (
  account: string,
  thread: string,
  unread: boolean,
  message?: string,
): Promise<MailUnreadResponse> =>
  friendlyMutationRequest(requestGeneratedOperation('mailUnread', {
    query: { account, async: true },
    body: { thread, unread, ...(message ? { message } : {}) },
  }));

export type MailSendQueuedResponse = import('@/generated/api').MailSentResponse;

export const updateMailStar = (account: string, thread: string, starred: boolean) =>
  friendlyMutationRequest(requestGeneratedOperation('mailStar', { query: { account, async: true }, body: { thread, starred } }));

export const readMailMutationStatus = (account: string, jobId: string, signal?: AbortSignal) =>
  requestGeneratedOperation('mailMutationStatus', { query: { account, jobId }, signal });

export function mailMutationError(code: string, status?: number): MailRequestError {
  return Object.assign(new Error(errorText[code] ?? `邮件操作未完成（${code}）。`), { code, status });
}

async function friendlyMutationRequest<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    const { code, status } = (error as { code?: string; status?: number } | null) ?? {};
    if (code === 'connection_request_failed' && status === 400) {
      // A rolling older server might reject the new opt-in query. The generic
      // transport response cannot prove exactly where it failed; never retry
      // a mutation with a changed protocol simply on a generic HTTP 400.
      throw Object.assign(new Error('邮件操作请求未通过，若服务端仍为旧版请先升级。'), { code, status });
    }
    if (code) throw mailMutationError(code, status);
    throw error;
  }
}

// The POST receipt is admission, not success. Poll only the durable job; a
// temporary status read failure must never resubmit the mailbox operation.
export async function awaitMailMutation<T extends object>(
  account: string, receipt: T, expectedScope = getMemoryCacheScope(),
): Promise<T> {
  const jobId = 'mutationId' in receipt && typeof receipt.mutationId === 'string' ? receipt.mutationId : null;
  if (!jobId) return receipt;
  const controller = new AbortController();
  const checkScope = () => {
    if (expectedScope !== getMemoryCacheScope()) controller.abort();
  };
  const unsubscribe = subscribeCacheScope(checkScope);
  const { signal } = controller;
  const delay = (ms: number) => new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    let wait = 350;
    for (;;) {
      checkScope();
      signal.throwIfAborted();
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        let status: Awaited<ReturnType<typeof readMailMutationStatus>> | undefined;
        try {
          status = await readMailMutationStatus(account, jobId, signal);
        } catch (error) {
          signal.throwIfAborted();
          const http = (error as { status?: number } | null)?.status;
          // A missing/revoked receipt isn't proof of success or rollback.
          if ((error as { code?: string } | null)?.code === 'invalid_response' ||
              (http && http >= 400 && http < 500 && http !== 408 && http !== 429)) {
            throw mailMutationError('mail_mutation_pending', http);
          }
        }
        checkScope();
        signal.throwIfAborted();
        if (status?.state === 'succeeded') return receipt;
        if (status?.state === 'failed') {
          throw Object.assign(mailMutationError(status.errorCode || 'mail_mutation_partial'), { mutationTerminal: true });
        }
      }
      await delay(wait);
      wait = Math.min(wait * 2, 10_000);
    }
  } finally {
    unsubscribe();
  }
}

/** Status reconciliation must use the server; a desktop offline snapshot is
 * not evidence that a pending provider mutation completed. */
export const readAuthoritativeMailInbox = (account: string, view: MailView, cursor?: string | null, signal?: AbortSignal, search = '') => {
  const term = normalizeMailSearch(search);
  return requestGeneratedOperation('mailInbox', {
    query: { account, view, ...(cursor ? { cursor } : {}), ...(term ? { search: term } : {}) }, signal,
  });
};

export type MailSendStatusResult = import('@/generated/api').MailSendStatusResponse;

export type MailSendCancelResult = import('@/generated/api').MailSendCancelResponse;
export type MailSendHistory = import('@/generated/api').MailSendHistoryResponse;

export const sendMailMessage = (
  account: string,
  payload: Record<string, unknown>,
): Promise<MailSendQueuedResponse> =>
  request<MailSendQueuedResponse>('mailSend', { account }, payload);

export const readMailSendStatus = (
  jobId: string,
  signal?: AbortSignal,
): Promise<MailSendStatusResult> =>
  request<MailSendStatusResult>('mailSendStatus', { jobId }, undefined, signal);

export const cancelMailSend = (jobId: string): Promise<MailSendCancelResult> =>
  request<MailSendCancelResult>('mailSendCancel', { jobId });

export const releaseMailSend = (account: string, requestKey: string) =>
  requestGeneratedOperation('mailSendRelease', { path: { jobId: requestKey }, body: { account } });

export const readMailSendHistory = (
  account: string,
  signal?: AbortSignal,
): Promise<MailSendHistory> =>
  request<MailSendHistory>(
    'mailSendHistory',
    { account, includeThreadRefs: 'true' },
    undefined,
    signal,
  );

export const checkMailboxConnection = (
  account: string,
  signal?: AbortSignal,
): Promise<MailConnectionCheckResponse> =>
  request<MailConnectionCheckResponse>('mailConnectionCheck', { account }, null, signal);

export const readMailboxConnectionDetails = (
  account: string,
  signal?: AbortSignal,
): Promise<MailConnectionDetailsResponse> =>
  request<MailConnectionDetailsResponse>('mailConnectionDetails', { account }, null, signal);

export const testMailboxConnection = (
  account: string,
  signal?: AbortSignal,
): Promise<MailConnectionTestResponse> =>
  request<MailConnectionTestResponse>('mailConnectionTest', { account }, null, signal);

export const readMailboxWebhook = (
  account: string,
  signal?: AbortSignal,
): Promise<MailWebhookStatusResponse> =>
  request<MailWebhookStatusResponse>('mailWebhookStatus', { account }, null, signal);

export const disconnectMailbox = async (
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
      removeMailSentReceipts([], scopeKey, account);
    }
    broadcastQueryInvalidation(accountKey);
  }
  return result;
};

export async function authorizeGmailMailbox(
  returnTo?: string,
  reauthorizeEmail?: string,
): Promise<'browser_settings' | 'navigated'> {
  if (isDesktopRuntime()) {
    // The external system browser cannot use the desktop's private session
    // cookie jar. Begin the OAuth transaction in the browser that will finish it.
    const server = getActiveDesktopServer();
    if (!server) throw new Error('未连接到搞钱办服务器。');
    await desktopPlatform.openExternalUrl(new URL('/app/settings/mail', server).href);
    return 'browser_settings';
  }
  const { url } = await requestGeneratedOperation('authorizeGmail', {
    body: {
      ...(returnTo ? { returnTo } : {}),
      ...(reauthorizeEmail ? { reauthorizeEmail } : {}),
    },
  });
  const target = new URL(url);
  if (
    target.protocol !== 'https:' &&
    !['localhost', '127.0.0.1'].includes(target.hostname)
  ) {
    throw new Error('授权地址无效。');
  }
  window.location.assign(target.href);
  return 'navigated';
}

export const readGmailConfig = (signal?: AbortSignal) =>
  requestGeneratedOperation('getGmailIntegration', { signal });

export const saveGmailConfig = (
  body: import('@/generated/api/types.gen').IntegrationGmailUpdateRequestWritable,
) => requestGeneratedOperation('putGmailIntegration', { body });

export const testGmailConfig = (
  body: import('@/generated/api/types.gen').IntegrationGmailTestRequestWritable,
) => requestGeneratedOperation('testGmailIntegration', { body });
