import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getActiveCacheScopeKey, getCacheSessionGeneration, getMemoryCacheScope } from '@/lib/query-client';
import { canScheduleAt } from '@/lib/scheduled-send';
import { emergencyDraftKey, readEmergencyDraft, type EmergencyDraftRecord } from '@/lib/mail-draft-emergency';
import { readMailboxAliases } from '@/services/integrations/mail';
import type { MailSendAsProfile } from '@/generated/api/types.gen';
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
import { fileBase64, mailSendRawFileLimit, prepareMailForwardFiles, rawFileBytes } from './mail-forward-files';
import { addMailRecipients, addressKey, mailRecipients, normalizeSendRecipients, recipientIdentity, replyRecipients } from './mail-recipients';
import { defaultMailSignature } from './mail-send-identity';
import {
  listMailDraftAttachments,
  isMailStagingUnavailable,
  prepareMailDraftAttachments,
  stageMailDraftAttachmentFromMessage,
  uploadMailDraftAttachment,
} from '@/services/integrations/mail';
import type {
  MailContact,
  MailSendFile,
  MailSendRequest,
  MailStagedAttachmentRef,
} from '@/services/http-client';

const titles: Record<'new' | 'reply' | 'forward', string> = {
  new: '写邮件',
  reply: '回复邮件',
  forward: '转发邮件',
};

