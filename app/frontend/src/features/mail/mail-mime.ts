import { createMimeMessage } from 'mimetext/browser';
import { buildCidContent, type MailCidMessageInput } from './mail-rich-content';
import { mailRecipients, recipientIdentity } from './mail-recipients';
import { readLocalAttachment, type LocalMailAttachmentEntry } from './mail-local-attachments';

export interface LocalEmlMessage extends MailCidMessageInput {
  fromEmail?: string | null;
  fromName?: string | null;
  to?: string | null;
  cc?: string | null;
  name?: string | null;
  recipientNames?: Record<string, string>;
  localAttachments?: LocalMailAttachmentEntry[];
  date?: string;
  clock?: string;
}

const cleanHeader = (value: unknown): string =>
  String(value ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim();

const wrapBase64 = (data: string): string => data.match(/.{1,76}/g)?.join('\r\n') || '';

const mailbox = (
  address: string,
  names?: Record<string, string>,
): { addr: string; name: string } => {
  const { email, name } = recipientIdentity(address, names);
  return { addr: cleanHeader(email), name: cleanHeader(name) };
};

const mailboxes = (
  value: string | null | undefined,
  names?: Record<string, string>,
): Array<{ addr: string; name: string }> =>
  mailRecipients(value)
    .map((address) => mailbox(address, names))
    .filter(({ addr }) => Boolean(addr));

async function fileBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export async function buildLocalEml(message: LocalEmlMessage): Promise<string> {
  const namespace = Array.from(crypto.getRandomValues(new Uint32Array(4)), (x) =>
    x.toString(16).padStart(8, '0'),
  ).join('');
  const content = buildCidContent(message, namespace);
  const mime = createMimeMessage();
  mime.setSender({
    addr: cleanHeader(message.fromEmail),
    name: cleanHeader(message.fromName),
  });
  const to = mailboxes(message.to, message.recipientNames);
  const cc = mailboxes(message.cc, message.recipientNames);
  if (to.length) mime.setTo(to);
  if (cc.length) mime.setCc(cc);
  // Bcc belongs to the delivery envelope, not a portable MIME copy.
  mime.setSubject(cleanHeader(message.name) || '无主题');
  const bodies: Array<[string, string]> = [
    ['text/plain', content.text],
    ['text/html', content.html],
  ];
  for (const [contentType, data] of bodies) {
    mime.addMessage({ contentType, data: wrapBase64(mime.toBase64(data)), encoding: 'base64' });
  }
  for (const { cid, data, contentType, filename } of content.inline) {
    mime.addAttachment({
      inline: true,
      filename,
      contentType,
      data: wrapBase64(data),
      headers: { 'Content-ID': cid },
    });
  }
  for (const entry of message.localAttachments || []) {
    const blob = await readLocalAttachment(entry);
    mime.addAttachment({
      filename: cleanHeader(entry.name).replace(/["\\]/g, '_') || 'attachment',
      contentType: /^[\w.+-]+\/[\w.+-]+$/.test(blob.type)
        ? blob.type
        : 'application/octet-stream',
      data: wrapBase64(await fileBase64(blob)),
    });
  }
  return mime.asRaw().replace(
    /^Content-Type: multipart\/related(?=; boundary=)/gim,
    // MIMEText places the plain/HTML alternative first in this related part.
    'Content-Type: multipart/related; type="multipart/alternative"',
  );
}

export async function downloadLocalEml(message: LocalEmlMessage): Promise<void> {
  const raw = await buildLocalEml(message);
  const url = URL.createObjectURL(new Blob([raw], { type: 'message/rfc822' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'facai-local-mail.eml';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
