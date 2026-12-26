import { readMailAttachment, readMailInlineImage } from '@/services/integrations/mail';
import type { MailSendFile } from '@/services/http-client';
import type { LiveMailOriginalMessage } from './mail-original-quote';

export const mailSendRawFileLimit = 18_000_000;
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

export function rawFileBytes(base64: string): number {
  return (base64.length * 3) / 4 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
}

export async function prepareMailForwardFiles(
  account: string,
  thread: string,
  original: LiveMailOriginalMessage,
  inlineCids: readonly string[],
  outgoing: MailSendFile[],
  signal?: AbortSignal,
  onProgress?: (done: number, total: number) => void,
): Promise<MailSendFile[]> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  try {
    controller.signal.throwIfAborted();
    return await collectForwardFiles(
      account, thread, original, inlineCids, outgoing, controller.signal,
      (done, total) => { if (!controller.signal.aborted) onProgress?.(done, total); },
    );
  } finally {
    // If either parallel attachment fails, stop its sibling before the user
    // retries. Keep the first actual failure, not the induced second abort.
    controller.abort();
    signal?.removeEventListener('abort', abort);
  }
}

async function collectForwardFiles(
  account: string,
  thread: string,
  original: LiveMailOriginalMessage,
  inlineCids: readonly string[],
  outgoing: MailSendFile[],
  signal: AbortSignal,
  onProgress: (done: number, total: number) => void,
): Promise<MailSendFile[]> {
  const attachments = original.attachments ?? [];
  if ((original.files?.length ?? 0) > attachments.length) {
    throw new Error('原邮件的附件信息不完整。请重新打开原邮件，确认附件后再转发。');
  }
  let total = outgoing.reduce((sum, part) => sum + rawFileBytes(part.content), 0);
  if (total + attachments.reduce((sum, { byteSize }) => sum + (byteSize ?? 0), 0) > mailSendRawFileLimit) {
    throw new Error(attachmentSizeError);
  }
  if (outgoing.length + attachments.length + inlineCids.length > mailSendFileCountLimit) {
    throw new Error('原邮件附件数量超过当前发送上限，邮件未发送。');
  }

  const originals: MailSendFile[] = [];
  let done = 0;
  const partCount = attachments.length + inlineCids.length;
  const progressed = () => onProgress(++done, partCount);
  onProgress(0, partCount);
  const download = async (
    { id, filename, contentType, byteSize }: (typeof attachments)[number],
    limit: number,
  ) => {
    signal.throwIfAborted();
    let file: Blob;
    try {
      file = await readMailAttachment(account, thread, original.id, id, signal, limit);
    } catch (cause) {
      signal.throwIfAborted();
      const reason = cause instanceof Error ? cause.message : '下载失败';
      throw new Error(`无法附加原邮件文件「${filename}」：${reason}。邮件未发送。`, { cause });
    }
    if (typeof byteSize === 'number' && byteSize > 0 && file.size !== byteSize) {
      throw new Error(`原邮件附件「${filename}」下载不完整，邮件未发送。请重新打开原邮件后重试。`);
    }
    if (file.size > limit) throw new Error(attachmentSizeError);
    const content = await fileBase64(file);
    signal.throwIfAborted();
    progressed();
    return {
      size: file.size,
      part: {
        filename: filename.replace(/[\u0000-\u001f\u007f/\\]/g, '_') || 'attachment',
        content_type: contentType || 'application/octet-stream',
        content,
        content_id: null,
      },
    };
  };
  const declared = (file: (typeof attachments)[number] | undefined) =>
    file && typeof file.byteSize === 'number' && file.byteSize > 0 ? file.byteSize : 0;
  // Reserve exact byte budgets for at most two known-size files. Unknown-size
  // files and inline images remain sequential under the shared budget.
  for (let i = 0; i < attachments.length;) {
    const first = attachments[i];
    const second = attachments[i + 1];
    const a = declared(first);
    const b = declared(second);
    const remaining = mailSendRawFileLimit - total;
    if (remaining <= 0) throw new Error(attachmentSizeError);
    const two = a > 0 && b > 0;
    if (a + (two ? b : 0) > remaining) throw new Error(attachmentSizeError);
    const results = two
      ? await Promise.all([download(first, a), download(second, b)])
      : [await download(first, a || remaining)];
    for (const result of results) {
      total += result.size;
      originals.push(result.part);
    }
    i += results.length;
  }

  for (const [index, cid] of inlineCids.entries()) {
    let result: unknown;
    try {
      result = await readMailInlineImage(account, thread, original.id, cid, signal, 'forward');
    } catch {
      signal.throwIfAborted();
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
    progressed();
  }
  return [...outgoing, ...originals];
}
