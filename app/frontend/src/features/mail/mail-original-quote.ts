import { formatDateTime } from '@/lib/datetime';
import type { MailAttachmentMeta, MailContact } from '@/services/http-client';
import { cleanMailHtml } from './clean-mail-html';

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
  bodyMissing?: boolean;
  truncated?: boolean;
  inlineIds?: string[];
  attachments?: MailAttachmentMeta[];
  files?: string[];
}

function names(contacts: readonly MailContact[]): string {
  return contacts.map(({ name, email }) => {
    if (!email) return name;
    return name && name !== email ? `${name} <${email}>` : email;
  }).filter(Boolean).join(', ');
}

export function buildMailOriginalQuote(
  original: LiveMailOriginalMessage,
  mode: 'reply' | 'forward',
) {
  const forwarded = mode === 'forward';
  const inlineCids = new Set<string>();
  const unavailableCids = new Set<string>();
  const { clean } = cleanMailHtml(original.body || '', {
    // Never forward a remote resource or replay an old tracking pixel. CID
    // resources are kept only for forwards, where the bytes also travel.
    imageSource: (source) => {
      if (!forwarded || !/^cid:/i.test(source)) return null;
      const cid = source.slice(4).replace(/^<|>$/g, '');
      if (!original.inlineIds?.includes(cid)) {
        unavailableCids.add(cid);
        return null;
      }
      inlineCids.add(cid);
      return 'cid:' + cid;
    },
  });
  if (!clean.body.hasChildNodes() && original.snippet) clean.body.append(original.snippet);
  if (original.truncated || original.bodyMissing) {
    clean.body.append(clean.createElement('br'), '[Original excerpt]');
  }
  const from = names(original.from);
  // This is part of the outgoing email, not the localized GetRich UI.
  const date = formatDateTime(original.timestamp, 'full', {
    locale: 'en-US',
    timeFormat: '12h',
    timeZone: 'UTC',
  });
  const header = clean.createElement('div');
  if (forwarded) {
    header.append('---------- Forwarded message ---------', clean.createElement('br'));
    const headings = [
      ['From', from], ['Date', date], ['Subject', original.subject],
      ['To', names(original.to)], ['Cc', names(original.cc)],
    ];
    for (const [label, value] of headings) {
      if (!value) continue;
      const heading = clean.createElement('strong');
      heading.textContent = label + ':';
      header.append(heading, ' ' + value, clean.createElement('br'));
    }
  } else {
    header.append(
      date && from ? `On ${date}, ${from} wrote:` : from ? `${from} wrote:` : 'Original message:',
    );
  }
  header.append(clean.createElement('br'));
  clean.body.prepend(header);
  return { body: clean.body, inlineCids: [...inlineCids], unavailableCids: [...unavailableCids] };
}
