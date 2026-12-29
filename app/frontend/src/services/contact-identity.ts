import { createId } from '../lib/id.ts';
import type {
  CrmIdentityInput,
  CrmIdentityKey,
  CrmLinkIdentitiesRequest,
} from '../generated/api/types.gen.ts';
import {
  contactIdentitiesForRecord,
  normalizeChannelKey,
  readCRM,
  saveCRM,
  type CrmChannelIdentity,
  type CrmRecord,
} from './crm-browser-store.ts';

// Shared projection for the record panel. Domains only attach their own context.
export interface ExternalContactSummary {
  name: string;
  email: string;
  avatarUrl?: string;
}

export type ContactSource = {
  id?: string;
  name?: string;
  from?: string;
  customer?: string;
  contact?: string;
  email?: string;
  channel?: string;
  live?: boolean;
  avatarUrl?: string;
  avatar?: string;
  avatarIdentity?: string;
  identityScope?: string;
  integrationAccountId?: string;
  externalContacts?: readonly ExternalContactSummary[];
};

type ContactReference = Pick<
  ContactSource,
  'contact' | 'identityScope' | 'integrationAccountId'
> & {
  channel: string;
};

// One CRM key for bulk resolution, the shared side panel and manual linking.
// Provider IDs are opaque. A handle or display name must never be an identity.
export function contactIdentityKey(source: ContactReference): CrmIdentityKey {
  const { channel, identityScope, integrationAccountId } = source;
  return {
    channel,
    externalValue: (source.contact ?? '').trim(),
    identityScope:
      identityScope && integrationAccountId
        ? identityScope + ':' + integrationAccountId
        : undefined,
    integrationAccountId,
  };
}

export function contactIdentityToken(key: CrmIdentityKey) {
  const raw = key.externalValue.trim();
  const value = key.channel === 'email' && !key.identityScope ? raw.toLowerCase() : raw;
  return JSON.stringify([
    key.channel,
    key.identityScope || '',
    key.integrationAccountId || '',
    value,
  ]);
}

export function contactBatches(keys: CrmIdentityKey[]) {
  const unique = new Map<string, CrmIdentityKey>();
  for (const key of keys) {
    if (key.externalValue) unique.set(contactIdentityToken(key), key);
  }
  const sorted = [...unique.keys()].sort().map((token) => unique.get(token)!);
  const batches: CrmIdentityKey[][] = [];
  for (let offset = 0; offset < sorted.length; offset += 100) {
    batches.push(sorted.slice(offset, offset + 100));
  }
  return batches;
}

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

// Keep the whole selection atomic, including in the sample directory.
export function linkExampleIdentities({
  anchor,
  add,
  removeIds,
  contactId,
  name,
}: CrmLinkIdentitiesRequest) {
  const snapshot = readCRM();
  const incoming = [anchor, ...add];
  const owners = new Set(incoming.flatMap((input) => matchingContacts(snapshot.contacts, input)));
  const current = contactId
    ? snapshot.contacts.find((item) => item.id === contactId)
    : [...owners][0];
  if ((contactId && !current) || [...owners].some((owner) => owner !== current)) {
    throw new Error('identity_conflict');
  }
  const id = current?.id ?? createId('contact');
  const existing = current ? contactIdentitiesForRecord(current) : [];
  const removed = existing.filter((item) => removeIds.includes(item.id));
  if (
    removed.length !== removeIds.length ||
    removed.some(
      (item) =>
        item.isPrimary ||
        item.linkSource === 'derived' ||
        contactIdentityToken(anchor) === contactIdentityToken(item),
    )
  )
    throw new Error('identity_conflict');
  const identities = existing.filter((item) => !removed.includes(item));
  for (const input of incoming) {
    if (!input.externalValue.trim()) throw new Error('invalid_identity');
    if (identities.some((i) => contactIdentityToken(i) === contactIdentityToken(input))) continue;
    identities.push({
      id: createId('identity'),
      contactId: id,
      channel: input.channel,
      externalValue: input.externalValue,
      identityScope: input.identityScope ?? '',
      integrationAccountId: input.integrationAccountId ?? '',
      displayName: input.displayName ?? undefined,
      linkSource: input.linkSource ?? 'manual',
      isPrimary: identities.length === 0,
    });
  }
  if (!current && identities.length < 2) throw new Error('invalid_identity');
  const record: CrmRecord = {
    id,
    type: 'contact',
    name,
    status: '',
    isChannelProfile: true,
    sourceId: '',
    contact: anchor.externalValue,
    ...current,
    identities,
  };
  saveCRM({
    ...snapshot,
    contacts: current
      ? snapshot.contacts.map((c) => (c === current ? record : c))
      : [record, ...snapshot.contacts],
  });
  return id;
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
    ...current,
    contact: primary ? item.externalValue : current?.contact,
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
      action === 'primary' || current.contact === target.externalValue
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
