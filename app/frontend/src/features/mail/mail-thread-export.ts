import { desktopPlatform } from '@/lib/platform';
import { getMemoryCacheScope } from '@/lib/query-client';
import type { MailAttachmentMeta, MailMessageDetail, MailThreadResponse } from '@/services/http-client';
import { readMailAttachment, readMailMessage, readMailThread } from '@/services/integrations/mail';
import { dateFields } from './mail-time';

export interface ThreadExportContext {
  target: string;
  originalOnly: boolean;
  subject: string;
  messages: MailMessageDetail[];
  cursor: string | null;
  incomplete: boolean;
}

export type MailExportAction = { action: 'single'; id: string } | { action: 'thread' | 'open' };

const saving = new Set<string>();
const missing = '附件信息不完整，请联网后重新打开邮件。';
const changed = '会话已变更，请重新打开邮件。';
const incomplete = '无法确认完整会话，请联网后重新打开邮件再试。';

export function isExportArchivePage(page: MailThreadResponse & { isDiskSnapshot?: boolean }) {
  return page.source === 'archive' && !page.isDiskSnapshot && !page.refreshing &&
    !page.nextCursor?.startsWith('sqlite-thread:');
}

type ExportMessage = Pick<MailMessageDetail, 'id' | 'originalThreadId' | 'attachments' | 'files'> & {
  attachmentsDeferred?: boolean;
};

function directoryId(message: MailMessageDetail, target: string) {
  return message.conversationId || message.originalThreadId || target;
}

export async function exportMailFiles(
  context: ThreadExportContext,
  scope: string,
  account: string,
  messageId: string,
  attachments: MailAttachmentMeta[],
  request: MailExportAction,
  signal: AbortSignal,
) {
  const { target, originalOnly, messages } = context;
  const current = messages.find(m => m.id === messageId);
  if (!current) throw new Error(missing);
  const thread = directoryId(current, target);
  const lock = JSON.stringify([scope, account, thread]);
  if (saving.has(lock)) throw new Error('此会话正在保存附件。');
  saving.add(lock);
  const check = () => {
    signal.throwIfAborted();
    if (getMemoryCacheScope() !== scope) throw new Error('账号已切换，请重新打开邮件。');
  };
  let count = 0;
  try {
    check();
    const session = await desktopPlatform.mailExportSession();
    // The first page contains the newest messages. Resolve the date before the
    // first write, retaining only attachment metadata as we visit older pages.
    const pending: ExportMessage[] = [];
    const seen = new Set<string>();
    let earliest = Infinity;
    let partial = context.incomplete;
    const collect = (rows: MailMessageDetail[]) => {
      for (const row of rows) {
        if (row.id.startsWith('optimistic:')) continue;
        if (directoryId(row, target) !== thread ||
            (originalOnly && row.originalThreadId && row.originalThreadId !== target)) throw new Error(changed);
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        earliest = Math.min(earliest, row.timestamp ?? NaN);
        if (request.action !== 'thread') continue;
        const deferred = 'attachmentsDeferred' in row && row.attachmentsDeferred === true;
        if (row.id === messageId || deferred || row.files.length || row.attachments.length) {
          pending.push({ id: row.id, originalThreadId: row.originalThreadId, files: row.files,
            attachments: row.attachments, attachmentsDeferred: deferred });
        }
      }
    };
    if (request.action !== 'open') {
      collect(messages);
      const cursors = new Set<string>();
      let cursor = context.cursor;
      while (cursor && (request.action === 'thread' || !partial)) {
        check();
        if (cursors.has(cursor)) throw new Error(changed);
        cursors.add(cursor);
        let page: MailThreadResponse;
        try {
          page = await readMailThread(account, target, cursor, signal, false, originalOnly ? 'original_thread' : 'conversation');
        } catch (reason) {
          check();
          const status = (reason as { status?: number } | null)?.status;
          if (status === 401 || status === 403 || status === 404) throw reason;
          partial = true;
          break;
        }
        if (!isExportArchivePage(page) || !page.messages.length) partial = true;
        collect(page.messages);
        cursor = page.nextCursor;
      }
    }
    const date = partial ? '' : dateFields(earliest).date ?? '';
    const processMessage = async (message: ExportMessage) => {
      check();
      const original = message.originalThreadId || target;
      let files = message.id === messageId ? attachments : message.attachments;
      if ((message.id !== messageId && message.attachmentsDeferred) ||
          (request.action === 'thread' && message.files.length > files.length) ||
          files.some(file => !file.assetRef || !file.sourceRevision || !file.authGeneration)) {
        const detail = await readMailMessage(account, original, message.id, signal);
        if (detail.message.id !== message.id ||
            (detail.message.originalThreadId && detail.message.originalThreadId !== original) ||
            (detail.message.conversationId && detail.message.conversationId !== thread)) throw new Error(changed);
        files = detail.message.attachments;
        if (detail.message.files.length > files.length ||
            ('attachmentsDeferred' in detail.message && detail.message.attachmentsDeferred)) throw new Error(missing);
      }
      for (const file of files) {
        if (request.action === 'single' && file.id !== request.id) continue;
        check();
        const { assetRef, sourceRevision, authGeneration, filename } = file;
        if (!assetRef || !sourceRevision || !authGeneration || !file.id) throw new Error(missing);
        const item = {
          mailbox: account, thread, date, subject: context.subject,
          messageId: message.id, assetId: assetRef, sourceRevision, authGeneration, filename,
        };
        const open = request.action === 'open';
        if (!await desktopPlatform.exportMailAttachment(session, item, open)) {
          check();
          if (open) throw new Error('请先保存附件。');
          const blob = await readMailAttachment(account, original, message.id, file.id, signal, 32 * 1024 * 1024);
          const bytes = new Uint8Array(await blob.arrayBuffer());
          check();
          if (file.byteSize != null && bytes.length !== file.byteSize) throw new Error('原件大小不一致，请重新打开邮件。');
          const stored = await desktopPlatform.writeAttachmentCache({
            ...item, exportSession: session, variant: 'original', partKind: 'att',
            mimeType: file.contentType || 'application/octet-stream', bytes,
          });
          check();
          if (!stored || !await desktopPlatform.exportMailAttachment(session, item)) {
            throw new Error('无法保存原件，请检查授权、磁盘空间及附件缓存上限。');
          }
        }
        count++;
        if (request.action !== 'thread') return;
      }
    };
    if (request.action === 'thread') {
      for (const message of pending) await processMessage(message);
      if (partial) throw new Error(incomplete);
    } else {
      await processMessage(current);
    }
    check();
    if (!count) throw new Error(missing);
    return count;
  } catch (reason) {
    const detail = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '无法保存附件。';
    throw new Error(count ? `已保存 ${count} 个附件，其余未完成。${detail}` : detail);
  } finally {
    saving.delete(lock);
  }
}
