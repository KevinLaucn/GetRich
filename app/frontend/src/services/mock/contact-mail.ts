import type { CrmMailListResponse, CrmMailThreadItem } from '../../generated/api/types.gen.ts';
import { parseDateTime } from '../../lib/datetime/index.ts';
import { addressKey, mailRecipients } from '../mail-addresses.ts';
import { scheduledFolder } from '../mail-routing.ts';
import { readDemoMail, type MailSeedMessage } from './mail-fixtures.ts';
import { demoMailAccounts } from './mail-accounts.ts';
import {
  demoThreadRouteId,
  groupMailRows,
  indexMailThreads,
  readMailThread,
} from './mail-threads.ts';

export function demoMailParticipants(query: string) {
  const own = new Set(demoMailAccounts.map((account) => addressKey(account.email)));
  const items = new Map<string, { email: string; name: string }>();
  for (const row of readDemoMail()) {
    if (['草稿', scheduledFolder, '垃圾邮件', '废纸篓'].includes(row.folder)) continue;
    for (const [field, name] of [
      [row.fromEmail, row.from],
      [row.to, row.toName],
      [row.cc ?? '', ''],
    ]) {
      for (const recipient of mailRecipients(field)) {
        const email = addressKey(recipient);
        if (!email.includes('@') || own.has(email) || items.has(email)) continue;
        if ((name + ' ' + email).toLowerCase().includes(query.toLowerCase())) {
          items.set(email, { email, name });
        }
      }
    }
  }
  return { items: [...items.values()], nextCursor: null };
}

function involves(message: MailSeedMessage, addresses: ReadonlySet<string>): boolean {
  return [message.fromEmail, message.to, message.cc]
    .flatMap(mailRecipients)
    .some((recipient) => addresses.has(addressKey(recipient)));
}

export function listDemoContactMail(
  emails: readonly string[],
  params: { accountId?: string; search?: string; cursor?: string; limit?: number } = {},
): CrmMailListResponse {
  const addresses = new Set(emails.map(addressKey).filter((address) => address.includes('@')));
  if (!addresses.size) return { threads: [], totalCount: 0 };
  const search = params.search?.trim().toLowerCase();
  const rows = readDemoMail().filter(
    (message) =>
      (!params.accountId || message.accountId === params.accountId) &&
      !['草稿', scheduledFolder, '垃圾邮件', '废纸篓'].includes(message.folder),
  );
  const index = indexMailThreads(rows);
  const matches: CrmMailThreadItem[] = [];
  for (const { mail, count, unread } of groupMailRows(index, rows)) {
    const messages = readMailThread(index, mail);
    if (!messages.some((m) => involves(m, addresses))) continue;
    if (search && !messages.some((m) => `${m.name} ${m.body}`.toLowerCase().includes(search)))
      continue;
    const time = parseDateTime(`${mail.date}T${mail.clock}`);
    matches.push({
      accountId: mail.accountId,
      thread: {
        id: demoThreadRouteId(mail),
        subject: mail.name,
        snippet: mail.body,
        participants: [],
        starred: messages.some((m) => m.star),
        hasAttachments: messages.some((m) => Boolean(m.files?.length)),
        timestamp: time ? Math.floor(time.date.getTime() / 1000) : null,
        unread,
        count,
      },
    });
  }
  matches.sort(
    (a, b) =>
      (b.thread.timestamp ?? 0) - (a.thread.timestamp ?? 0) ||
      b.thread.id.localeCompare(a.thread.id),
  );
  const start = params.cursor
    ? matches.findIndex(({ thread }) => thread.id === params.cursor) + 1
    : 0;
  const threads = matches.slice(start, start + Math.max(1, Math.min(50, params.limit ?? 25)));
  return {
    threads,
    totalCount: matches.length,
    nextCursor: start + threads.length < matches.length ? threads.at(-1)?.thread.id : null,
  };
}
