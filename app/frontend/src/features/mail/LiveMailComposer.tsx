import { useRef, useState } from 'react';
import { Modal } from '@/components/common/Modal';
import { cleanMailHtml } from './clean-mail-html';
import { sendNylasMessage } from '@/services/integrations/nylas';
import {
  MailComposeForm,
  type MailComposeDraft,
  type MailComposeSenderOption,
} from './MailComposeForm';
import { ProviderMailBody } from './MailMessageBody';
import { addressKey, mailRecipients, recipientIdentity, replyRecipients } from './mail-recipients';
import { defaultMailSignature } from './mail-send-identity';
import type { MailContact, MailSendFile, MailSendRequest } from '@/services/http-client';

const titles: Record<'new' | 'reply' | 'forward', string> = {
  new: '写邮件',
  reply: '回复邮件',
  forward: '转发邮件',
};

export interface LiveMailOriginalMessage {
  id: string;
  subject: string;
  body: string;
  snippet: string;
  timestamp: number | null;
  from: MailContact[];
  to: MailContact[];
  cc: MailContact[];
  replyTo: MailContact[];
  inlineIds?: string[];
}

export interface LiveMailComposerSpec {
  kind: 'new' | 'reply' | 'forward';
  accountId?: string;
  thread?: string;
  original?: LiveMailOriginalMessage;
  draft?: MailComposeDraft;
  retryPayload?: MailSendRequest;
  sendError?: string;
  localDraftId?: string;
  localDraftMailbox?: string;
}

export interface LiveMailComposerProps {
  account: MailComposeSenderOption;
  accounts: MailComposeSenderOption[];
  composer: LiveMailComposerSpec;
  onClose: () => void;
  onSaveLocalDraft: (composer: LiveMailComposerSpec) => Promise<void>;
  onPersistDraftAttempt: (composer: LiveMailComposerSpec) => Promise<void>;
  onSent: (result: { accountId: string; kind: 'new' | 'reply' | 'forward'; thread?: string }) => void;
  onScheduleSend?: (args: {
    accountId: string;
    payload: MailSendRequest;
    draft: MailComposeDraft;
    composer: LiveMailComposerSpec;
    seconds: number;
  }) => void;
  trackingRequested?: boolean;
  replyMode?: 'reply' | 'replyAll';
  undoSendSeconds?: number;
}

function composeDraft(
  kind: 'new' | 'reply' | 'forward',
  original: LiveMailOriginalMessage | undefined,
  account: MailComposeSenderOption,
  replyMode: 'reply' | 'replyAll' = 'reply',
): MailComposeDraft {
  const address = account.email;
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
            direction: from.some(({ email }) => addressKey(email) === addressKey(address))
              ? 'outgoing'
              : 'incoming',
          },
          address,
          { replyAll: replyMode === 'replyAll' },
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

function originalQuote(original: LiveMailOriginalMessage): HTMLElement {
  const { clean } = cleanMailHtml(original.body || '', {
    imageSource: (value) => {
      const cid = value.startsWith('cid:') ? value.slice(4).replace(/^<|>$/g, '') : '';
      return cid && original.inlineIds?.includes(cid) ? 'cid:' + cid : null;
    },
  });
  const headings: Array<[string, string]> = [
    [
      '发件人',
      original.from.map(({ name, email }) => [name, email].filter(Boolean).join(' ')).join(', '),
    ],
    ['日期', original.timestamp ? new Date(original.timestamp * 1000).toLocaleString() : ''],
    ['主题', original.subject],
    [
      '收件人',
      original.to
        .map(({ email }) => email)
        .filter(Boolean)
        .join(', '),
    ],
  ];
  const envelope = clean.createElement('div');
  envelope.append('---------- 转发邮件 ----------', clean.createElement('br'));
  for (const [label, value] of headings) {
    if (value) envelope.append(label + '：' + value, clean.createElement('br'));
  }
  if (!clean.body.hasChildNodes() && original.snippet) clean.body.append(original.snippet);
  clean.body.prepend(envelope);
  return clean.body;
}

function fileBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      resolve(res.split(',', 2)[1] ?? '');
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.onabort = () => reject(new Error('读取文件已中止'));
    reader.readAsDataURL(file);
  });
}

