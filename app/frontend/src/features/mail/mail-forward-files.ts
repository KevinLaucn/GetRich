import { readNylasAttachment, readNylasInlineImage } from '@/services/integrations/nylas';
import type { MailSendFile } from '@/services/http-client';
import type { LiveMailOriginalMessage } from './mail-original-quote';

export const mailSendRawFileLimit = 2_100_000;
const mailSendFileCountLimit = 40;
const attachmentSizeError = '正文与附件超过当前发送大小限制，邮件未发送。';
const inlineFormat = /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z\d+/]+={0,2})$/i;

export function fileBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      resolve(result.split(',', 2)[1] ?? '');
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.onabort = () => reject(new Error('读取文件已中止'));
    reader.readAsDataURL(file);
  });
}

function rawFileBytes(base64: string): number {
  return (base64.length * 3) / 4 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
}

export async function prepareMailForwardFiles(
  account: string,
  thread: string,
  original: LiveMailOriginalMessage,
  inlineCids: readonly string[],
  outgoing: MailSendFile[],
  signal?: AbortSignal,
): Promise<MailSendFile[]> {
  const attachments = original.attachments ?? [];
  if ((original.files?.length ?? 0) > attachments.length) {
    throw new Error('原邮件的附件信息不完整。请重新打开原邮件，确认附件后再转发。');
  }
  let total = outgoing.reduce((sum, part) => sum + rawFileBytes(part.content), 0);
  if (total + attachments.reduce((sum, { byteSize }) => sum + (byteSize ?? 0), 0) > mailSendRawFileLimit) {
    throw new Error(attachmentSizeError);
  }
  if (outgoing.length + attachments.length > mailSendFileCountLimit || inlineCids.length > mailSendFileCountLimit) {
    throw new Error('原邮件附件数量超过当前发送上限，邮件未发送。');
  }

  const originals: MailSendFile[] = [];
  // One source download at a time with an aggregate budget. Prepare the
  // immutable bytes before recording a send request; retry it verbatim.
  for (const { id, filename, contentType, byteSize } of attachments) {
    let file: Blob;
    const remaining = mailSendRawFileLimit - total;
    try {
      file = await readNylasAttachment(account, thread, original.id, id, signal, remaining);
    } catch (cause) {
      signal?.throwIfAborted();
      const reason = cause instanceof Error ? cause.message : '下载失败';
      throw new Error(`无法附加原邮件文件「${filename}」：${reason}。邮件未发送。`);
    }
    if (typeof byteSize === 'number' && byteSize > 0 && file.size !== byteSize) {
      throw new Error(`原邮件附件「${filename}」下载不完整，邮件未发送。请重新打开原邮件后重试。`);
    }
    if (file.size > remaining) throw new Error(attachmentSizeError);
    total += file.size;
    originals.push({
      filename: filename.replace(/[\u0000-\u001f\u007f/\\]/g, '_') || 'attachment',
      content_type: contentType || 'application/octet-stream',
      content: await fileBase64(file),
      content_id: null,
    });
  }

  for (const [index, cid] of inlineCids.entries()) {
    let result: unknown;
    try {
      result = await readNylasInlineImage(account, thread, original.id, cid, signal, 'forward');
    } catch {
      signal?.throwIfAborted();
      throw new Error('无法附加原邮件的内嵌图片，邮件未发送。请重新打开原邮件后重试。');
    }
    const url = (result as { url?: unknown } | null)?.url;
    const match = typeof url === 'string' ? inlineFormat.exec(url) : null;
    if (!match || match[2].length % 4 !== 0) {
      throw new Error('原邮件的内嵌图片格式不可用，邮件未发送。');
    }
    const [, type, data] = match;
    // A matching byte sequence is not proof that two MIME parts are the
    // same. Never turn an expressly listed attachment into an inline-only part.
    total += rawFileBytes(data);
    if (total > mailSendRawFileLimit) throw new Error(attachmentSizeError);
    if (outgoing.length + originals.length >= mailSendFileCountLimit) {
      throw new Error('原邮件附件数量超过当前发送上限，邮件未发送。');
    }
    originals.push({
      filename: `forwarded-inline-${index + 1}.${type.split('/')[1]}`,
      content_type: type,
      content: data,
      content_id: cid,
    });
  }
  return [...outgoing, ...originals];
}
