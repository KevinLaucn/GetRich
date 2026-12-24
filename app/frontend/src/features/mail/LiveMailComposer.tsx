import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getCacheSessionGeneration, getMemoryCacheScope } from '@/lib/query-client';
import { mailComposeOriginalQuery, readFreshComposeOriginal, waitForMailBody } from './mail-read-queries';
import { notify } from '@/components/common/notifications';
import { Modal } from '@/components/common/Modal';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import type { RichTextEditorSnapshot } from '@/components/editor/RichTextEditor';
import { resolveDraftKind, type MailDraftKind } from './local-mail-drafts';
import {
  MailComposeForm,
  type MailComposeDraft,
  type MailComposeSenderOption,
} from './MailComposeForm';
import { MailQuote, ProviderMailBody } from './MailMessageBody';
import { MailFiles } from './MailMessageMeta';
import { buildMailOriginalQuote, type LiveMailOriginalMessage } from './mail-original-quote';
import { fileBase64, mailSendRawFileLimit, prepareMailForwardFiles } from './mail-forward-files';
import { addressKey, mailRecipients, normalizeSendRecipients, recipientIdentity, replyRecipients } from './mail-recipients';
import { defaultMailSignature } from './mail-send-identity';
import type { MailContact, MailSendFile, MailSendRequest } from '@/services/http-client';

const titles: Record<'new' | 'reply' | 'forward', string> = {
  new: '写邮件',
  reply: '回复邮件',
  forward: '转发邮件',
};

export type { LiveMailOriginalMessage } from './mail-original-quote';

const REJECTED_BEFORE_ENQUEUE_CODES = new Set([
  'invalid_mail_input',
  'mail_recipient_visibility_conflict',
  'mail_size_limit',
  'mail_reply_unavailable',
  'mail_send_alias_unverified',
  'mail_send_alias_lookup_failed',
  'mail_not_connected',
  'mail_tracking_unavailable',
  'integration_disabled',
  'login_required',
  'request_not_allowed',
  'mail_draft_send_active',
  'mail_draft_conflict',
  'mail_draft_not_found',
  'identity_changed_reauth_required',
  'mail_draft_check_unavailable',
  'mail_send_intent_released',
]);

export function isMailSendRejectedBeforeEnqueue(code?: string): boolean {
  return Boolean(code && REJECTED_BEFORE_ENQUEUE_CODES.has(code));
}

export interface LiveMailComposerSpec {
  kind: 'new' | 'reply' | 'forward';
  replyMode?: 'reply' | 'replyAll';
  draftKind?: MailDraftKind;
  temporary?: boolean;
  accountId?: string;
  thread?: string;
  original?: LiveMailOriginalMessage;
  sourceMessageId?: string;
  sourceBodyRevision?: string | null;
  /** Immediate reader preview, never a verified send source or saved draft. */
  sourcePreview?: LiveMailOriginalMessage;
  draft?: MailComposeDraft;
  retryPayload?: MailSendRequest;
  sendError?: string;
  localDraftId?: string;
  localDraftMailbox?: string;
  localDraftUpdatedAt?: number;
  draftEditorId?: string;
  remoteDraftVersion?: { id: string; revision: string };
  remoteDraftConflict?: boolean;
}

export interface MailDraftSendSource {
  mailbox: string;
  localId: string;
  id?: string;
  revision?: string;
}

export interface LiveMailComposerProps {
  account: MailComposeSenderOption;
  accounts: MailComposeSenderOption[];
  composer: LiveMailComposerSpec;
  onClose: () => void;
  draftMailbox: string;
  onPersistDraft: (composer: LiveMailComposerSpec, expectedIntent?: string) => Promise<number | undefined>;
  onDiscardDraft?: (mailbox: string, draftId: string, expectedUpdatedAt?: number) => Promise<boolean>;
  onCheckDraftRevision: (composer: LiveMailComposerSpec) => Promise<MailDraftSendSource>;
  draftFeedback?: { id: string; text: string };
  onScheduleSend: (args: {
    accountId: string;
    payload: MailSendRequest;
    draft: MailComposeDraft;
    composer: LiveMailComposerSpec;
    seconds: number;
    checkOnly: boolean;
  }) => Promise<number | undefined>;
  trackingRequested?: boolean;
  replyMode?: 'reply' | 'replyAll';
  undoSendSeconds?: number;
  defaultSendArchive?: boolean;
}

