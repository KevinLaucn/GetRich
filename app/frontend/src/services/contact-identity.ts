import { createId } from '../lib/id.ts';
import type { CrmIdentityInput } from '../generated/api/types.gen.ts';
import {
  contactIdentitiesForRecord,
  normalizeChannelKey,
  readCRM,
  saveCRM,
  type CrmChannelIdentity,
  type CrmRecord,
} from './crm-browser-store.ts';

export function matchingContacts(records: readonly CrmRecord[], input: CrmIdentityInput) {
  const channel = normalizeChannelKey(input.channel);
  const normalized = (value: string) => {
    const raw = value.trim();
    if (input.identityScope) return raw;
    if (channel === 'email') return raw.toLowerCase();
    if (channel === 'whatsapp') return raw.replace(/(?!^\+)\D/g, '');
    return raw;
  };
  const value = normalized(input.externalValue);
  if (!value) return [];
  return records.filter((record) =>
    contactIdentitiesForRecord(record).some(
      (item) =>
        (item.linkSource !== 'derived' || channel === 'email') &&
        normalizeChannelKey(item.channel) === channel &&
        item.identityScope === (input.identityScope ?? '') &&
        item.integrationAccountId === (input.integrationAccountId ?? '') &&
        normalized(item.externalValue) === value,
    ),
  );
}

// Only called in sample mode. Keep edits on the same store as the customer directory.
export function linkExampleContact(identity: CrmIdentityInput, name: string, contactId?: string) {
  const snapshot = readCRM();
  const current = snapshot.contacts.find((c) => c.id === contactId);
  if (contactId && !current) throw new Error('contact_missing');
  if (!identity.externalValue.trim() || matchingContacts(snapshot.contacts, identity).length)
    throw new Error('identity_conflict');
  const id = current?.id ?? createId('contact');
  const sourceId =
    snapshot.sources.find((s) => normalizeChannelKey(s.id) === identity.channel)?.id ??
    snapshot.sources.find((s) => s.id === 'pool')?.id ??
    snapshot.sources[0]?.id;
  if (!current && !sourceId) throw new Error('missing_source');
  const existing = current ? contactIdentitiesForRecord(current) : [];
  const primary = !existing.length || identity.isPrimary === true;
  const item: CrmChannelIdentity = {
    ...identity,
    id: createId('identity'),
    contactId: id,
    displayName: identity.displayName ?? undefined,
    identityScope: identity.identityScope ?? '',
    integrationAccountId: identity.integrationAccountId ?? '',
    isPrimary: primary,
    linkSource: identity.linkSource ?? 'manual',
  };
  const record: CrmRecord = {
    id,
    name,
    type: 'contact',
    sourceId: sourceId ?? '',
    status: '潜在客户',
    contact: item.externalValue,
    ...current,
    identities: [
      ...(primary ? existing.map((item) => ({ ...item, isPrimary: false })) : existing),
      item,
    ],
  };
  saveCRM({
    ...snapshot,
    contacts: current
      ? snapshot.contacts.map((c) => (c.id === id ? record : c))
      : [record, ...snapshot.contacts],
  });
}

export function updateExampleIdentity(
  contactId: string,
  identityId: string,
  action: 'remove' | 'primary',
) {
  const snapshot = readCRM();
  const current = snapshot.contacts.find((item) => item.id === contactId);
  const identities = current?.identities;
  const target = identities?.find((item) => item.id === identityId);
  if (!current || !identities || !target || target.linkSource === 'derived')
    throw new Error('identity_missing');
  const remaining = action === 'remove' ? identities.filter((item) => item !== target) : identities;
  const primary =
    action === 'primary' ? target : (remaining.find((item) => item.isPrimary) ?? remaining[0]);
  const updated = {
    ...current,
    contact:
      action === 'remove' && current.contact === target.externalValue
        ? (primary?.externalValue ?? '')
        : current.contact,
    identities: remaining.map((item) => ({ ...item, isPrimary: item === primary })),
  };
  saveCRM({
    ...snapshot,
    contacts: snapshot.contacts.map((item) => (item === current ? updated : item)),
  });
}

export function saveExampleNote(record: CrmRecord, note: string) {
  const snapshot = readCRM();
  const current = snapshot.contacts.find((c) => c.id === record.id);
  if (!current || current.note !== record.note) throw new Error('contact_changed');
  saveCRM({
    ...snapshot,
    contacts: snapshot.contacts.map((c) => (c === current ? { ...c, note } : c)),
  });
}
