import type { LiveMailComposerSpec } from './LiveMailComposer';
import type { StoredMailDraft } from './local-mail-drafts';
import { mailRecipients, recipientIdentity } from './mail-recipients';
import type { MailDraft, MailDraftWrite } from '@/generated/api/types.gen';

export type ProviderDraftVersion = Pick<MailDraft, 'id' | 'revision'>;

export function providerDraftWrite(row: StoredMailDraft): MailDraftWrite | null {
  const { composer, remote } = row;
  const { draft } = composer;
  // This is intentionally a lossless text-only lane. IndexedDB retains rich
  // content, local files, forward sources, explicit signatures and send state.
  if (!draft || composer.retryPayload || composer.remoteDraftConflict || composer.kind === 'forward'
    || draft.files.length || draft.localAttachments?.length || draft.signature || draft.quotedText
    || draft.imagePending || composer.accountId !== composer.localDraftMailbox) return null;
  if (draft.editorState) {
    try {
      const node = (value: unknown): boolean => {
        if (!value || typeof value !== 'object') return false;
        const v = value as { type?: string; children?: unknown[]; format?: string | number; style?: string; indent?: number; direction?: string | null };
        if (v.format || v.style || v.indent || (v.direction && v.direction !== 'ltr')) return false;
        return v.type === 'text' || v.type === 'linebreak' ||
          (v.type === 'root' || v.type === 'paragraph') && Array.isArray(v.children) && v.children.every(node);
      };
      if (!node(JSON.parse(draft.editorState).root)) return null;
    } catch {
      return null;
    }
  }
  const recipients = (value: string) => mailRecipients(value).map((entry) => {
    const contact = recipientIdentity(entry, draft.recipientNames);
    return { email: contact.email, name: contact.name ?? '' };
  });
  const to = recipients(draft.to);
  const cc = recipients(draft.cc);
  const bcc = recipients(draft.bcc);
  if ([...to, ...cc, ...bcc].some(({ email }) => !/^[^\s@,<>;]+@[^\s@,<>;]+\.[^\s@,<>;]+$/.test(email))) return null;
  const reply = composer.kind === 'reply' && composer.thread && composer.original
    ? { thread: composer.thread, replyMessage: composer.original.id } : {};
  if (composer.kind === 'reply' && !reply.thread) return null;
  return {
    localId: row.id,
    ...(remote ? { id: remote.id, revision: remote.revision } : {}),
    ...reply,
    content: {
      subject: draft.name,
      text: draft.body,
      to,
      cc,
      bcc,
      ...(draft.fromEmail ? { fromEmail: draft.fromEmail } : {}),
    },
  };
}

export function sameProviderDraft(remote: MailDraft, input: MailDraftWrite): boolean {
  const addresses = (rows: { email: string }[]) => rows.map(({ email }) => email.trim().toLowerCase()).join(',');
  const normalizeText = (value: string) => value.replace(/\r\n/g, '\n').trim();
  return !remote.readOnly && remote.content.subject === input.content.subject &&
    normalizeText(remote.content.text) === normalizeText(input.content.text) &&
    (remote.content.fromEmail ?? '').trim().toLowerCase() === (input.content.fromEmail ?? '').trim().toLowerCase() &&
    (['to', 'cc', 'bcc'] as const).every((field) => addresses(remote.content[field]) === addresses(input.content[field]));
}

export function resumeProviderDraft(
  row: MailDraft,
  mailbox: string,
  original?: LiveMailComposerSpec['original'],
): LiveMailComposerSpec | null {
  if (row.readOnly || !row.localId || (row.replyMessage && !original)) return null;
  const kind = row.replyMessage ? 'reply' : 'new';
  const { content } = row;
  return {
    kind, localDraftMailbox: mailbox, accountId: mailbox, localDraftId: row.localId,
    thread: row.thread ?? undefined,
    original,
    remoteDraftVersion: { id: row.id, revision: row.revision },
    draft: {
      kind, name: content.subject, body: content.text, files: [],
      ...(content.fromEmail ? { fromEmail: content.fromEmail } : {}),
      to: content.to.map(({ email }) => email).join(', '),
      cc: content.cc.map(({ email }) => email).join(', '),
      bcc: content.bcc.map(({ email }) => email).join(', '),
      recipientNames: Object.fromEntries([...content.to, ...content.cc, ...content.bcc]
        .filter(({ name }) => name).map(({ email, name }) => [email.toLowerCase(), name])),
    },
  };
}
