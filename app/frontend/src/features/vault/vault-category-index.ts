import type { VaultItem } from './vault-item-model.ts';
import { vaultPlatformGroup, vaultPlatformPresentation, type VaultPlatformGroup } from './vault-platform-brand.ts';
import { vaultLoginWebsite } from './vault-web-url.ts';

export function vaultCategories(item: VaultItem, platform = vaultPlatformGroup(item)) {
  if (item.deletedDate) return ['trash'];
  if (item.archivedDate) return ['archive'];

  const ids = ['all', String(item.type), 'folder:' + (item.folderId || 'none')];
  if (item.favorite) ids.push('favorite');
  if (item.hasTotp) ids.push('totp');
  if (item.hasApiKey) ids.push('api');
  if (platform) ids.push('platform:' + platform.id);
  return ids;
}

// Owned by one unlocked dataset. Buckets reference the original items and
// supply both the unfiltered counts and the rows for the selected category.
export function indexVaultItems(items: readonly VaultItem[]) {
  const buckets = new Map<string, VaultItem[]>();
  const platforms = new Map<string, VaultPlatformGroup>();
  const links = new Map<VaultItem, { platform: VaultPlatformGroup | null; website: string | null; iconHost: string | null }>();
  for (const item of items) {
    const { platform, iconHost, groupIconHost } = vaultPlatformPresentation(item);
    const website = !item.restricted && !item.reprompt && item.type === 1
      ? vaultLoginWebsite(item.uris ?? (item.uri ? [{ uri: item.uri }] : []))
      : null;
    links.set(item, { platform, website, iconHost });
    if (platform && !item.deletedDate && !item.archivedDate) {
      const previous = platforms.get(platform.id);
      // A mixed group must not promote one website's icon to unrelated rows.
      platforms.set(platform.id, {
        ...platform,
        iconHost: previous && previous.iconHost !== groupIconHost ? null : groupIconHost,
      });
    }
    for (const id of vaultCategories(item, platform)) {
      const bucket = buckets.get(id);
      if (bucket) bucket.push(item);
      else buckets.set(id, [item]);
    }
  }
  return { buckets, platforms, links };
}