function materializeDraft(draft: MailComposeDraft, snapshot?: RichTextEditorSnapshot): MailComposeDraft {
  return snapshot ? { ...draft, editorState: snapshot.serialize() } : draft;
}

function composeDraft(
  kind: 'new' | 'reply' | 'forward',
  original: LiveMailOriginalMessage | undefined,
  account: MailComposeSenderOption,
  replyMode: 'reply' | 'replyAll' = 'reply',
): MailComposeDraft {
  const address = account.email;
  const aliases = account.aliases ?? [];
  const ownKeys = new Set([address, ...aliases].map(addressKey).filter(Boolean));
  const from = original?.from ?? [];
  const to = original?.to ?? [];
  const cc = original?.cc ?? [];
  const targets = original?.replyTo?.length ? original.replyTo : from;
  const addresses = (items: MailContact[]) =>
    items
      .map(({ email }) => email)
      .filter(Boolean)
      .join(', ');
  const recipients =
    kind === 'reply'
      ? replyRecipients(
          {
            replyTo: addresses(targets),
            to: addresses(to),
            cc: addresses(cc),
            direction: from.some(({ email }) => ownKeys.has(addressKey(email)))
              ? 'outgoing'
              : 'incoming',
          },
          address,
          { replyAll: replyMode === 'replyAll', ownAliases: aliases },
        )
      : { to: '', cc: '' };
  const originalSubject = original?.subject || '';
  const name =
    kind === 'reply' && !/^re\s*:/i.test(originalSubject)
      ? 'Re: ' + originalSubject
      : kind === 'forward' && !/^(?:fw|fwd)\s*:/i.test(originalSubject)
        ? 'Fwd: ' + originalSubject
        : originalSubject;
  return {
    kind,
    name,
    ...recipients,
    bcc: '',
    body: '',
    files: [],
    localAttachments: [],
    recipientNames: Object.fromEntries(
      [...from, ...to, ...cc, ...targets]
        .filter(({ email, name: personName }) => Boolean(email && personName))
        .map(({ email, name: personName }) => [addressKey(email), personName]),
    ),
  };
}

