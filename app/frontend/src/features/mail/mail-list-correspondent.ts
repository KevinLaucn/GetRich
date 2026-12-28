type Contact = { name?: string | null; email: string };

type ListCorrespondents = {
  participants: Contact[];
  representativeFrom?: Contact[] | null;
  representativeTo?: Contact[] | null;
};

export type MailListDirection = {
  kind: 'incoming' | 'outgoing';
  counterpart: string;
  extra?: string;
};

const normalize = (value?: string | null): string => (value ?? '').trim().toLowerCase();
const label = (contact: Contact): string => contact.name?.trim() || contact.email.trim();
const fullLabel = (contact: Contact): string =>
  contact.name?.trim() && contact.email.trim()
    ? `${contact.name.trim()} <${contact.email.trim()}>`
    : label(contact);

function unique(contacts: readonly Contact[]): Contact[] {
  const seen = new Set<string>();
  return contacts.filter((contact) => {
    const key = normalize(contact.email) || normalize(contact.name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mailExternalContacts(
  candidates: readonly Contact[],
  mailbox: string,
  aliases: readonly string[] = [],
  pictures: Record<string, string | null> = {},
) {
  const own = new Set([mailbox, ...aliases].map(normalize));
  return unique(candidates)
    .filter(({ email }) => normalize(email) && !own.has(normalize(email)))
    .map((contact) => ({
      name: label(contact),
      email: contact.email.trim(),
      avatarUrl: pictures[normalize(contact.email)] ?? undefined,
    }));
}

export function mailListCorrespondent(
  item: ListCorrespondents,
  mailbox: string,
  aliases: readonly string[] = [],
): { label: string; title: string; direction?: MailListDirection } {
  const own = new Set([mailbox, ...aliases].map(normalize).filter(Boolean));
  const from = unique(item.representativeFrom ?? []);
  const to = unique(item.representativeTo ?? []);
  const sender = from.length === 1 ? from[0] : undefined;
  const senderAddress = sender ? normalize(sender.email) : '';
  const externalTo = to.filter(({ email }) => normalize(email) && !own.has(normalize(email)));
  const firstExternalTo = externalTo[0];
  const ownIsRecipient = to.some(({ email }) => own.has(normalize(email)));
  if (senderAddress && own.has(senderAddress) && firstExternalTo) {
    const extra = externalTo.length > 1 ? ` +${externalTo.length - 1}` : '';
    const counterpart = label(firstExternalTo);
    return {
      label: `我 → ${counterpart}${extra}`,
      title: `我 → ${externalTo.map(fullLabel).join('、')}`,
      direction: { kind: 'outgoing', counterpart, extra },
    };
  }
  if (sender && senderAddress && !own.has(senderAddress) && ownIsRecipient) {
    const counterpart = label(sender);
    return {
      label: `${counterpart} → 我`,
      title: `${fullLabel(sender)} → 我`,
      direction: { kind: 'incoming', counterpart },
    };
  }

  // Incomplete headers and self-addressed mail have no unambiguous direction.
  const candidates = unique(from.length ? [...from, ...to] : item.participants);
  const external = candidates.filter(({ email }) => !own.has(normalize(email)));
  const chosen = external.length ? external : candidates;
  const first = chosen[0];
  const extra = external.length > 1 ? ` +${external.length - 1}` : '';
  return {
    label: first ? `${own.has(normalize(first.email)) ? '自己' : label(first)}${extra}` : '—',
    title: chosen.length ? `对话参与者：${chosen.map(fullLabel).join('、')}` : '对话参与者未知',
  };
}
