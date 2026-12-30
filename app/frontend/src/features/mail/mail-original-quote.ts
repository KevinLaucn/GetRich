import {
  formatDateTime, getCachedDateTimeFormat, getDateTimePreferences, parseDateTime, resolveEffectiveTimeZone,
} from '@/lib/datetime';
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

// The reply attribution travels with the message. Keep it separate from the
// detailed date/time and timezone shown in a forwarded message.
function appendReplyAttribution(header: HTMLElement, original: LiveMailOriginalMessage) {
  const from = names(original.from);
  if (!from) {
    header.append('Original message:');
    return;
  }
  const timeZone = resolveEffectiveTimeZone(getDateTimePreferences().timeZone);
  const instant = parseDateTime(original.timestamp)?.date;
  if (instant) {
    const date = getCachedDateTimeFormat('en-US', {
      timeZone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    }).format(instant);
    const time = getCachedDateTimeFormat('en-US', {
      timeZone, hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(instant).replace(/\s+/g, ' ');
    header.append(`On ${date} at ${time} `);
  }
  const sender = original.from[0];
  // Never interpret untrusted header text as HTML or mailto parameters.
  if (original.from.length === 1 && /^[a-z0-9._+-]+@[a-z0-9.-]+$/i.test(sender.email)) {
    const address = header.ownerDocument.createElement('a');
    address.setAttribute('href', 'mailto:' + sender.email);
    address.textContent = sender.email;
    if (sender.name && sender.name !== sender.email) header.append(sender.name + ' ');
    header.append('<', address, '>');
  } else {
    header.append(from);
  }
  header.append(' wrote:');
}

export function buildMailOriginalQuote(
  original: LiveMailOriginalMessage,
  mode: 'reply' | 'forward',
) {
  const forwarded = mode === 'forward';
  const inlineCids = new Set<string>();
  const unavailableCids = new Set<string>();
  let unsupportedEmbeddedImage = false;
  const { clean, truncated } = cleanMailHtml(original.body || '', {
    forExport: true,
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
  // The composer already blocks incomplete forwards and offers reply without history.
  if (truncated) return null;
  if (!clean.body.hasChildNodes() && original.snippet) clean.body.append(original.snippet);
  if (original.truncated || original.bodyMissing) {
    clean.body.append(clean.createElement('br'), '[Original excerpt]');
  }
  const header = clean.createElement('div');
  header.setAttribute('dir', 'ltr');
  header.className = 'gmail_attr';
  if (forwarded) {
    const date = formatDateTime(original.timestamp, 'full', {
      locale: 'en-US', timeFormat: '12h', timeZone: 'UTC',
    });
    header.append('---------- Forwarded message ---------', clean.createElement('br'));
    const headings = [
      ['From', names(original.from)], ['Date', date], ['Subject', original.subject],
      ['To', names(original.to)], ['Cc', names(original.cc)],
    ];
    for (const [label, value] of headings) {
      if (!value) continue;
      const heading = clean.createElement('strong');
      heading.textContent = label + ':';
      header.append(heading, ' ' + value, clean.createElement('br'));
    }
  } else {
    appendReplyAttribution(header, original);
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
