import type { ComponentType } from 'react';
import { Globe2, Mail } from 'lucide-react';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { chatChannelNames } from '@/config/chat-channels';
import {
  contactIdentitiesForRecord,
  normalizeChannelKey,
  type CrmChannelIdentity,
  type CrmRecord,
} from './crm-browser-store';

export interface CrmChannelMeta {
  id: string;
  name: string;
  icon: ComponentType<{ className?: string }>;
}

const brandIcon = (id: string): CrmChannelMeta['icon'] =>
  function ChannelIcon({ className }) {
    return <IntegrationBrand id={id} compact className={className} />;
  };

const KNOWN_CHANNELS: readonly CrmChannelMeta[] = [
  { id: 'email', name: '邮件', icon: Mail },
  { id: 'instagram', name: chatChannelNames.instagram, icon: brandIcon('instagram') },
  { id: 'whatsapp', name: chatChannelNames.whatsapp, icon: brandIcon('whatsapp') },
  { id: 'etsy', name: 'Etsy', icon: brandIcon('etsy') },
  { id: 'facebook', name: chatChannelNames.facebook, icon: brandIcon('facebook') },
  { id: 'web', name: '独立站', icon: brandIcon('web') },
  { id: 'wechat', name: chatChannelNames.wechat, icon: brandIcon('wechat') },
];

const CHANNEL_META_MAP = new Map(KNOWN_CHANNELS.map((c) => [c.id, c]));

export function getCrmChannelMeta(channel: string): CrmChannelMeta {
  const key = normalizeChannelKey(channel);
  return (
    CHANNEL_META_MAP.get(key) ?? {
      id: key,
      name: channel || '其他',
      icon: Globe2,
    }
  );
}

export function listCrmSidebarChannels(records: readonly CrmRecord[]): CrmChannelMeta[] {
  const extras: CrmChannelMeta[] = [];
  const seen = new Set(KNOWN_CHANNELS.map((c) => c.id));
  for (const rec of records) {
    for (const ident of contactIdentitiesForRecord(rec)) {
      const key = normalizeChannelKey(ident.channel);
      if (!seen.has(key)) {
        seen.add(key);
        extras.push(getCrmChannelMeta(key));
      }
    }
  }
  return [...KNOWN_CHANNELS, ...extras];
}

export interface GroupedChannelIdentities {
  channel: string;
  meta: CrmChannelMeta;
  items: CrmChannelIdentity[];
}

export function groupRecordChannels(record: CrmRecord): GroupedChannelIdentities[] {
  const groups = new Map<string, CrmChannelIdentity[]>();
  for (const ident of contactIdentitiesForRecord(record)) {
    const key = normalizeChannelKey(ident.channel);
    const list = groups.get(key);
    if (list) list.push(ident);
    else groups.set(key, [ident]);
  }
  return Array.from(groups.entries()).map(([channel, items]) => ({
    channel,
    meta: getCrmChannelMeta(channel),
    items,
  }));
}

export function recordHasChannel(record: CrmRecord, channelId: string): boolean {
  if (channelId === 'all') return true;
  const target = normalizeChannelKey(channelId);
  return contactIdentitiesForRecord(record).some(
    (ident) => normalizeChannelKey(ident.channel) === target,
  );
}
