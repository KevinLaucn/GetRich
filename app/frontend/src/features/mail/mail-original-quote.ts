import { formatDateTime } from '@/lib/datetime';
import type { MailAttachmentMeta, MailContact } from '@/services/http-client';
import { cleanMailHtml } from './clean-mail-html';
import { inlineKey } from './mail-reader-document';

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
  let unsupportedEmbeddedImage = false;
  const { clean } = cleanMailHtml(original.body || '', {
    // Never forward a remote resource or replay an old tracking pixel. CID
    // resources are kept only for forwards, where the bytes also travel.
    imageSource: (source) => {
      if (!forwarded) return null;
      if (/^data:image\//i.test(source.trim())) unsupportedEmbeddedImage = true;
      if (!/^cid:/i.test(source.trim())) return null;
      const cid = inlineKey(source.trim());
      if (!cid || !original.inlineIds?.includes(cid)) {
        unavailableCids.add(cid || source.slice(4).replace(/^<|>$/g, ''));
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
  header.className = 'gmail_attr';
  header.setAttribute('dir', 'ltr');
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

  const container = clean.createElement('div');
  container.className = 'gmail_quote gmail_quote_container';
  const bodyNodes = Array.from(clean.body.childNodes);

  if (forwarded) {
    container.append(header, clean.createElement('br'), ...bodyNodes);
  } else {
    const blockquote = clean.createElement('blockquote');
    blockquote.className = 'gmail_quote';
    blockquote.setAttribute(
      'style',
      'margin:0px 0px 0px 0.8ex;border-left:1px solid;padding-left:1ex',
    );
    blockquote.append(...bodyNodes);
    container.append(header, blockquote);
  }

  clean.body.replaceChildren(container);
  return { body: clean.body, inlineCids: [...inlineCids], unavailableCids: [...unavailableCids], unsupportedEmbeddedImage };
}
