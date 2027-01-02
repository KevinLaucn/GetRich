import { useEffect, useRef, useState, type RefObject } from 'react';
import { getActiveCacheScopeKey, getCacheSessionGeneration } from '@/lib/query-client';
import { chatCapabilities } from '@/services/chat/capabilities';
import { type ChatInteraction, type ChatUnresolvedSendIntent, type ChatSendIntentResolution } from '@/services/http-client';
import { inspectConnectionSendIntent, markConnectionRead, resolveConnectionSendIntent, sendChatReply, uploadChatAttachment } from '@/services/chat';
import { refreshChatConnection } from '@/services/chat/cache';
import {
  connectionIdentity, connectionPrecondition, socialReplyFailure, type SocialInboxState,
  type WorkspaceChatConversation, type useSocialInboxMessages,
} from '@/hooks/useSocialInbox';
import {
  chatReplyAttemptStorageKey,
  chatReplyFingerprint,
  loadChatReplyLedger,
  saveChatReplyLedger,
  type ChatReplyAttempt,
} from './chat-reply-attempt';

type History = ReturnType<typeof useSocialInboxMessages>;

interface ChatActions {
  id: string;
  liveRow?: WorkspaceChatConversation;
  inbox?: SocialInboxState;
  history: History;
  draftKey: string;
  interaction?: ChatInteraction;
  attachment?: import('./chat-attachments').ChatAttachmentEntry;
  value: string;
  setFileNotice: (id: string, message: string) => void;
  clearDraft: () => void;
}