export function LiveMailComposer({
  account,
  accounts,
  composer,
  onClose,
  draftMailbox,
  onPersistDraft,
  onDiscardDraft,
  onCheckDraftRevision,
  draftFeedback,
  onScheduleSend,
  trackingRequested,
  replyMode = 'reply',
  undoSendSeconds = 0,
  defaultSendArchive = false,
}: LiveMailComposerProps) {
  const { kind, thread, sourceMessageId, sourcePreview, sourceBodyRevision = null } = composer;
  const [sourceScope] = useState(getMemoryCacheScope);
  const [loadedOriginal, setLoadedOriginal] = useState<LiveMailOriginalMessage | undefined>(() => {
    const cached = sourceMessageId && thread
      ? readFreshComposeOriginal(sourceScope, account.id, thread, sourceMessageId, sourceBodyRevision)
      : undefined;
    return cached ? { ...cached, timestamp: cached.timestamp ?? null, replyTo: cached.replyTo ?? [] } : undefined;
  });
  const [sourceRetry, setSourceRetry] = useState(0);
  const [sourceError, setSourceError] = useState('');
  const original = composer.original ?? loadedOriginal;
  const sourceNeeded = Boolean(sourceMessageId && !original);
  const sourceEdited = useRef(new Set<keyof MailComposeDraft>());
  const composeDefaults = useRef({ account, replyMode });
  composeDefaults.current = { account, replyMode };
  const [sendAccountId, setSendAccountId] = useState(() => composer.accountId ?? account.id);
  const writableAccounts = kind === 'new' ? accounts.filter(({ canWrite }) => canWrite) : [account];
  const sender = writableAccounts.find(({ id, canWrite }) => id === sendAccountId && canWrite);
  const [draft, setDraft] = useState<MailComposeDraft>(
    () => composer.draft ?? composeDraft(kind, original ?? sourcePreview, account, replyMode),
  );
  const initialDraft = useRef(draft);
  const currentDraft = useRef(draft);
  const editorSnapshot = useRef<RichTextEditorSnapshot | undefined>(undefined);
  const currentSender = useRef(sendAccountId);
  const [localDraftMailbox] = useState(() => composer.localDraftMailbox ?? composer.accountId ?? draftMailbox);
  const localDraftId = useRef(composer.localDraftId);
  const localDraftUpdatedAt = useRef(composer.localDraftUpdatedAt);
  const [draftEditorId] = useState(() => crypto.randomUUID());
  const queuedDraft = useRef<{ spec: LiveMailComposerSpec; editor?: RichTextEditorSnapshot } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const writeTail = useRef(Promise.resolve());
  const lastSaveFailed = useRef(false);
  const warnedBeforeDiscard = useRef(false);
  const closing = useRef(false);
  const [closePending, setClosePending] = useState(false);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(Boolean(composer.retryPayload));
  const [error, setError] = useState(composer.sendError ?? '');
  const [closeConfirmation, setCloseConfirmation] = useState<'source-pending' | 'new-draft' | null>(null);
  const isFormalDraftRef = useRef(
    kind !== 'new' || Boolean(composer.localDraftId && !composer.temporary),
  );
  const inFlight = useRef(false);
  const preparingSend = useRef<AbortController | null>(null);
  const [forwardProgress, setForwardProgress] = useState<{ done: number; total: number }>();
  useEffect(() => () => preparingSend.current?.abort(), []);
  const previous = useRef<MailSendRequest | null>(composer.retryPayload ?? null);
  useEffect(() => {
    if (!sourceNeeded || !sourceMessageId || !thread) return;
    const controller = new AbortController();
    const session = getCacheSessionGeneration();
    const active = () => !controller.signal.aborted && session === getCacheSessionGeneration() &&
      sourceScope === getMemoryCacheScope();
    setSourceError('');
    if (!active()) return;
    void waitForMailBody(
      mailComposeOriginalQuery(sourceScope, account.id, thread, sourceMessageId, sourceBodyRevision),
      controller.signal,
    )
      .then((message) => {
        if (!active()) return;
        if (!message.id) throw new Error('未能核实原邮件，请重试。');
        if (kind === 'forward' && (message.truncated || message.bodyMissing)) {
          throw new Error('无法读取完整原文，暂不能转发。');
        }
        const verified: LiveMailOriginalMessage = { ...message, timestamp: message.timestamp ?? null, replyTo: message.replyTo ?? [] };
        const current = composeDefaults.current;
        const defaults = composeDraft(kind, verified, current.account, current.replyMode);
        const latest = currentDraft.current;
        const merged = {
          ...latest,
          name: sourceEdited.current.has('name') ? latest.name : defaults.name,
          to: sourceEdited.current.has('to') ? latest.to : defaults.to,
          cc: sourceEdited.current.has('cc') ? latest.cc : defaults.cc,
          recipientNames: { ...defaults.recipientNames, ...latest.recipientNames },
        };
        initialDraft.current = defaults;
        currentDraft.current = merged;
        setDraft(merged);
        setLoadedOriginal(verified);
      })
      .catch((cause) => {
        if (active()) setSourceError(cause instanceof Error ? cause.message : '未能读取原邮件。');
      });
    return () => controller.abort();
    // The account view object is rebuilt for avatars, sync status and directory
    // refreshes. Only a different mailbox or source may restart its read.
  }, [account.id, kind, sourceNeeded, sourceMessageId, sourceRetry, thread, sourceScope, sourceBodyRevision]);

  const signature = Object.hasOwn(draft, 'signature')
    ? (draft.signature ?? null)
    : defaultMailSignature(sender, kind);
  const includeOriginal = kind === 'forward' || (kind === 'reply' && draft.includeOriginalQuote !== false);
  const originalComplete = Boolean(original && !original.truncated && !original.bodyMissing);
  const originalQuote = useMemo(
    () => original && originalComplete && kind !== 'new' ? buildMailOriginalQuote(original, kind) : null,
    [kind, original, originalComplete],
  );
  const displayOriginal = sourceNeeded ? sourcePreview : original;
  const displayQuote = useMemo(
    () => sourceNeeded && sourcePreview && kind !== 'new'
      ? buildMailOriginalQuote(sourcePreview, kind) : originalQuote,
    [kind, sourceNeeded, sourcePreview, originalQuote],
  );

  const writeDraft = useCallback((spec: LiveMailComposerSpec, snapshot?: RichTextEditorSnapshot) => {
    const write = writeTail.current.then(async () => {
      try {
        const savedVersion = await onPersistDraft({
          ...spec,
          draft: spec.draft ? materializeDraft(spec.draft, snapshot) : undefined,
          localDraftUpdatedAt: localDraftUpdatedAt.current,
          draftEditorId,
        });
        if (savedVersion === undefined) throw new Error('本机草稿已在别处更改，请重新打开草稿。');
        localDraftUpdatedAt.current = savedVersion;
        lastSaveFailed.current = false;
      } catch (error) {
        lastSaveFailed.current = true;
        throw error;
      }
    });
    // A failed write must not prevent the next edit or an explicit send checkpoint.
    writeTail.current = write.catch(() => {});
    return write;
  }, [draftEditorId, onPersistDraft]);

  const flushDraft = useCallback(() => {
    if (closing.current) return Promise.resolve(false);
    clearTimeout(saveTimer.current);
    const queued = queuedDraft.current;
    queuedDraft.current = null;
    if (!queued) return writeTail.current.then(() => !lastSaveFailed.current);
    return writeDraft(queued.spec, queued.editor).then(() => true, (error) => {
      const text = error instanceof Error && 'draftConflict' in error ? error.message : '无法自动保存本地草稿';
      notify.error({ id: `mail-autosave:${queued.spec.localDraftId}`, title: text });
      return false;
    });
  }, [writeDraft]);

  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === 'hidden') flushDraft();
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      flushDraft();
    };
  }, [flushDraft]);

  function hasEffectiveChanges(next: MailComposeDraft): boolean {
    const initial = initialDraft.current;
    return (
      Boolean(
        next.body.trim() ||
        next.files.length ||
        next.localAttachments?.length ||
        (editorSnapshot.current
          ? editorSnapshot.current.hasInlineImages()
          : next.editorState?.includes('"type":"mail-image"')),
      ) ||
      (['name', 'to', 'cc', 'bcc'] as const).some((field) => next[field].trim() !== initial[field].trim()) ||
      next.signature !== initial.signature ||
      next.includeOriginalQuote !== initial.includeOriginalQuote
    );
  }

  function draftSpec(
    next: MailComposeDraft,
    accountId: string,
    temporaryOverride?: boolean,
  ): LiveMailComposerSpec {
    const effectiveReplyMode = composer.replyMode ?? replyMode;
    const isTemp = temporaryOverride ?? (kind === 'new' && !isFormalDraftRef.current);
    return {
      ...composer,
      original,
      sourceMessageId: undefined,
      sourcePreview: undefined,
      sourceBodyRevision: undefined,
      replyMode: effectiveReplyMode,
      draftKind: resolveDraftKind({
        kind,
        replyMode: effectiveReplyMode,
        draftKind: composer.draftKind,
      }),
      temporary: isTemp || undefined,
      accountId,
      localDraftId: localDraftId.current,
      localDraftMailbox,
      localDraftUpdatedAt: localDraftUpdatedAt.current,
      draftEditorId,
      draft: { ...next, imagePending: false },
    };
  }

  function queueDraft(next: MailComposeDraft, accountId: string) {
    if (sourceNeeded || closing.current) return;
    const hasChanges = hasEffectiveChanges(next);
    if (!localDraftId.current && !hasChanges) return;
    localDraftId.current ??= crypto.randomUUID();
    queuedDraft.current = { spec: draftSpec(next, accountId), editor: editorSnapshot.current };
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushDraft, 500);
  }

  // Only authoritatively resolved drafts may persist; carry across typing
  // that happened while the quote was loading.
  useEffect(() => {
    if (loadedOriginal && !closing.current && sourceEdited.current.size) {
      queueDraft(currentDraft.current, currentSender.current);
      sourceEdited.current.clear();
    }
  }, [closePending, loadedOriginal]);

  function selectSender(id: string): void {
    if (
      kind !== 'new' ||
      inFlight.current ||
      closing.current ||
      uncertain ||
      composer.remoteDraftVersion ||
      !writableAccounts.some((entry) => entry.id === id)
    ) {
      return;
    }
    previous.current = null;
    setError('');
    currentSender.current = id;
    setSendAccountId(id);
    queueDraft(currentDraft.current, id);
  }

  const change = (patch: Partial<MailComposeDraft>, snapshot?: RichTextEditorSnapshot): void => {
    if (inFlight.current || closing.current || uncertain) return;
    warnedBeforeDiscard.current = false;
    previous.current = null;
    if (snapshot) editorSnapshot.current = snapshot;
    setError('');
    if (sourceNeeded) for (const field of Object.keys(patch) as (keyof MailComposeDraft)[]) sourceEdited.current.add(field);
    const next = { ...currentDraft.current, ...patch };
    currentDraft.current = next;
    setDraft(next);
    if (Object.keys(patch).some((key) => key !== 'imagePending')) {
      queueDraft(next, currentSender.current);
    }
  };

  async function deliver(mode: 'send' | 'draft' | 'schedule', archiveAfterSend = false): Promise<void> {
    if (sourceNeeded || mode !== 'send' || inFlight.current || closing.current || (!uncertain && sender?.canWrite !== true)) return;
    const accountId = sender?.id ?? composer.accountId;
    if (!accountId) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    let checkpointed = uncertain;
    try {
      const draft = materializeDraft(currentDraft.current, editorSnapshot.current);
      if (!previous.current) {
        const recipientList = (value: string) =>
          mailRecipients(value).map((entry) => recipientIdentity(entry, draft.recipientNames));
        const recipients = normalizeSendRecipients({
          to: recipientList(draft.to),
          cc: recipientList(draft.cc),
          bcc: recipientList(draft.bcc),
        });
        if (!await flushDraft()) throw new Error('当前草稿尚未保存。请复制本次修改，再重新打开草稿。');
        localDraftId.current ??= crypto.randomUUID();
        const sourceDraft = await onCheckDraftRevision(draftSpec(draft, accountId));
        if (kind !== 'new' && (!original || !thread)) {
          throw new Error('找不到原邮件。请重新打开原邮件后再操作。');
        }
        if (includeOriginal && !originalQuote) {
          throw new Error(kind === 'forward'
            ? '无法读取完整原文，邮件未发送。'
            : '无法读取完整原文。请选择不附加引用，或重新打开原邮件后重试。');
        }
        const requestKey = Date.now() + '.' + crypto.randomUUID();
        const { buildCidContent } = await import('./mail-rich-content');
        const rich = buildCidContent(
          {
            ...draft,
            signature,
            quotedText: kind === 'new' ? draft.quotedText : null,
            cleanQuotedHtml: includeOriginal ? originalQuote?.body : null,
          },
          requestKey,
        );
        const local = draft.localAttachments ?? [];
        if (local.reduce((sum, { size }) => sum + (size ?? 0), 0) > mailSendRawFileLimit) {
          throw new Error('附件超过当前发送大小限制，请减少附件。');
        }
        let files: MailSendFile[] = [
          ...rich.inline.map(({ filename, contentType, data, cid }) => ({
            filename,
            content_type: contentType,
            content: data,
            content_id: cid,
          })),
          ...(await Promise.all(
            local.map(async ({ name, file }) => {
              if (!file) throw new Error('本地附件不可用。');
              return {
                filename: name,
                content_type: file.type,
                content: await fileBase64(file),
                content_id: null,
              };
            }),
          )),
        ];
        if (kind === 'forward' && original && thread && originalQuote) {
          if (originalQuote.unsupportedEmbeddedImage) {
            throw new Error('原邮件包含无法完整保留的内嵌图片，未发送。请从原邮箱转发，或将邮件原文下载后作为附件发送。');
          }
          if (originalQuote.unavailableCids.length) {
            throw new Error('原邮件有无法读取的内嵌图片，邮件未发送。请重新打开原邮件再试。');
          }
          const controller = new AbortController();
          preparingSend.current = controller;
          try {
            files = await prepareMailForwardFiles(
              accountId, thread, original, originalQuote.inlineCids, files, controller.signal,
              (done, total) => { if (!controller.signal.aborted) setForwardProgress({ done, total }); },
            );
            if (controller.signal.aborted) throw new Error('已取消准备附件，邮件未发送。');
          } catch (cause) {
            if (controller.signal.aborted) throw new Error('已取消准备附件，邮件未发送。');
            throw cause;
          } finally {
            controller.abort();
            preparingSend.current = null;
            setForwardProgress(undefined);
          }
        }
        const payload: MailSendRequest & { draft?: MailDraftSendSource } = {
          kind,
          requestKey,
          draft: sourceDraft,
          subject: draft.name,
          body: rich.html,
          files,
          ...(trackingRequested && sender?.canTrack ? { tracking: true } : {}),
          ...recipients,
          ...(original ? { thread, message: original.id } : {}),
          ...(kind === 'reply' && thread && archiveAfterSend ? { archiveAfterSend: true } : {}),
        };
        if (new Blob([JSON.stringify(payload)]).size > 2_900_000) {
          throw new Error('正文与附件超过当前发送大小限制，请减少附件。');
        }
        previous.current = payload;
      }
      localDraftId.current ??= crypto.randomUUID();
      const spec = draftSpec({ ...draft, signature }, accountId);
      if (!uncertain) {
        // Keep the request key before network I/O so opening this draft again
        // cannot silently turn an uncertain delivery into a fresh send.
        try {
          clearTimeout(saveTimer.current);
          queuedDraft.current = null;
          await writeDraft({
            ...spec,
            draft: { ...draft, signature },
            retryPayload: previous.current,
            sendError: '发送结果待确认。可查看状态，不会再次提交。',
          });
        } catch {
          previous.current = null;
          queuedDraft.current = { spec };
          throw new Error('无法保存本地发送状态，邮件尚未发送。');
        }
        checkpointed = true;
      }
      // Even a zero-delay submission can return a pending server job.
      const releasedAt = await onScheduleSend({
        accountId,
        payload: previous.current,
        draft,
        composer: spec,
        seconds: uncertain ? 0 : undoSendSeconds,
        checkOnly: uncertain,
      });
      if (releasedAt !== undefined) {
        localDraftUpdatedAt.current = releasedAt;
        previous.current = null;
        setUncertain(false);
        setError('原发送未进入发送队列。草稿已恢复，确认内容后可以重新发送。');
      }
    } catch (cause: unknown) {
      const code =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code?: unknown }).code)
          : '';
      const msg = cause instanceof Error ? cause.message : '';
      const rejectedBeforeEnqueue = isMailSendRejectedBeforeEnqueue(code);
      if (checkpointed && !uncertain && rejectedBeforeEnqueue) {
        try {
          const intent = previous.current?.requestKey;
          if (!intent) throw new Error('missing send checkpoint');
          const releasedAt = await onPersistDraft({
            ...draftSpec(draft, accountId), retryPayload: undefined, sendError: undefined,
          }, intent);
          if (releasedAt === undefined) throw new Error('send checkpoint changed');
          localDraftUpdatedAt.current = releasedAt;
          previous.current = null;
          setError(msg || '邮件未进入发送队列。');
        } catch {
          setUncertain(true);
          setError('邮件未进入发送队列，但未能更新本地草稿。');
        }
      } else if (checkpointed) {
        setUncertain(true);
        setError('未能确认发送结果。可再次查看状态，不会重新发信。');
      } else {
        setError(msg || '无法准备邮件，请检查附件。');
      }
    } finally {
      preparingSend.current = null;
      inFlight.current = false;
      setPending(false);
    }
  }

  async function discardDraft(): Promise<void> {
    if (inFlight.current || closing.current || uncertain) return;
    closing.current = true;
    setClosePending(true);
    clearTimeout(saveTimer.current);
    try {
      // Finish any already-started write and delete exactly that saved revision,
      // not the stale version from before autosave (or another editor's update).
      await writeTail.current;
      if (localDraftId.current && onDiscardDraft) {
        if (!await onDiscardDraft(localDraftMailbox, localDraftId.current, localDraftUpdatedAt.current)) {
          setError('未能放弃草稿。当前编辑仍保留，请检查提示后重试。');
          return;
        }
      }
      queuedDraft.current = null;
      onClose();
    } finally {
      closing.current = false;
      setClosePending(false);
    }
  }

  async function saveFormalAndClose(): Promise<void> {
    if (inFlight.current || closing.current || closeConfirmation !== 'new-draft') return;
    closing.current = true;
    setClosePending(true);
    clearTimeout(saveTimer.current);
    localDraftId.current ??= crypto.randomUUID();
    try {
      await writeDraft(draftSpec(currentDraft.current, currentSender.current, false), editorSnapshot.current);
      queuedDraft.current = null;
      isFormalDraftRef.current = true;
      onClose();
    } catch (err) {
      const text = err instanceof Error && 'draftConflict' in err ? err.message : '无法保存草稿，请重试。';
      setCloseConfirmation(null);
      setError(text);
    } finally {
      closing.current = false;
      setClosePending(false);
    }
  }

  return (
    <>
    <Modal
      title={titles[kind]}
      close={() => {
        if (inFlight.current || closing.current) return;
        if ((sourceNeeded || (kind === 'new' && !isFormalDraftRef.current)) && !uncertain) {
          if (!hasEffectiveChanges(currentDraft.current)) {
            void discardDraft();
            return;
          }
          setCloseConfirmation(sourceNeeded ? 'source-pending' : 'new-draft');
          return;
        }
        const save = flushDraft();
        closing.current = true;
        setClosePending(true);
        void save.then((saved) => {
          if (saved || warnedBeforeDiscard.current) onClose();
          else {
            warnedBeforeDiscard.current = true;
            setError('本次修改未保存。请先复制需要保留的内容；再次关闭将放弃本次修改。');
          }
        }).finally(() => { closing.current = false; setClosePending(false); });
      }}
      width="wide"
      bodyLayout="flush"
      instant
      dismissDisabled={pending || closePending}
      contentClassName="mx-mail-compose-dialog"
    >
      <MailComposeForm
        live
        deferEditorSerialization
        readOnlyFields={uncertain}
        draft={{
          ...draft,
          signature,
          saving: pending || closePending,
          saveError: error || (sender?.canWrite ? '' : '此邮箱不可发信，草稿会自动保存在此浏览器。'),
        }}
        sendDisabled={sourceNeeded || sender?.canWrite !== true || (!uncertain && includeOriginal && !originalQuote)}
        checkSendStatus={uncertain}
        draftStatus={draftFeedback?.id === localDraftId.current ? draftFeedback?.text : undefined}
        onDiscardDraft={onDiscardDraft ? () => void discardDraft() : undefined}
        discardDisabled={pending || uncertain || closePending}
        accounts={writableAccounts}
        sender={sender ?? account}
        directory={draft.recipientNames ?? {}}
        onSenderChange={selectSender}
        onChange={change}
        canArchiveReply={kind === 'reply' && Boolean(thread && original) && !previous.current}
        defaultSendArchive={kind === 'reply' && Boolean(thread && original) &&
          (previous.current ? previous.current.archiveAfterSend === true : defaultSendArchive)}
        onDeliver={(mode, _at, archiveAfterSend) => void deliver(mode, archiveAfterSend)}
        preparationStatus={forwardProgress && forwardProgress.total > 0 ? (
          <div className="flex items-center gap-2">
            <p role="status">正在准备附件（{forwardProgress.done}/{forwardProgress.total}）</p>
            <Button type="button" variant="outline" size="sm" onClick={() => preparingSend.current?.abort()}>取消准备</Button>
          </div>
        ) : undefined}
        quotedPreview={<>
          {sourceNeeded && (
          <div className="flex items-center gap-2" role={sourceError ? 'alert' : 'status'}>
            <p>{sourceError || (sourcePreview ? '正在核实原邮件，可先编辑正文。' : '正在读取原邮件，可先编辑正文。')}</p>
            {sourceError && <Button type="button" variant="outline" size="sm" onClick={() => setSourceRetry((n) => n + 1)}>重试</Button>}
          </div>
          )}
          {kind === 'forward' && displayOriginal ? (
          <>
            {displayQuote && <ProviderMailBody body={displayQuote.body.innerHTML} />}
            {originalQuote?.unsupportedEmbeddedImage && (
              <p role="status">这封原邮件含无法完整保留的内嵌图片。请用原邮箱转发，或下载原文后作为附件发送。</p>
            )}
            <MailFiles files={displayOriginal.files} providerAttachments={displayOriginal.attachments} readOnly />
            {!sourceNeeded && !originalQuote && <p role="status">无法读取完整原文，暂不能转发。</p>}
          </>
        ) : kind === 'reply' && displayOriginal ? (
          includeOriginal ? (
            displayQuote ? (
              <MailQuote
                triggerSuffix={!sourceNeeded && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={pending || uncertain}
                    className="h-auto px-0 py-0 text-[length:var(--font-size-aux)] font-normal text-[var(--color-text-subtle)] hover:bg-transparent hover:text-[var(--color-text-muted)]"
                    onClick={() => change({ includeOriginalQuote: false })}
                  >
                    不附加原文
                  </Button>
                )}
              >
                <ProviderMailBody body={displayQuote.body.innerHTML} />
              </MailQuote>
            ) : (
              <>
                <p role="status">无法读取完整原文。可取消附加引用后回复。</p>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={pending || uncertain}
                  className="h-auto px-0 py-0 text-[length:var(--font-size-aux)] font-normal text-[var(--color-text-subtle)] hover:bg-transparent hover:text-[var(--color-text-muted)]"
                  onClick={() => change({ includeOriginalQuote: false })}
                >
                  不附加原文
                </Button>
              </>
            )
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={pending || uncertain}
              className="h-auto justify-self-start px-0 py-0 text-[length:var(--font-size-aux)] font-normal text-[var(--color-text-subtle)] hover:bg-transparent hover:text-[var(--color-text-muted)]"
              onClick={() => change({ includeOriginalQuote: true })}
            >
              附加原文
            </Button>
          )
        ) : null}
        </>}
      />
    </Modal>
    <AlertDialog open={closeConfirmation !== null} onOpenChange={(open: boolean) => {
      if (!open && !closing.current) setCloseConfirmation(null);
    }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{closeConfirmation === 'source-pending' ? '放弃本次编辑？' : '保留这封邮件？'}</AlertDialogTitle>
          <AlertDialogDescription>
            {closeConfirmation === 'source-pending' ? '打开此提示时原邮件尚未读取。可返回编辑页查看当前状态。' : '这封新邮件还没有发送。保存后可在草稿箱继续编辑。'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={closePending}
            onClick={() => {
              setCloseConfirmation(null);
              void discardDraft();
            }}
          >
            放弃草稿
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={closePending}
            onClick={() => setCloseConfirmation(null)}
          >
            继续编辑
          </Button>
          {closeConfirmation === 'new-draft' && <Button
            type="button"
            disabled={closePending}
            onClick={() => void saveFormalAndClose()}
          >
            保存草稿
          </Button>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
}
