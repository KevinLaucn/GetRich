import { createMimeMessage } from 'mimetext/browser';
import { buildCidContent } from './mail-rich-content';
import { mailRecipients, recipientIdentity } from './mail-recipients';
import { readLocalAttachment } from './mail-local-attachments';

const cleanHeader = (value) =>
  String(value ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim();
const wrapBase64 = (data) => data.match(/.{1,76}/g)?.join('\r\n') || '';
const mailbox = (address, names) => {
  const { email, name } = recipientIdentity(address, names);
  return { addr: cleanHeader(email), name: cleanHeader(name) };
};
const mailboxes = (value, names) =>
  mailRecipients(value)
    .map((address) => mailbox(address, names))
    .filter(({ addr }) => addr);

async function fileBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export async function buildLocalEml(message) {
  const namespace = Array.from(crypto.getRandomValues(new Uint32Array(4)), (x) =>
    x.toString(16).padStart(8, '0'),
  ).join('');
  const content = buildCidContent(message, namespace);
  const mime = createMimeMessage();
  mime.setSender({ addr: cleanHeader(message.fromEmail), name: cleanHeader(message.fromName) });
  const to = mailboxes(message.to, message.recipientNames);
  const cc = mailboxes(message.cc, message.recipientNames);
  if (to.length) mime.setTo(to);
  if (cc.length) mime.setCc(cc);
  // Bcc belongs to the delivery envelope, not a portable MIME copy.
  mime.setSubject(cleanHeader(message.name) || '无主题');
  for (const [contentType, data] of [
    ['text/plain', content.text],
    ['text/html', content.html],
  ]) {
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
      contentType: /^[\w.+-]+\/[\w.+-]+$/.test(blob.type) ? blob.type : 'application/octet-stream',
      data: wrapBase64(await fileBase64(blob)),
    });
  }
  return mime.asRaw().replace(
    /^Content-Type: multipart\/related(?=; boundary=)/gim,
    // MIMEText places the plain/HTML alternative first in this related part.
    'Content-Type: multipart/related; type="multipart/alternative"',
  );
}

export async function downloadLocalEml(message) {
  const raw = await buildLocalEml(message);
  const url = URL.createObjectURL(new Blob([raw], { type: 'message/rfc822' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'facai-local-mail.eml';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