export function useChatSend({
  id, liveRow, inbox, history, draftKey, value, attachment, interaction, setFileNotice, clearDraft,
}: ChatActions) {
  const staged = useRef<{ fileId: string; scope: string; key: string; media: Awaited<ReturnType<typeof uploadChatAttachment>> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [resolutionCandidate, setResolutionCandidate] = useState<{
    interaction?: ChatInteraction;
    fileId?: string; attachmentSha?: string; fingerprint: string;
    draftKey: string; text: string; intent?: ChatUnresolvedSendIntent;
    localAttempt?: { requestId: string; legacyStorageKey?: string; legacyDigest?: string };
  } | null>(null);
  const [resolutionOpen, setResolutionOpen] = useState(false);
  const sending = useRef(false);
  const replyAttempts = useRef({
    generation: getCacheSessionGeneration(),
    byConversation: new Map<string, Map<string, ChatReplyAttempt>>(),
  });
  const liveConnectionsRef = useRef(inbox?.data?.conversations);
  liveConnectionsRef.current = inbox?.data?.conversations;
  const activeResolution = resolutionCandidate?.draftKey === draftKey &&
    resolutionCandidate.fileId === attachment?.id && resolutionCandidate.text === value &&
    JSON.stringify(resolutionCandidate.interaction) === JSON.stringify(interaction) ? resolutionCandidate : null;
  const activeResolutionCanResolve = Boolean(activeResolution?.localAttempt || activeResolution?.intent?.canResolve);
  useEffect(() => {
    if (!activeResolution) setResolutionOpen(false);
  }, [activeResolution]);

  async function send(checkOnly = false) {
    if (!liveRow || liveRow.archived || sending.current || (!value && !attachment?.file) || !globalThis.isSecureContext) return;
    const scope = getActiveCacheScopeKey();
    const generation = getCacheSessionGeneration();
    if (!scope) {
      setFileNotice(id, '账号状态已更新，请重新打开会话后再发送。');
      return;
    }
    const isCurrent = () =>
      scope === getActiveCacheScopeKey() && generation === getCacheSessionGeneration() &&
      (!liveRow.connection || liveConnectionsRef.current?.some((row) => row.connection &&
        connectionIdentity(row.connection) === connectionIdentity(liveRow.connection!)));
    const attemptStorageKey = chatReplyAttemptStorageKey(scope,
      liveRow.connection ? 'connection:' + liveRow.connection.connectionId : liveRow.accountId, liveRow.id);
    // Reserve the submit slot before the asynchronous digest: repeated clicks
    // must never create two distinct keys for the same reply.
    sending.current = true;
    setBusy(true);
    setFileNotice(id, '');
    try {
      const attachmentSha = attachment?.file
        ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await attachment.file.arrayBuffer())),
          (byte) => byte.toString(16).padStart(2, '0')).join('') : undefined;
      const base = attachmentSha ? 'attachment\0' + attachmentSha + '\0' + value : value;
      const fingerprint = interaction ? 'interaction-v1\0' + JSON.stringify([base, interaction]) : base;
      const identity = { draftKey, interaction, text: value, fileId: attachment?.id, attachmentSha, fingerprint };
      const digest = await chatReplyFingerprint(attemptStorageKey, fingerprint);
      if (!isCurrent()) return;
      if (replyAttempts.current.generation !== generation) {
        replyAttempts.current = { generation, byConversation: new Map() };
      }
      const byConversation = replyAttempts.current.byConversation;
      const attempts = byConversation.get(attemptStorageKey) ?? loadChatReplyLedger(attemptStorageKey);
      // An uncertain reply prepared before upgrading the UI used the
      // legacy Zernio account ID. Keep the provider idempotency key when
      // transitioning that exact account/thread/text to the common route.
      const legacyStorageKey = !interaction && !attachment && liveRow.connection?.provider === 'zernio'
        ? chatReplyAttemptStorageKey(scope, liveRow.connection.providerAccountId, liveRow.id) : null;
      const legacyAttempts = legacyStorageKey ? loadChatReplyLedger(legacyStorageKey) : null;
      const legacyDigest = legacyStorageKey && legacyAttempts?.size
        ? await chatReplyFingerprint(legacyStorageKey, value) : null;
      if (!isCurrent()) return;
      const legacyAttempt = legacyDigest ? legacyAttempts?.get(legacyDigest) : undefined;
      const existingAttempt = attempts.get(digest) ?? legacyAttempt;
      const authGeneration = liveRow.connection?.authGeneration;
      const settleAttempt = () => {
        if (!isCurrent()) return;
        attempts.delete(digest);
        if (!attempts.size) byConversation.delete(attemptStorageKey);
        saveChatReplyLedger(attemptStorageKey, attempts);
        if (legacyAttempt && legacyDigest && legacyStorageKey && legacyAttempts) {
          legacyAttempts.delete(legacyDigest);
          saveChatReplyLedger(legacyStorageKey, legacyAttempts);
        }
        setResolutionCandidate(null);
      };
      async function inspectExistingIntent(requestId?: string): Promise<boolean> {
        if (!liveRow?.connection || !chatCapabilities(liveRow.connection).manualSendReconciliation) return false;
        const result = await inspectConnectionSendIntent({
          ...connectionPrecondition(liveRow.connection), externalThreadKey: liveRow.id,
          text: value, attachmentSha, interaction, requestId: requestId ?? undefined,
        });
        if (!isCurrent()) return true;
        const exactTerminal = result.exactStatus === 'accepted' || result.exactStatus === 'refused' ||
          result.exactStatus === 'resolved';
        if (result.intent && !(exactTerminal && requestId === result.intent.requestId)) {
          const intent = result.intent;
          attempts.set(digest, { key: intent.requestId, authGeneration: intent.authGeneration });
          byConversation.set(attemptStorageKey, attempts);
          saveChatReplyLedger(attemptStorageKey, attempts);
          setResolutionCandidate({ ...identity, intent });
          setFileNotice(id, intent.canResolve
            ? '发现尚未确认的相同回复。请先到原平台核对发送结果，系统不会再次发送。'
            : '发现正在处理的相同回复，请稍后重新检查；系统不会再次发送。');
          return true;
        }
        if (result.exactStatus === 'accepted' ||
          (result.exactStatus === 'resolved' && result.exactResolution === 'user_confirmed_sent')) {
          settleAttempt();
          clearDraft();
          setFileNotice(id, '该回复已确认受理或已核实发送，不再重复提交。');
          refreshChatConnection(liveRow.connection.connectionId, liveRow.id);
          return true;
        }
        if (result.exactStatus === 'refused' ||
          (result.exactStatus === 'resolved' && result.exactResolution === 'user_confirmed_not_sent')) {
          settleAttempt();
          setFileNotice(id, '已确认此前未发送。如需发送，请再点击发送按钮。');
          return true;
        }
        return false;
      }
      // A different tab/device might have claimed the same content, even
      // when no local fingerprint exists. Check the authoritative ledger
      // before minting a Meta request ID.
      if (await inspectExistingIntent(existingAttempt?.key)) return;
      if (checkOnly) {
        if (isCurrent()) setFileNotice(id, '已重新检查发送记录，本次没有发送消息。');
        return;
      }
      if (!isCurrent()) return;
      // Pre-durable Zernio clients stored a scoped request key locally. A
      // different/unknown authorization cannot safely replay that key. If
      // the server now has an intent, the inspection above owns resolution.
      if (liveRow.connection?.provider === 'zernio' && existingAttempt &&
          (!existingAttempt.authGeneration || existingAttempt.authGeneration !== authGeneration)) {
        setResolutionCandidate({
          ...identity, localAttempt: {
            requestId: existingAttempt.key,
            legacyStorageKey: legacyAttempt && legacyStorageKey ? legacyStorageKey : undefined,
            legacyDigest: legacyAttempt && legacyDigest ? legacyDigest : undefined,
          },
        });
        setFileNotice(id, '此前回复只有本地未确认记录，且授权已变化或无法核实。请先到原平台核对；不会自动再次发送。');
        return;
      }
      if (existingAttempt?.authGeneration && existingAttempt.authGeneration !== authGeneration) {
        setFileNotice(id, '上次发送结果尚未确认，而账号已重新授权。请先核对原会话，系统不会自动再次发送。');
        return;
      }
      const existingKey = existingAttempt?.key;
      const key = existingKey ?? crypto.randomUUID();
      let media;
      if (attachment) {
        if (!liveRow.connection || !attachment.file) return;
        const pending = staged.current;
        try {
          media = pending?.fileId === attachment.id && pending.scope === attemptStorageKey && pending.key === key
            ? pending.media : await uploadChatAttachment(liveRow.connection, liveRow.id, attachment.file);
          if (!isCurrent()) return;
          if (!media.id) throw new Error('invalid_attachment');
          staged.current = { fileId: attachment.id, scope: attemptStorageKey, key, media };
        } catch {
          if (isCurrent()) setFileNotice(id, '附件上传失败，未发送。请检查格式和大小后重试。');
          return;
        }
      }
      attempts.set(digest, { key, authGeneration });
      byConversation.set(attemptStorageKey, attempts);
      const persisted = saveChatReplyLedger(attemptStorageKey, attempts);
      const settle = settleAttempt;
      try {
        const receipt = await sendChatReply(liveRow, value, key, media?.id, interaction);
        if (!isCurrent()) return;
        if (receipt?.externalMessageId) history.recordAccepted({
          id: receipt.externalMessageId, text: value, interaction, outgoing: true, attachments: media ? [media] : [],
          sentAt: new Date().toISOString(), deliveryStatus: receipt.deliveryStatus,
        });
        settle();
        clearDraft();
        setFileNotice(id, '已提交，送达状态以平台回执为准。');
        if (liveRow.connection) refreshChatConnection(liveRow.connection.connectionId, liveRow.id);
        else inbox?.refresh();
      } catch (error: unknown) {
        if (!isCurrent()) return;
        const failure = socialReplyFailure(error, liveRow.connection?.provider);
        const code = (error as { code?: string } | null)?.code;
        if ((code === 'inbox_reply_window_closed' || code === 'chat_quote_unavailable') && liveRow.connection) {
          refreshChatConnection(liveRow.connection.connectionId, liveRow.id);
        }
        if (code === 'inbox_reply_terminal_refused' ||
          (!existingKey && failure.definitelyNotSent)) settle();
        if (!failure.definitelyNotSent && liveRow.connection && chatCapabilities(liveRow.connection).manualSendReconciliation) {
          // An ambiguous response may already have a durable intent; expose
          // that status immediately rather than inviting a blind resend.
          try { if (await inspectExistingIntent(key)) return; } catch { /* preserve uncertain local marker */ }
        }
        if (!isCurrent()) return;
        setFileNotice(id, failure.message + (!failure.definitelyNotSent && !persisted
          ? ' 浏览器无法保存重试凭据，刷新后请先核对聊天记录，避免重复发送。'
          : ''));
      }
    } catch {
      if (isCurrent()) setFileNotice(id, '暂时无法确认回复准备状态，请稍后重试；本次没有再次发送。');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function resolveReplyIntent(resolution: ChatSendIntentResolution) {
    const connection = liveRow?.connection;
    const candidate = activeResolution;
    if (!connection || !candidate || !activeResolutionCanResolve ||
        sending.current || !liveRow || !id) return;
    const scope = getActiveCacheScopeKey();
    if (!scope) return;
    const generation = getCacheSessionGeneration();
    const identity = connectionIdentity(connection);
    const thread = liveRow.id;
    const stillCurrent = () => scope === getActiveCacheScopeKey() &&
      generation === getCacheSessionGeneration() &&
      liveConnectionsRef.current?.some((row) => row.connection && connectionIdentity(row.connection) === identity);
    sending.current = true;
    setBusy(true);
    try {
      const requestId = candidate.intent?.requestId ?? candidate.localAttempt?.requestId;
      if (!requestId) return;
      if (candidate.localAttempt) {
        if (connection.provider !== 'zernio') return;
        // A newer server may now own this request. Never clear a durable
        // intent locally, even if it appeared after the prior inspection.
        if (chatCapabilities(connection).manualSendReconciliation) {
          const inspected = await inspectConnectionSendIntent({
            ...connectionPrecondition(connection), externalThreadKey: thread,
            text: candidate.text, attachmentSha: candidate.attachmentSha, interaction: candidate.interaction, requestId,
          });
          if (!stillCurrent()) return;
          if (inspected.intent || inspected.exactStatus) {
            setResolutionOpen(false);
            setFileNotice(id, '服务端发送状态已变化，请重新检查后核对。');
            setResolutionCandidate(inspected.intent
              ? { ...candidate, localAttempt: undefined, intent: inspected.intent } : null);
            return;
          }
        }
      } else {
        if (!candidate.intent || !chatCapabilities(connection).manualSendReconciliation) return;
        const response = await resolveConnectionSendIntent({
          ...connectionPrecondition(connection), externalThreadKey: thread, text: candidate.text,
          requestId, resolution, attachmentSha: candidate.attachmentSha, interaction: candidate.interaction,
        });
        if (!response.resolved || !stillCurrent()) return;
      }
      const key = chatReplyAttemptStorageKey(scope, 'connection:' + connection.connectionId, thread);
      const digest = await chatReplyFingerprint(key, candidate.fingerprint);
      if (!stillCurrent()) return;
      const entries = replyAttempts.current.byConversation.get(key) ?? loadChatReplyLedger(key);
      if (entries.get(digest)?.key === requestId) entries.delete(digest);
      if (entries.size) replyAttempts.current.byConversation.set(key, entries);
      else replyAttempts.current.byConversation.delete(key);
      saveChatReplyLedger(key, entries);
      // A pre-unified attempt may exist only under its old provider account
      // key. Remove just the explicitly resolved fingerprint and UUID.
      if (candidate.localAttempt?.legacyStorageKey && candidate.localAttempt.legacyDigest) {
        const legacy = loadChatReplyLedger(candidate.localAttempt.legacyStorageKey);
        if (legacy.get(candidate.localAttempt.legacyDigest)?.key === requestId) {
          legacy.delete(candidate.localAttempt.legacyDigest);
          saveChatReplyLedger(candidate.localAttempt.legacyStorageKey, legacy);
        }
      }
      setResolutionCandidate(null);
      setResolutionOpen(false);
      if (resolution === 'user_confirmed_sent') {
        clearDraft();
        setFileNotice(id, '已记录人工核实发送结果，不会再次提交；这不代表对方已读或已送达。');
      } else {
        setFileNotice(id, '已记录人工核实未发送。如需发送，请再点击发送按钮。');
      }
      refreshChatConnection(connection.connectionId, thread);
    } catch {
      if (stillCurrent()) {
        setResolutionOpen(false);
        setFileNotice(id, '暂时无法保存核对结果，系统不会重复发送，请重新检查。');
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return {
    sending, busy, setBusy, send, activeResolution, activeResolutionCanResolve,
    resolutionOpen, setResolutionOpen, resolveReplyIntent,
  };
}

export function useChatRead(
  liveRow: WorkspaceChatConversation | undefined,
  history: History,
  scroll: RefObject<HTMLDivElement | null>,
) {
  const currentConnection = useRef(liveRow?.connection);
  currentConnection.current = liveRow?.connection;
  const seenRead = useRef<{
    key: string; pending: boolean; complete: boolean; cloud: boolean;
    revision?: number; reconsider?: () => void;
  } | null>(null);
  const remote = liveRow?.connection?.capabilities.markSeen === true;
  const seenMessageId = remote ? history.latestInboundId : history.latestAuthoritativeMessageId;
  useEffect(() => {
    const connection = liveRow?.connection;
    const viewport = scroll.current;
    // Instagram can receive a seen action without reporting unread counts.
    // Keep an explicit zero authoritative for providers that support counts.
    const canAcknowledgeWithoutCount = remote && connection?.capabilities.unreadCounts === false;
    // A delayed Cloud webhook may keep both the newest wamid and unread
    // count unchanged. Only deduplicate a completed read within its revision.
    if (seenRead.current?.cloud && !liveRow?.unread) {
      seenRead.current = null;
    }
    if (!connection || connection.connectionState !== 'connected' || !liveRow || liveRow.archived || history.error || (!remote && !chatCapabilities(connection).internalMarkRead) ||
        (!liveRow.unread && !canAcknowledgeWithoutCount) || !seenMessageId ||
        !viewport || history.loading || history.refreshing) return;
    const scope = getActiveCacheScopeKey();
    const generation = getCacheSessionGeneration();
    const identity = connectionIdentity(connection);
    const key = JSON.stringify([scope, generation, identity, liveRow.id, seenMessageId]);
    if (seenRead.current?.key !== key) {
      seenRead.current = { key, pending: false, complete: false, cloud: connection.provider === 'meta' && connection.channel === 'whatsapp' };
    }
    const record = seenRead.current;
    const revision = record.cloud ? connection.changeRevision : undefined;
    let frame = 0;
    const consider = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (record !== seenRead.current || record.pending || (record.complete && record.revision === revision) || document.hidden ||
            !document.hasFocus() || scroll.current !== viewport || !viewport.clientWidth || !viewport.clientHeight ||
            viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 8) return;
        record.pending = true;
        record.complete = false;
        record.revision = revision;
        void markConnectionRead({
          ...connectionPrecondition(connection), externalThreadKey: liveRow.id, seenMessageId,
        }, connection).then(() => {
          record.complete = true;
          if (scope === getActiveCacheScopeKey() && generation === getCacheSessionGeneration() &&
              currentConnection.current && connectionIdentity(currentConnection.current) === identity) {
            // The authoritative store confirmed the observed read cursor. Do
            // not zero an unread badge optimistically; a newer message may
            // have arrived while this request was in flight.
            refreshChatConnection(connection.connectionId);
          }
        }).catch(() => {
          // Keep the real unread state; another visibility or scroll event can retry.
        }).finally(() => {
          record.pending = false;
          const reconsider = record.reconsider;
          record.reconsider = undefined;
          reconsider?.();
        });
      });
    };
    viewport.addEventListener('scroll', consider, { passive: true });
    document.addEventListener('visibilitychange', consider);
    window.addEventListener('focus', consider);
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(consider) : null;
    resize?.observe(viewport);
    // If changes arrived while the previous response was in flight, only
    // the current visible view should recheck after that request settles.
    if (record.pending && record.revision !== revision) record.reconsider = consider;
    consider();
    return () => {
      if (record.reconsider === consider) record.reconsider = undefined;
      cancelAnimationFrame(frame);
      resize?.disconnect();
      viewport.removeEventListener('scroll', consider);
      document.removeEventListener('visibilitychange', consider);
      window.removeEventListener('focus', consider);
    };
  }, [scroll, liveRow, remote, seenMessageId, history.error, history.loading, history.refreshing]);
}
