import { NylasError } from '../../integrations/nylas/client.mjs';

// Nylas caps JSON sends at 3 MB including base64 and envelope.
export const maxMailSendBytes = 2_900_000;
const fail = () => {
  throw new NylasError('invalid_mail_input');
};
const oneLine = (value, maximum) =>
  typeof value === 'string' && value.length <= maximum && !/[\x00-\x1f\x7f]/.test(value);
const mime = (value) =>
  typeof value === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(value)
    ? value
    : 'application/octet-stream';
const contentId = (value) => {
  const id = typeof value === 'string' ? value.replace(/^<|>$/g, '') : '';
  return /^[\w.@+-]{1,256}$/.test(id) ? id : null;
};

const size = (value) => Buffer.byteLength(JSON.stringify(value));
function checkSize(value) {
  if (size(value) > maxMailSendBytes) throw new NylasError('mail_size_limit');
}

export async function sendScopedMail({ client, settings, account, input, resolveMessage, now, tracking, onSent }) {
  const { kind, subject, body, requestKey, thread, message, files = [] } = input;
  const key =
    typeof requestKey === 'string' &&
    /^(\d{13})\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(requestKey);
  if (
    !key ||
    !['new', 'reply', 'forward'].includes(kind) ||
    !oneLine(subject, 998) ||
    typeof body !== 'string' ||
    !body.trim() ||
    !Array.isArray(files) ||
    files.length > 40
  )
    fail();
  const age = now() - Number(key[1]);
  if (age < -60_000 || age >= 55 * 60_000) throw new NylasError('mail_send_expired');

  const seen = new Set();
  function recipients(field) {
    const entries = input[field] ?? [];
    if (!Array.isArray(entries) || entries.length > 50) fail();
    return entries
      .map((entry) => {
        const { email, name } = entry ?? {};
        if (
          !oneLine(email, 320) ||
          !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;.]+$/.test(email) ||
          (name != null && !oneLine(name, 400))
        )
          fail();
        return { email, ...(name ? { name } : {}) };
      })
      .filter(({ email }) => {
        const normalized = email.toLowerCase();
        if (seen.has(normalized)) return false;
        seen.add(normalized);
        return true;
      });
  }
  const to = recipients('to');
  if (!to.length) fail();
  const payload = { to, cc: recipients('cc'), bcc: recipients('bcc'), subject, body };
  // Use only the authorized mailbox address or one of its saved Send-As aliases.
  const allowedAliases = Array.isArray(account.aliases) ? account.aliases.map((a) => a.toLowerCase()) : [];
  const requestedFrom = typeof input.fromEmail === 'string' ? input.fromEmail.trim().toLowerCase() : '';
  const senderAddress =
    requestedFrom && allowedAliases.includes(requestedFrom) ? requestedFrom : account.email;
  const senderName = account.senderName && oneLine(account.senderName, 200) ? account.senderName : '';
  if ((senderName || (senderAddress && senderAddress !== account.email)) && senderAddress) {
    payload.from = [{ email: senderAddress, ...(senderName ? { name: senderName } : {}) }];
  }
  if (
    account.replyTo &&
    oneLine(account.replyTo, 320) &&
    /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;.]+$/.test(account.replyTo)
  ) {
    payload.reply_to = [{ email: account.replyTo, ...(senderName ? { name: senderName } : {}) }];
  }
  const attachments = files.map((file) => {
    if (
      !oneLine(file?.filename, 255) ||
      !file.filename ||
      typeof file.content !== 'string' ||
      file.content.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(file.content) ||
      (file.content_id != null && !contentId(file.content_id))
    )
      fail();
    return {
      filename: file.filename,
      content: file.content,
      content_type: mime(file.content_type),
      ...(file.content_id ? { content_id: contentId(file.content_id) } : {}),
    };
  });
  if (attachments.length) payload.attachments = attachments;
  checkSize(payload);

  if (kind !== 'new') {
    const { providerId, providerThread } = resolveMessage(message, thread);
    const { data: original } = await client.message(settings, account.id, providerId);
    if (original?.id !== providerId || original.thread_id !== providerThread)
      throw new NylasError('provider_not_found');
    if (kind === 'reply') {
      const imap = ['imap', 'icloud', 'yahoo'].includes(account.provider);
      const replyTo = imap
        ? original.headers?.find(({ name }) => name?.toLowerCase() === 'message-id')?.value
        : providerId;
      if (!replyTo || !oneLine(replyTo, 998)) throw new NylasError('mail_reply_unavailable');
      payload.reply_to_message_id = replyTo;
    } else {
      // Forward is a new message. Reattach the original files from this grant
      // without accepting caller-supplied provider attachment identifiers.
      const originals = Array.isArray(original.attachments) ? original.attachments : [];
      if (originals.length + attachments.length > 40) throw new NylasError('mail_size_limit');
      if (originals.length) payload.attachments = attachments;
      for (const file of originals) {
        if (typeof file?.id !== 'string' || !file.id) throw new NylasError('invalid_response');
        const remaining = Math.floor(((maxMailSendBytes - size(payload) - 1024) * 3) / 4);
        if (remaining <= 0 || file.size > remaining) throw new NylasError('mail_size_limit');
        const bytes = await client.downloadAttachment(
          settings,
          account.id,
          providerId,
          file.id,
          remaining,
        );
        const cid = contentId(file.content_id);
        attachments.push({
          filename: oneLine(file.filename, 255) && file.filename ? file.filename : 'attachment',
          content_type: mime(file.content_type),
          content: bytes.toString('base64'),
          ...(cid ? { content_id: cid } : {}),
        });
        checkSize(payload);
      }
    }
  }
  let receipt;
  if (input.tracking === true) {
    if (!tracking) throw new NylasError('mail_tracking_unavailable');
    receipt = await tracking.prepare(settings, account, requestKey);
    payload.body += `<img src="${receipt.pixelUrl}" width="1" height="1" alt="" />`;
  }
  checkSize(payload);
  const result = await client.sendMessage(settings, account.id, payload, requestKey);
  if (typeof result?.data?.id !== 'string' || !result.data.id)
    throw new NylasError('invalid_response');
  if (receipt) {
    try { await receipt.confirm(result.data); } catch {
      // Send was attempted. Allow only same-key retry, not a new send.
      throw new NylasError('provider_unavailable');
    }
  }
  await onSent?.(result.data);
  return { sent: true };
}