export function LiveMailComposer({
  account,
  accounts,
  composer,
  onClose,
  onSaveLocalDraft,
  onPersistDraftAttempt,
  onSent,
  onScheduleSend,
  trackingRequested,
  replyMode = 'reply',
  undoSendSeconds = 0,
}: LiveMailComposerProps) {
  const { kind, original, thread } = composer;
  const [sendAccountId, setSendAccountId] = useState(() => composer.accountId ?? account.id);
  const writableAccounts = kind === 'new' ? accounts.filter(({ canWrite }) => canWrite) : [account];
  const sender = writableAccounts.find(({ id, canWrite }) => id === sendAccountId && canWrite);
  const [draft, setDraft] = useState<MailComposeDraft>(
    () => composer.draft ?? composeDraft(kind, original, account, replyMode),
  );
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(Boolean(composer.retryPayload));
  const [error, setError] = useState(composer.sendError ?? '');
  const inFlight = useRef(false);
  const previous = useRef<MailSendRequest | null>(composer.retryPayload ?? null);
  const signature = Object.hasOwn(draft, 'signature')
    ? (draft.signature ?? null)
    : defaultMailSignature(sender, kind);

  function selectSender(id: string): void {
    if (
      kind !== 'new' ||
      inFlight.current ||
      uncertain ||
      !writableAccounts.some((entry) => entry.id === id)
    ) {
      return;
    }
    previous.current = null;
    setError('');
    setSendAccountId(id);
  }

  const change = (patch: Partial<MailComposeDraft>): void => {
    if (inFlight.current || uncertain) return;
    previous.current = null;
    setError('');
    setDraft((current) => ({ ...current, ...patch }));
  };

  async function deliver(mode: 'send' | 'draft' | 'schedule'): Promise<void> {
    if (mode === 'draft' && !uncertain && !inFlight.current) {
      inFlight.current = true;
      setPending(true);
      setError('');
      try {
        await onSaveLocalDraft({ ...composer, accountId: sender?.id ?? sendAccountId, draft: { ...draft, signature } });
      } catch {
        setError('无法保存本地草稿，内容仍保留在编辑窗口。');
      } finally {
        inFlight.current = false;
        setPending(false);
      }
      return;
    }
    if (mode !== 'send' || inFlight.current || !sender || sender.canWrite !== true) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    try {
      if (!previous.current) {
        const requestKey = Date.now() + '.' + crypto.randomUUID();
        const { buildCidContent } = await import('./mail-rich-content');
        const rich = buildCidContent(
          {
            ...draft,
            signature,
            cleanQuotedHtml: kind === 'forward' && original ? originalQuote(original) : null,
          },
          requestKey,
        );
        const local = draft.localAttachments ?? [];
        if (local.reduce((sum, { size }) => sum + (size ?? 0), 0) > 2_100_000) {
          throw new Error('附件超过当前发送大小限制，请减少附件。');
        }
        const files: MailSendFile[] = [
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
        const recipientList = (value: string) =>
          mailRecipients(value).map((entry) => recipientIdentity(entry, draft.recipientNames));
        const payload: MailSendRequest = {
          kind,
          requestKey,
          subject: draft.name,
          body: rich.html,
          files,
          ...(trackingRequested && sender.canTrack ? { tracking: true } : {}),
          to: recipientList(draft.to),
          cc: recipientList(draft.cc),
          bcc: recipientList(draft.bcc),
          ...(original ? { thread, message: original.id } : {}),
        };
        if (new Blob([JSON.stringify(payload)]).size > 2_900_000) {
          throw new Error('正文与附件超过当前发送大小限制，请减少附件。');
        }
        previous.current = payload;
      }
      if (composer.localDraftId) {
        // Keep the request key before network I/O so opening this draft again
        // cannot silently turn an uncertain delivery into a fresh send.
        try {
          await onPersistDraftAttempt({
            ...composer,
            accountId: sender.id,
            draft: { ...draft, signature },
            retryPayload: previous.current,
            sendError: '请先查看「已发送」；再次发送会使用同一发送编号。',
          });
        } catch {
          throw new Error('无法保存本地发送状态，邮件尚未发送。');
        }
      }
      if (!uncertain && undoSendSeconds > 0 && onScheduleSend) {
        onScheduleSend({
          accountId: sender.id,
          payload: previous.current,
          draft,
          composer,
          seconds: undoSendSeconds,
        });
        return;
      }
      const result = (await sendNylasMessage(sender.id, previous.current)) as { sent?: boolean } | null;
      if (result?.sent !== true) throw Object.assign(new Error(), { code: 'invalid_response' });
      onSent({ accountId: sender.id, kind, thread });
    } catch (cause: unknown) {
      const code =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code?: unknown }).code)
          : '';
      const msg = cause instanceof Error ? cause.message : '';
      if (
        [
          'provider_unavailable',
          'provider_rejected',
          'invalid_response',
          'mail_send_expired',
        ].includes(code)
      ) {
        setUncertain(true);
        setError(
          code === 'mail_send_expired'
            ? msg
            : '未能确认发送结果。请先查看「已发送」；再次点击发送会使用同一发送编号。',
        );
      } else {
        setError(msg || '无法准备邮件，请检查附件。');
      }
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <Modal
      title={titles[kind]}
      close={() => {
        if (!inFlight.current) onClose();
      }}
      width="wide"
      headerVariant="gradient"
      dismissDisabled={pending}
      contentClassName="mx-mail-compose-dialog"
    >
      <MailComposeForm
        live
        localDraftEnabled
        readOnlyFields={uncertain}
        draft={{
          ...draft,
          signature,
          saving: pending,
          saveError: error || (sender?.canWrite ? '' : '此邮箱不可发信，可保存为本地草稿。'),
        }}
        sendDisabled={sender?.canWrite !== true}
        accounts={writableAccounts}
        sender={sender ?? account}
        directory={draft.recipientNames ?? {}}
        onSenderChange={selectSender}
        onChange={change}
        onDeliver={(mode) => void deliver(mode)}
        quotedPreview={
          kind === 'forward' &&
          original && (
            <>
              <p>转发将包含原邮件正文和附件。</p>
              <ProviderMailBody body={original.body} snippet={original.snippet} />
            </>
          )
        }
      />
    </Modal>
  );
}