export type { LiveMailOriginalMessage } from './mail-original-quote';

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
  const [emergencyIdentity] = useState(() => ({
    scope: getActiveCacheScopeKey(), mailbox: composer.localDraftMailbox ?? composer.accountId ?? draftMailbox,
    id: composer.localDraftId ?? crypto.randomUUID(), kind: kind === 'reply' && (composer.replyMode ?? replyMode) === 'replyAll' ? 'replyAll' : kind,
    thread: kind === 'new' ? '' : thread ?? '',
    source: kind === 'new' ? '' : sourceMessageId ?? composer.original?.id ?? '',
  }));
  const [recovered] = useState(() => {
    if (!emergencyIdentity.scope || composer.retryPayload ||
        (kind !== 'new' && (!emergencyIdentity.thread || !emergencyIdentity.source))) return;
    try {
      const recovery = readEmergencyDraft<MailComposeDraft>(sessionStorage, emergencyIdentity,
        composer.localDraftId, composer.localDraftUpdatedAt);
      if (!recovery || !accounts.some((a) => a.id === recovery.record.sender)) return;
      const d = recovery.record.draft;
      if (!['name', 'to', 'cc', 'bcc', 'body'].every((key) => typeof d[key as keyof MailComposeDraft] === 'string') ||
          !Array.isArray(d.files) || !d.files.every((f) => typeof f === 'string') ||
          (d.localAttachments && (!Array.isArray(d.localAttachments) || !d.localAttachments.every((f) =>
            f && typeof f.id === 'string' && typeof f.name === 'string' && Number.isFinite(f.size))))) return;
      return recovery;
    } catch { return; }
  });
  const recoveryKey = emergencyDraftKey(recovered?.identity ?? emergencyIdentity);
  const [sendAccountId, setSendAccountId] = useState(() => recovered?.record.sender ?? composer.accountId ?? account.id);
  const writableAccounts = kind === 'new' ? accounts.filter(({ canWrite }) => canWrite) : [account];
  const sender = writableAccounts.find(({ id, canWrite }) => id === sendAccountId && canWrite);
  const aliasesQuery = useQuery({
    queryKey: ['mail', 'aliases', sourceScope, sender?.id ?? ''],
    queryFn: ({ signal }) => readMailboxAliases(sender!.id, signal),
    enabled: Boolean(sender?.id && sender?.canWrite),
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const sendAsProfiles = useMemo<MailSendAsProfile[]>(() => {
    if (!sender) return [];
    const profiles = aliasesQuery.data?.sendAsProfiles ?? [];
    if (profiles.length > 0) return profiles;
    const primary: MailSendAsProfile = {
      email: sender.email,
      displayName: sender.name,
      isPrimary: true,
      isDefault: true,
    };
    const extra = (aliasesQuery.data?.aliases ?? sender.aliases ?? [])
      .filter((a) => a.toLowerCase() !== sender.email.toLowerCase())
      .map((email) => ({ email, isPrimary: false, isDefault: false }));
    return [primary, ...extra];
  }, [sender, aliasesQuery.data]);
  const [draftEditorId] = useState(() => crypto.randomUUID());
  const stableDraftId = useRef(recovered?.identity.id ?? emergencyIdentity.id);
  const editSeqRef = useRef(recovered ? 1 : 0);
  const savedSeqRef = useRef(0);
  const [draft, setDraft] = useState<MailComposeDraft>(() => {
    const base = composer.draft ?? composeDraft(kind, original ?? sourcePreview, account, replyMode);
    if (!recovered) return base;
    const d = recovered.record.draft;
    // File bytes are not synchronously serializable. Preserve missing file
    // identities as placeholders: sending must fail until removed/re-added.
    const persistedFiles = new Map(base.localAttachments?.map((f) => [f.id, f]));
    const localAttachments = (d.localAttachments ?? []).map(({ id, name, size }) =>
      persistedFiles.get(id) ?? { id, name, size });
    for (const field of ['name', 'to', 'cc', 'bcc', 'body'] as const) sourceEdited.current.add(field);
    return { ...base, ...d, kind, localAttachments };
  });
  const effectiveFromEmail = useMemo(() => {
    if (!sender) return '';
    const requested = draft.fromEmail?.trim();
    if (requested) {
      const matched = sendAsProfiles.find((p) => p.email.toLowerCase() === requested.toLowerCase());
      if (matched) return matched.email;
      // Never silently fall back to the primary mailbox when an alias was explicitly chosen or restored.
      return requested;
    }
    if (kind !== 'new' && original) {
      const targets = new Set(
        [
          ...(original.to ?? []).map((c) => c.email.toLowerCase()),
          ...(original.cc ?? []).map((c) => c.email.toLowerCase()),
        ].filter(Boolean),
      );
      const matchedAlias = sendAsProfiles.find(
        (p) => !p.isPrimary && targets.has(p.email.toLowerCase()),
      );
      if (matchedAlias) return matchedAlias.email;
      const previouslyKnown = sender.aliases?.find((email) =>
        email.toLowerCase() !== sender.email.toLowerCase() && targets.has(email.toLowerCase()));
      if (previouslyKnown) return previouslyKnown;
    }
    return sendAsProfiles.find((p) => p.isDefault)?.email ?? sender.email;
  }, [sender, draft.fromEmail, sendAsProfiles, kind, original]);
  const activeSendAsProfile = useMemo(
    () => sendAsProfiles.find((p) => p.email.toLowerCase() === effectiveFromEmail.toLowerCase()),
    [sendAsProfiles, effectiveFromEmail],
  );
  const explicitAliasRequested = Boolean(effectiveFromEmail && sender &&
    effectiveFromEmail.toLowerCase() !== sender.email.toLowerCase());
  const aliasVerified = !explicitAliasRequested || (
    aliasesQuery.isSuccess &&
    !aliasesQuery.isError &&
    (aliasesQuery.data?.sendAsProfiles ?? []).some((p) => p.email.toLowerCase() === effectiveFromEmail.toLowerCase())
  );
  const aliasVerificationPending = explicitAliasRequested && !aliasVerified && aliasesQuery.isPending;
  const aliasBlockingError = explicitAliasRequested && !aliasVerified && !aliasVerificationPending
    ? '当前发件别名暂未验证、已失效或查询失败，请重新选择发件身份。' : '';
  const initialDraft = useRef(composer.draft ?? composeDraft(kind, original ?? sourcePreview, account, replyMode));
  const currentDraft = useRef(draft);
  const editorSnapshot = useRef<RichTextEditorSnapshot | undefined>(undefined);
  const currentSender = useRef(sendAccountId);
  const [localDraftMailbox] = useState(() => composer.localDraftMailbox ?? composer.accountId ?? draftMailbox);
  const localDraftId = useRef(composer.localDraftId ?? recovered?.identity.id);
  const localDraftUpdatedAt = useRef(composer.localDraftUpdatedAt);
  const queuedDraft = useRef<{ spec: LiveMailComposerSpec; editor?: RichTextEditorSnapshot } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const writeTail = useRef(Promise.resolve());
  const lastSaveFailed = useRef(false);
  const warnedBeforeDiscard = useRef(false);
  const closing = useRef(false);
  const [closePending, setClosePending] = useState(false);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(Boolean(composer.retryPayload));
  const [error, setError] = useState(
    composer.sendError ??
      (recovered &&
      draft.localAttachments?.some(
        (f) => !f.file && f.staged?.status !== 'uploaded',
      )
        ? '已恢复草稿文字；缺失的本地附件请删除后重新添加。'
        : ''),
  );
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const prevSelectedUploadKeysRef = useRef(new Set((draft.localAttachments ?? []).map((item) => item.id)));
  const removedIdsRef = useRef<Set<string>>(new Set());
  const serverStagingSupportedRef = useRef<boolean | null>(null);
  useEffect(
    () => () => {
      for (const ctrl of uploadControllersRef.current.values()) ctrl.abort();
      uploadControllersRef.current.clear();
    },
    [],
  );

  // Re-verify persisted staged attachments against the server after reload/restart.
  useEffect(() => {
    const draftId = localDraftId.current;
    const stagedList = currentDraft.current.localAttachments?.filter((f) => f.staged?.id) ?? [];
    if (!draftId || stagedList.length === 0) return;
    const controller = new AbortController();
    const verifiedAccount = currentSender.current;
    const verifiedScope = getMemoryCacheScope();
    void listMailDraftAttachments(verifiedAccount, draftId, controller.signal)
      .then((remote) => {
        if (controller.signal.aborted || verifiedAccount !== currentSender.current ||
            verifiedScope !== getMemoryCacheScope()) return;
        const byId = new Map(remote.map((item) => [item.id, item]));
        const latest = currentDraft.current;
        let changed = false;
        const nextAttachments = (latest.localAttachments ?? []).map((att) => {
          const stagedId = att.staged?.id;
          if (!stagedId) return att;
          const matched = byId.get(stagedId);
          if (!matched) {
            changed = true;
            return {
              ...att,
              staged: {
                ...att.staged,
                status: 'error' as const,
                progress: 0,
                error: '暂存附件已失效，请删除后重新添加',
              },
            };
          }
          if (att.staged?.status !== 'uploaded' || att.staged?.sha256 !== matched.sha256) {
            changed = true;
            return {
              ...att,
              staged: {
                id: matched.id,
                sha256: matched.sha256,
                authGeneration: matched.authGeneration,
                contentType: matched.contentType,
                status: 'uploaded' as const,
                progress: 100,
              },
            };
          }
          return att;
        });
        if (changed) {
          const nextDraft = { ...latest, localAttachments: nextAttachments };
          currentDraft.current = nextDraft;
          setDraft(nextDraft);
        }
      })
      .catch(() => {
        // Offline or legacy server: keep existing metadata until send/reconnect.
      });
    return () => controller.abort();
  }, []);

  // Upload newly added local attachments in the background and clean up removed ones.
  useEffect(() => {
    const currentList = draft.localAttachments ?? [];
    const currentIds = new Set(currentList.map((a) => a.id));

    for (const attId of prevSelectedUploadKeysRef.current) {
      if (currentIds.has(attId)) continue;
      removedIdsRef.current.add(attId);
      uploadControllersRef.current.get(attId)?.abort();
      uploadControllersRef.current.delete(attId);
      // The edit's IndexedDB transaction durably records the scoped revoke,
      // so an interrupted request cannot lose the removal intent.
    }
    prevSelectedUploadKeysRef.current = currentIds;
    for (const att of currentList) {
      if (uploadControllersRef.current.has(att.id)) continue;
      // A persisted in-progress state has no controller after process restart.
      // Reuse its upload key to recover a lost acknowledgement idempotently.
      if (att.staged && att.staged.status !== 'uploading') continue;
      if (!att.file) {
        if (att.staged?.status === 'uploading') {
          const next = { ...currentDraft.current, localAttachments: (currentDraft.current.localAttachments ?? []).map((item) =>
            item.id === att.id ? { ...item, staged: { status: 'error' as const, progress: 0, error: '缺少原始文件，请移除后重新添加' } } : item) };
          currentDraft.current = next;
          setDraft(next);
          queueDraft(next, currentSender.current);
        }
        continue;
      }
      if (serverStagingSupportedRef.current === false) {
        const nextStatus = (att.size ?? 0) <= 2_100_000 ? 'legacy-inline' : 'error';
        const latest = currentDraft.current;
        const list = latest.localAttachments ?? [];
        const next = {
          ...latest,
          localAttachments: list.map((x) =>
            x.id === att.id
              ? {
                  ...x,
                  staged: {
                    status: nextStatus as 'legacy-inline' | 'error',
                    progress: nextStatus === 'legacy-inline' ? 100 : 0,
                    ...(nextStatus === 'error' ? { error: '当前服务端不支持超过 2.1 MB 的大附件' } : {}),
                  },
                }
              : x,
          ),
        };
        currentDraft.current = next;
        setDraft(next);
        continue;
      }
      removedIdsRef.current.delete(att.id);
      localDraftId.current ??= stableDraftId.current;
      const draftId = localDraftId.current;
      const uploadAccount = currentSender.current;
      const uploadScope = getMemoryCacheScope();
      const controller = new AbortController();
      uploadControllersRef.current.set(att.id, controller);

      const updateOne = (
        updater: (item: NonNullable<MailComposeDraft['localAttachments']>[number]) => NonNullable<MailComposeDraft['localAttachments']>[number],
      ) => {
        if (uploadScope !== getMemoryCacheScope() || uploadAccount !== currentSender.current) return;
        const latest = currentDraft.current;
        const list = latest.localAttachments ?? [];
        if (!list.some((x) => x.id === att.id)) return;
        const next = { ...latest, localAttachments: list.map((x) => (x.id === att.id ? updater(x) : x)) };
        currentDraft.current = next;
        setDraft(next);
        queueDraft(next, uploadAccount);
      };

      updateOne((x) => ({
        ...x,
        staged: { status: 'uploading', progress: 0, contentType: att.file?.type || 'application/octet-stream' },
      }));

      let lastPct = -1;
      const file = att.file;
      // The durable local draft must own the upload key and bytes before any
      // server write, including an interrupted first upload or lost ACK.
      void flushDraft().then((saved) => {
        if (!saved) throw new Error('无法保存本地附件草稿，请重试。');
        if (sourceNeeded || controller.signal.aborted || uploadScope !== getMemoryCacheScope() ||
            uploadAccount !== currentSender.current) throw new DOMException('Upload aborted', 'AbortError');
        return uploadMailDraftAttachment(uploadAccount, draftId, file, att.name, {
          contentType: file.type || 'application/octet-stream',
          clientUploadKey: att.id,
          signal: controller.signal,
          onProgress: (loaded, total) => {
          const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
          if (pct !== lastPct) {
            lastPct = pct;
            updateOne((x) =>
              x.staged?.status === 'uploading'
                ? { ...x, staged: { ...x.staged, progress: pct } }
                : x,
            );
          }
          },
        });
      })
        .then((meta) => {
          if (uploadControllersRef.current.get(att.id) === controller) uploadControllersRef.current.delete(att.id);
          serverStagingSupportedRef.current = true;
          if (
            controller.signal.aborted ||
            removedIdsRef.current.has(att.id) ||
            uploadScope !== getMemoryCacheScope() ||
            uploadAccount !== currentSender.current
          ) {
            // The saved editor removal/sender-switch outbox revokes this
            // key even if the request finished after cancellation.
            return;
          }
          updateOne((x) => ({
            ...x,
            staged: {
              id: meta.id,
              sha256: meta.sha256,
              authGeneration: meta.authGeneration,
              contentType: meta.contentType,
              status: 'uploaded',
              progress: 100,
            },
          }));
        })
        .catch((err) => {
          if (uploadControllersRef.current.get(att.id) === controller) uploadControllersRef.current.delete(att.id);
          if (
            controller.signal.aborted ||
            removedIdsRef.current.has(att.id) ||
            uploadScope !== getMemoryCacheScope() ||
            uploadAccount !== currentSender.current
          ) {
            return;
          }
          if (isMailStagingUnavailable(err) && serverStagingSupportedRef.current !== true) {
            serverStagingSupportedRef.current = false;
            const canInline = (att.size ?? 0) <= 2_100_000;
            updateOne((x) => ({
              ...x,
              staged: {
                status: canInline ? 'legacy-inline' : 'error',
                progress: canInline ? 100 : 0,
                ...(canInline ? {} : { error: '当前服务端不支持超过 2.1 MB 的大附件' }),
              },
            }));
            return;
          }
          const msg = err instanceof Error ? err.message : '附件上传失败';
          updateOne((x) => ({
            ...x,
            staged: {
              ...x.staged,
              status: 'error',
              progress: 0,
              error: msg,
            },
          }));
        });
    }
  }, [draft.localAttachments]);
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
    : (activeSendAsProfile?.signature?.trim() || defaultMailSignature(sender, kind));
  const includeOriginal = kind === 'forward' || (kind === 'reply' && draft.includeOriginalQuote !== false);
  const originalComplete = Boolean(original && !original.truncated && !original.bodyMissing);
  const originalQuote = useMemo(
    () => original && originalComplete && kind !== 'new' ? buildMailOriginalQuote(original, kind) : null,
    [kind, original, originalComplete],
  );
  const displayOriginal = sourceNeeded ? sourcePreview : original;
  const replyPreviewReady = Boolean(sourcePreview && !sourcePreview.bodyMissing && !sourcePreview.truncated);
  const displayQuote = useMemo(
    () => sourceNeeded && sourcePreview && kind !== 'new' && (kind === 'forward' || replyPreviewReady)
      ? buildMailOriginalQuote(sourcePreview, kind) : originalQuote,
    [kind, sourceNeeded, sourcePreview, replyPreviewReady, originalQuote],
  );

  const writeDraft = useCallback((spec: LiveMailComposerSpec, snapshot?: RichTextEditorSnapshot) => {
    const targetSeq = editSeqRef.current;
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
        savedSeqRef.current = Math.max(savedSeqRef.current, targetSeq);
        try {
          const raw = sourceScope === getMemoryCacheScope() ? sessionStorage.getItem(recoveryKey) : null;
          if (raw) {
            const r = JSON.parse(raw) as EmergencyDraftRecord<MailComposeDraft>;
            if (r.writerId === draftEditorId || r.writerId === recovered?.record.writerId) {
              if (r.writerId !== draftEditorId || r.seq <= targetSeq) sessionStorage.removeItem(recoveryKey);
              else sessionStorage.setItem(recoveryKey, JSON.stringify({ ...r, baseVersion: savedVersion }));
            }
          }
        } catch { /* Storage unavailable. */ }

      } catch (error) {
        lastSaveFailed.current = true;
        throw error;
      }
    });
    // A failed write must not prevent the next edit or an explicit send checkpoint.
    writeTail.current = write.catch(() => {});
    return write;
  }, [draftEditorId, onPersistDraft, recoveryKey, recovered, sourceScope]);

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
    const saveEmergencySnapshot = () => {
      if (closing.current || inFlight.current || uncertain || sourceScope !== getMemoryCacheScope() ||
          !emergencyIdentity.scope || savedSeqRef.current >= editSeqRef.current ||
          (kind !== 'new' && (!emergencyIdentity.thread || !emergencyIdentity.source))) return;
      try {
        const d = materializeDraft(currentDraft.current, editorSnapshot.current);
        const record: EmergencyDraftRecord<Partial<MailComposeDraft>> = {
          seq: editSeqRef.current, writerId: draftEditorId, updatedAt: Date.now(),
          baseVersion: localDraftUpdatedAt.current, sender: currentSender.current,
          draft: {
            name: d.name, body: d.body, editorState: d.editorState,
            to: d.to, cc: d.cc, bcc: d.bcc, fromEmail: d.fromEmail,
            recipientNames: d.recipientNames, pendingRecipients: d.pendingRecipients,
            signature: d.signature, includeOriginalQuote: d.includeOriginalQuote,
            removedForwardAttachments: d.removedForwardAttachments, files: d.files,
            localAttachments: d.localAttachments?.map(({ id, name, size }) => ({ id, name, size })),
          },
        };
        sessionStorage.setItem(recoveryKey, JSON.stringify(record));
      } catch {}
    };
    const onHidden = () => {
      if (document.visibilityState === 'hidden') {
        saveEmergencySnapshot();
        flushDraft();
      }
    };
    const onPageExit = () => {
      saveEmergencySnapshot();
      flushDraft();
    };
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onPageExit);
    window.addEventListener('beforeunload', onPageExit);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onPageExit);
      window.removeEventListener('beforeunload', onPageExit);
      flushDraft();
    };
  }, [flushDraft, sourceScope, recoveryKey, emergencyIdentity, kind, uncertain]);

  function hasEffectiveChanges(next: MailComposeDraft): boolean {
    const initial = initialDraft.current;
    return (
      Boolean(
        next.body.trim() ||
        Object.values(next.pendingRecipients ?? {}).some((v) => v?.trim()) ||
        next.files.length ||
        next.localAttachments?.length ||
        (editorSnapshot.current
          ? editorSnapshot.current.hasInlineImages()
          : next.editorState?.includes('"type":"mail-image"')),
      ) ||
      (['name', 'to', 'cc', 'bcc'] as const).some((field) => next[field].trim() !== initial[field].trim()) ||
      next.fromEmail !== initial.fromEmail ||
      JSON.stringify(next.pendingRecipients ?? {}) !== JSON.stringify(initial.pendingRecipients ?? {}) ||
      JSON.stringify(next.removedForwardAttachments ?? []) !== JSON.stringify(initial.removedForwardAttachments ?? []) ||
      currentSender.current !== (composer.accountId ?? account.id) ||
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
    localDraftId.current ??= stableDraftId.current;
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

  useEffect(() => {
    if (recovered && !sourceNeeded && !closing.current) queueDraft(currentDraft.current, currentSender.current);
  }, [recovered, sourceNeeded]);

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
    if (id === currentSender.current) return;
    const current = currentDraft.current;
    const selected = current.localAttachments ?? [];
    if (selected.some((item) => !item.file)) {
      setError('部分附件的本地原件不可用，请先移除并重新添加，再切换发件邮箱。');
      return;
    }
    for (const item of selected) {
      removedIdsRef.current.add(item.id);
      uploadControllersRef.current.get(item.id)?.abort();
      uploadControllersRef.current.delete(item.id);
    }
    previous.current = null;
    setError('');
    currentSender.current = id;
    editSeqRef.current += 1;
    setSendAccountId(id);
    prevSelectedUploadKeysRef.current = new Set();
    const next = {
      ...current,
      fromEmail: undefined,
      localAttachments: selected.map((item) => ({ ...item, id: 'attachment-' + crypto.randomUUID(), staged: undefined })),
    };
    currentDraft.current = next;
    setDraft(next);
    queueDraft(next, id);
  }

  const change = (patch: Partial<MailComposeDraft>, snapshot?: RichTextEditorSnapshot): void => {
    if (inFlight.current || closing.current || uncertain) return;
    editSeqRef.current += 1;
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

  async function deliver(mode: 'send' | 'draft' | 'schedule', at?: number, archiveAfterSend = false): Promise<void> {
    if (
      sourceNeeded ||
      mode === 'draft' ||
      (mode === 'schedule' && uncertain) ||
      inFlight.current ||
      closing.current ||
      (!uncertain && (sender?.canWrite !== true || !aliasVerified))
    ) {
      return;
    }
    const accountId = sender?.id ?? composer.accountId;
    if (!accountId) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    let checkpointed = uncertain;
    let preparation: { draftId: string; key: string } | undefined;
    try {
      let draft = materializeDraft(currentDraft.current, editorSnapshot.current);
      if (!previous.current) {
        // Blur/submit ordering can leave a typed recipient uncommitted. Never
        // silently omit it when already-valid chips make Send available.
        for (const field of ['to', 'cc', 'bcc'] as const) {
          const pendingRecipient = draft.pendingRecipients?.[field]?.trim();
          if (!pendingRecipient) continue;
          const next = addMailRecipients(draft[field], pendingRecipient);
          if (next === null) throw new Error('存在无效或未确认的收件人，请检查后重新发送。');
          draft = { ...draft, [field]: next };
        }
        if (draft.pendingRecipients) {
          draft = { ...draft, pendingRecipients: undefined };
          currentDraft.current = draft;
          setDraft(draft);
          queueDraft(draft, accountId);
        }
        const recipientList = (value: string) =>
          mailRecipients(value).map((entry) => recipientIdentity(entry, draft.recipientNames));
        const recipients = normalizeSendRecipients({
          to: recipientList(draft.to),
          cc: recipientList(draft.cc),
          bcc: recipientList(draft.bcc),
        });
        if (!await flushDraft()) throw new Error('当前草稿尚未保存。请复制本次修改，再重新打开草稿。');
        localDraftId.current ??= stableDraftId.current;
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
        if (local.some((item) => item.staged?.status === 'uploading')) {
          throw new Error('仍有附件正在上传，请等待上传完成后再发送。');
        }
        if (local.some((item) => item.staged?.status === 'error')) {
          throw new Error('部分附件上传失败，请移除后重新添加。');
        }
        let totalRawSendBytes = local.reduce((sum, { size }) => sum + (size ?? 0), 0);
        if (totalRawSendBytes > mailSendRawFileLimit) {
          throw new Error('附件超过当前发送大小限制，请减少附件。');
        }
        const stagedAttachments: MailStagedAttachmentRef[] = [];
        const fallbackFiles: MailSendFile[] = [];
        for (const item of local) {
          if (item.staged?.status === 'uploaded' && item.staged.id && item.staged.sha256) {
            stagedAttachments.push({
              id: item.staged.id,
              sha256: item.staged.sha256,
              byteSize: item.size,
            });
          } else {
            if (!item.file) throw new Error('本地附件不可用，请删除后重新添加。');
            fallbackFiles.push({
              filename: item.name,
              content_type: item.file.type,
              content: await fileBase64(item.file),
              content_id: null,
            });
          }
        }
        const draftIdForSend = localDraftId.current ?? stableDraftId.current;
        let preparedParts = 0;
        // A new preparation invalidates only earlier generated parts, never user
        // uploads or in-flight job bindings. The server rejects late requests
        // carrying an older key, including aborted forward downloads.
        if ((rich.inline.length || (kind === 'forward' && original && thread && originalQuote)) &&
            serverStagingSupportedRef.current !== false) {
          preparation = { draftId: draftIdForSend, key: crypto.randomUUID() };
          try {
            if (!await prepareMailDraftAttachments(accountId, preparation.draftId, preparation.key)) {
              throw new Error('附件准备已失效，请重新打开草稿。');
            }
            serverStagingSupportedRef.current = true;
          } catch (err) {
            if (!isMailStagingUnavailable(err) || serverStagingSupportedRef.current === true) throw err;
            preparation = undefined;
            serverStagingSupportedRef.current = false;
          }
        }
        const nextPreparedKey = () => `prep:${preparation!.key}:${preparedParts++}`;
        for (const inlinePart of rich.inline) {
          const binary = globalThis.atob(inlinePart.data);
          const rawBytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) rawBytes[i] = binary.charCodeAt(i);
          totalRawSendBytes += rawBytes.byteLength;
          if (totalRawSendBytes > mailSendRawFileLimit) {
            throw new Error('正文截图与附件合计超过 18 MB 发送上限，请减少内容。');
          }
          if (serverStagingSupportedRef.current !== false) {
            try {
              const stagedCid = await uploadMailDraftAttachment(
                accountId,
                draftIdForSend,
                new Blob([rawBytes], { type: inlinePart.contentType }),
                inlinePart.filename,
                {
                  contentType: inlinePart.contentType,
                  contentId: inlinePart.cid,
                  clientUploadKey: nextPreparedKey(),
                },
              );
              serverStagingSupportedRef.current = true;
              stagedAttachments.push({
                id: stagedCid.id,
                sha256: stagedCid.sha256,
                byteSize: stagedCid.byteSize,
              });
              continue;
            } catch (err) {
              if (!isMailStagingUnavailable(err) || serverStagingSupportedRef.current === true) throw err;
              serverStagingSupportedRef.current = false;
            }
          }
          fallbackFiles.push({
            filename: inlinePart.filename,
            content_type: inlinePart.contentType,
            content: inlinePart.data,
            content_id: inlinePart.cid,
          });
        }
        let files: MailSendFile[] = fallbackFiles;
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
            const removedSet = new Set(draft.removedForwardAttachments ?? []);
            if ((original.files?.length ?? 0) > (original.attachments?.length ?? 0)) {
              throw new Error('原邮件的附件信息不完整。请重新打开原邮件，确认附件后再转发。');
            }
            const forwardAtts = (original.attachments ?? []).filter((att) => !removedSet.has(att.id));
            const forwardAttachmentBytes = forwardAtts.reduce((s, a) => s + (a.byteSize ?? 0), 0);
            if (totalRawSendBytes + forwardAttachmentBytes > mailSendRawFileLimit) {
              throw new Error('原邮件附件与当前附件合计超过 18 MB 发送上限，邮件未发送。');
            }
            if (serverStagingSupportedRef.current !== false) {
              const totalParts = forwardAtts.length + originalQuote.inlineCids.length;
              let doneParts = 0;
              setForwardProgress({ done: 0, total: totalParts });
              let usedServerStaging = true;
              for (const att of forwardAtts) {
                try {
                  const staged = await stageMailDraftAttachmentFromMessage(
                    {
                      account: accountId,
                      draftLocalId: draftIdForSend,
                      thread,
                      message: original.id,
                      partType: 'attachment',
                      partId: att.id,
                      clientUploadKey: nextPreparedKey(),
                    },
                    controller.signal,
                  );
                  totalRawSendBytes += staged.byteSize;
                  if (totalRawSendBytes > mailSendRawFileLimit) {
                    throw new Error('原邮件附件与当前附件合计超过 18 MB 发送上限，邮件未发送。');
                  }
                  stagedAttachments.push({
                    id: staged.id,
                    sha256: staged.sha256,
                    byteSize: staged.byteSize,
                  });
                  doneParts += 1;
                  if (!controller.signal.aborted) setForwardProgress({ done: doneParts, total: totalParts });
                } catch (err) {
                  if (isMailStagingUnavailable(err) && serverStagingSupportedRef.current !== true && doneParts === 0) {
                    serverStagingSupportedRef.current = false;
                    usedServerStaging = false;
                    break;
                  }
                  throw err;
                }
              }
              if (usedServerStaging) {
                for (const cid of originalQuote.inlineCids) {
                  const staged = await stageMailDraftAttachmentFromMessage(
                    {
                      account: accountId,
                      draftLocalId: draftIdForSend,
                      thread,
                      message: original.id,
                      partType: 'cid',
                      partId: cid,
                      clientUploadKey: nextPreparedKey(),
                    },
                    controller.signal,
                  );
                  totalRawSendBytes += staged.byteSize;
                  if (totalRawSendBytes > mailSendRawFileLimit) {
                    throw new Error('原邮件内嵌图片与附件合计超过 18 MB 发送上限，邮件未发送。');
                  }
                  stagedAttachments.push({
                    id: staged.id,
                    sha256: staged.sha256,
                    byteSize: staged.byteSize,
                  });
                  doneParts += 1;
                  if (!controller.signal.aborted) setForwardProgress({ done: doneParts, total: totalParts });
                }
              } else {
                const filteredOriginal: LiveMailOriginalMessage = removedSet.size > 0
                  ? {
                      ...original,
                      files: forwardAtts.map((att) => att.filename),
                      attachments: forwardAtts,
                    }
                  : original;
                files = await prepareMailForwardFiles(
                  accountId, thread, filteredOriginal, originalQuote.inlineCids, files, controller.signal,
                  (done, total) => { if (!controller.signal.aborted) setForwardProgress({ done, total }); },
                );
              }
            } else {
              const filteredOriginal: LiveMailOriginalMessage = removedSet.size > 0
                ? {
                    ...original,
                    files: forwardAtts.map((att) => att.filename),
                    attachments: forwardAtts,
                  }
                : original;
              files = await prepareMailForwardFiles(
                accountId, thread, filteredOriginal, originalQuote.inlineCids, files, controller.signal,
                (done, total) => { if (!controller.signal.aborted) setForwardProgress({ done, total }); },
              );
            }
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
        // Use actual bytes across both transports (including mixed old-server
        // fallback), not just the metadata declared by the original message.
        const exactRawBytes = stagedAttachments.reduce((sum, part) => sum + part.byteSize, 0) +
          files.reduce((sum, part) => sum + rawFileBytes(part.content), 0);
        if (exactRawBytes > mailSendRawFileLimit || stagedAttachments.length + files.length > 40) {
          throw new Error('正文截图与附件合计超过发送上限（18 MB、40 个文件）。');
        }
        if (preparation && stagedAttachments.length === 0) {
          await prepareMailDraftAttachments(accountId, preparation.draftId, preparation.key, true);
          preparation = undefined;
        }
        // Preparing large attachments may have taken us past the selected
        // minute. A stale schedule must never fall back to immediate delivery.
        let scheduledAt: string | undefined;
        if (mode === 'schedule') {
          if (!canScheduleAt(at)) throw new Error('请选择未来 365 天内的有效发送时间。');
          scheduledAt = new Date(at).toISOString();
        }
        const payload: MailSendRequest & { draft?: MailDraftSendSource } = {
          kind,
          requestKey,
          ...(scheduledAt ? { scheduledAt } : {}),
          draft: sourceDraft,
          ...(effectiveFromEmail ? { fromEmail: effectiveFromEmail } : {}),
          subject: draft.name,
          body: rich.html,
          files,
          ...(stagedAttachments.length > 0 ? { stagedAttachments } : {}),
          ...(trackingRequested && sender?.canTrack ? { tracking: true } : {}),
          ...recipients,
          ...(original ? { thread, message: original.id } : {}),
          ...(kind === 'reply' && thread && archiveAfterSend ? { archiveAfterSend: true } : {}),
        };
        if (new Blob([JSON.stringify(payload)]).size > 2_900_000) {
          throw new Error('正文与内嵌图片超过当前发送大小限制，请减少内容或改为普通附件上传。');
        }
        previous.current = payload;
      }
      localDraftId.current ??= stableDraftId.current;
      const spec = draftSpec({ ...draft, signature }, accountId);
      if (!uncertain) {
        // Keep the request key before network I/O so opening this draft again
        // cannot silently turn an uncertain delivery into a fresh send.
        try {
          clearTimeout(saveTimer.current);
          queuedDraft.current = null;
          await writeDraft({
            ...spec,
            temporary: undefined,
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
        isFormalDraftRef.current = true;
      }
      // Even a zero-delay submission can return a pending server job.
      const releasedAt = await onScheduleSend({
        accountId,
        payload: previous.current,
        draft,
        composer: { ...spec, temporary: undefined },
        seconds: uncertain || mode === 'schedule' ? 0 : undoSendSeconds,
        checkOnly: uncertain,
      });
      if (releasedAt !== undefined) {
        localDraftUpdatedAt.current = releasedAt;
        previous.current = null;
        setUncertain(false);
        setError('原发送未进入发送队列。草稿已恢复，确认内容后可以重新发送。');
      }
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : '';
      if (checkpointed) {
        // No transport error, including an application error code, proves
        // that this request key was never admitted. Preserve the checkpoint.
        setUncertain(true);
        setError('未能确认发送结果。可再次查看状态，不会重新发信。');
      } else {
        if (preparation) {
          // No send checkpoint exists. A stale/failed finish cannot remove
          // another tab's preparation, and a later begin fences a lost ACK.
          await prepareMailDraftAttachments(accountId, preparation.draftId, preparation.key, true)
            .catch(() => {});
        }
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
        // removeLocalDraft atomically records a whole-draft cleanup intent.
        const selected = currentDraft.current.localAttachments ?? [];
        for (const item of selected) {
          removedIdsRef.current.add(item.id);
          uploadControllersRef.current.get(item.id)?.abort();
        }
      }
      queuedDraft.current = null;
      try { sessionStorage.removeItem(recoveryKey); } catch { /* Storage unavailable. */ }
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
    localDraftId.current ??= stableDraftId.current;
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

  // Verification is asynchronous even when the reader can supply a preview.
  // Keep its status in the reply quote's action row rather than adding a
  // temporary extra row that makes the centered composer move on success.
  const replySourceStatus = sourceNeeded ? (
    <span className="mx-compose-source-status" role={sourceError ? 'alert' : 'status'}>
      {sourceError || (replyPreviewReady ? '正在核实原邮件，可先编辑正文。' : '正在读取原邮件，可先编辑正文。')}
      {sourceError && <Button type="button" variant="outline" size="sm" onClick={() => setSourceRetry((n) => n + 1)}>重试</Button>}
    </span>
  ) : null;
  const replyQuoteAction = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      disabled={pending || uncertain}
      className="h-auto px-0 py-0 text-[length:var(--font-size-aux)] font-normal text-[var(--color-text-subtle)] hover:bg-transparent hover:text-[var(--color-text-muted)]"
      onClick={() => change({ includeOriginalQuote: !includeOriginal })}
    >
      {includeOriginal ? '不附加原文' : '附加原文'}
    </Button>
  );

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
          saveError: error || aliasBlockingError || (sender?.canWrite ? '' : '此邮箱不可发信，草稿会自动保存在此浏览器。'),
        }}
        sendDisabled={sourceNeeded || sender?.canWrite !== true || !aliasVerified || (!uncertain && includeOriginal && !originalQuote)}
        checkSendStatus={uncertain}
        draftStatus={draftFeedback?.id === localDraftId.current ? draftFeedback?.text : undefined}
        onDiscardDraft={onDiscardDraft ? () => void discardDraft() : undefined}
        discardDisabled={pending || uncertain || closePending}
        accounts={writableAccounts}
        sender={
          activeSendAsProfile?.signature?.trim()
            ? { ...(sender ?? account), signatureHtml: activeSendAsProfile.signature }
            : (sender ?? account)
        }
        sendAsProfiles={sendAsProfiles}
        fromEmail={effectiveFromEmail}
        fromIdentityPending={aliasVerificationPending}
        onFromEmailChange={(nextEmail) => {
          const matched = sendAsProfiles.find((p) => p.email.toLowerCase() === nextEmail.toLowerCase());
          if (!matched || inFlight.current || closing.current || uncertain) return;
          change({ fromEmail: matched.email });
        }}
        directory={draft.recipientNames ?? {}}
        onSenderChange={selectSender}
        onChange={change}
        canArchiveReply={kind === 'reply' && Boolean(thread && original) && !previous.current}
        defaultSendArchive={kind === 'reply' && Boolean(thread && original) &&
          (previous.current ? previous.current.archiveAfterSend === true : defaultSendArchive)}
        onDeliver={(mode, at, archiveAfterSend) => void deliver(mode, at, archiveAfterSend)}
        preparationStatus={forwardProgress && forwardProgress.total > 0 ? (
          <div className="flex items-center gap-2">
            <p role="status">正在准备附件（{forwardProgress.done}/{forwardProgress.total}）</p>
            <Button type="button" variant="outline" size="sm" onClick={() => preparingSend.current?.abort()}>取消准备</Button>
          </div>
        ) : undefined}
        reservedForwardBytes={kind === 'forward' && displayOriginal ? (() => {
          const removedSet = new Set(draft.removedForwardAttachments ?? []);
          return (displayOriginal.attachments ?? [])
            .filter((att) => !removedSet.has(att.id))
            .reduce((sum, att) => sum + (att.byteSize ?? 0), 0);
        })() : 0}
        quotedPreview={<>
          {kind !== 'reply' && sourceNeeded && (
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
            {(() => {
              const removedSet = new Set(draft.removedForwardAttachments ?? []);
              const hasProviderAtts = (displayOriginal.attachments?.length ?? 0) > 0;
              const retainedAtts = (displayOriginal.attachments ?? []).filter((att) => !removedSet.has(att.id));
              const retainedFiles = hasProviderAtts
                ? retainedAtts.map((att) => att.filename)
                : (displayOriginal.files ?? []);
              return (
                <MailFiles
                  files={retainedFiles}
                  providerAttachments={retainedAtts}
                  readOnly={uncertain || pending}
                  onRemove={(!uncertain && !pending) ? (name, id) => {
                    const key = id || name;
                    change({
                      removedForwardAttachments: [...(draft.removedForwardAttachments ?? []), key],
                    });
                  } : undefined}
                />
              );
            })()}
            {!sourceNeeded && !originalQuote && <p role="status">无法读取完整原文，暂不能转发。</p>}
          </>
        ) : kind === 'reply' && (displayOriginal || sourceNeeded) ? (
          includeOriginal && displayQuote ? (
            <MailQuote triggerSuffix={sourceNeeded ? replySourceStatus : replyQuoteAction}>
              <ProviderMailBody body={displayQuote.body.innerHTML} />
            </MailQuote>
          ) : (
            <div className="mx-mail-quote">
              <div className="mx-mail-quote-bar">
                {sourceNeeded ? replySourceStatus : includeOriginal && (
                  <span className="mx-compose-source-status" role="status">无法读取完整原文。可取消附加引用后回复。</span>
                )}
                {displayOriginal && (!includeOriginal || !sourceNeeded) && replyQuoteAction}
              </div>
            </div>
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
