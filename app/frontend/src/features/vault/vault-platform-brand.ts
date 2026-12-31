/** Local-only platform recognition. An icon is decorative, never an assertion of website trust. */
const brands = {
  gmail: { label: 'Gmail', hosts: ['gmail.com', 'www.gmail.com', 'mail.google.com'], names: ['gmail', 'google mail', 'google 邮箱', '谷歌邮箱'] },
  google: { label: 'Google', hosts: ['google.com', 'www.google.com', 'accounts.google.com', 'myaccount.google.com', 'workspace.google.com', 'admin.google.com', 'drive.google.com', 'docs.google.com', 'calendar.google.com'], names: ['google', '谷歌', 'google workspace'] },
  outlook: { label: 'Outlook', hosts: ['outlook.com', 'www.outlook.com', 'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'hotmail.com', 'www.hotmail.com', 'live.com', 'login.live.com', 'login.microsoftonline.com'], names: ['outlook', 'hotmail', 'microsoft outlook'] },
  apple: { label: 'Apple', hosts: ['apple.com', 'www.apple.com', 'account.apple.com', 'appleid.apple.com', 'icloud.com', 'www.icloud.com'], names: ['apple', 'icloud', '苹果'] },
  amazon: { label: 'Amazon', hosts: ['amazon.com', 'www.amazon.com', 'amazon.sg', 'www.amazon.sg', 'amazon.co.uk', 'www.amazon.co.uk', 'amazon.ca', 'www.amazon.ca', 'amazon.de', 'www.amazon.de', 'amazon.co.jp', 'www.amazon.co.jp', 'sellercentral.amazon.com', 'advertising.amazon.com'], names: ['amazon', '亚马逊'] },
  etsy: { label: 'Etsy', hosts: ['etsy.com', 'www.etsy.com'], names: ['etsy'] },
  openai: { label: 'OpenAI', hosts: ['chatgpt.com', 'www.chatgpt.com', 'openai.com', 'www.openai.com', 'platform.openai.com', 'auth.openai.com', 'auth0.openai.com', 'chat.openai.com'], names: ['openai', 'chatgpt'] },
  facebook: { label: 'Facebook', hosts: ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'business.facebook.com'], names: ['facebook'] },
  instagram: { label: 'Instagram', hosts: ['instagram.com', 'www.instagram.com'], names: ['instagram'] },
  whatsapp: { label: 'WhatsApp', hosts: ['whatsapp.com', 'www.whatsapp.com', 'web.whatsapp.com'], names: ['whatsapp'] },
  wechat: { label: 'WeChat', hosts: ['wechat.com', 'www.wechat.com', 'weixin.qq.com', 'web.wechat.com'], names: ['wechat', '微信'] },
  ups: { label: 'UPS', hosts: ['ups.com', 'www.ups.com'], names: ['ups'] },
  fedex: { label: 'FedEx', hosts: ['fedex.com', 'www.fedex.com'], names: ['fedex'] },
  'google-translate': { label: 'Google Translate', hosts: ['translate.google.com'], names: ['google translate', '谷歌翻译'] },
} as const;

export type VaultPlatformBrand = keyof typeof brands;
export type VaultPlatformItem = {
  type: number;
  name: string;
  username?: string;
  uri?: string;
  uris?: readonly { uri?: string; match?: number | null }[];
  restricted?: boolean;
  reprompt?: number;
  hasApiKey?: boolean;
};
export type VaultPlatform = { id: VaultPlatformBrand; label: string };
export type VaultPlatformGroup = { id: string; label: string; brand?: VaultPlatformBrand; iconHost?: string | null };
const entries = Object.entries(brands) as [VaultPlatformBrand, (typeof brands)[VaultPlatformBrand]][];
const hostBrands = new Map<string, VaultPlatformBrand>();
const nameBrands = new Map<string, VaultPlatformBrand>();
for (const [id, brand] of entries) {
  for (const host of brand.hosts) hostBrands.set(host, id);
  for (const name of brand.names) nameBrands.set(name, id);
}

/** Recognize an actual HTTP(S) website or an ordinary bare DNS host. Never navigate or resolve DNS. */
export function normalizedVaultWebsiteHost(value: string): string | null {
  const raw = value.trim();
  if (!raw || /[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  const explicit = /^https?:\/\//i.test(raw);
  // A bare host may include its ordinary path/query. Never reinterpret arbitrary schemes or account emails.
  if (!explicit && !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*\.?(?::\d+)?(?:[/?#]|$)/i.test(raw)) return null;
  const candidate = explicit ? raw : `https://${raw}`;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(candidate)?.[1];
  // Reject encoded/confusable authorities and user-info, including an empty user name.
  if (!authority || /[%@]|[^\x21-\x7e]/.test(authority)) return null;
  try {
    const url = new URL(candidate);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    // The brand table contains DNS names only; malformed and local addresses need no platform logo.
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(host) || host.length > 253) return null;
    return host;
  } catch {
    return null;
  }
}

function itemUris(item: VaultPlatformItem): readonly { uri?: string; match?: number | null }[] {
  return item.uris?.length ? item.uris : [{ uri: item.uri }];
}

/** Parse each candidate only once. Local grouping keeps the primary URI;
 * only a literal HTTP(S) login URI may leave the device as an icon host. */
function loginHosts(item: VaultPlatformItem) {
  if (item.restricted || item.reprompt || item.type !== 1) return { host: null, iconHost: null };
  const uris = itemUris(item);
  const primary = uris.find(record => record.uri?.trim() && record.match !== 4 && record.match !== 5);
  const host = primary?.uri ? normalizedVaultWebsiteHost(primary.uri) : null;
  for (const { uri, match } of uris) {
    if (!uri || !/^https?:\/\//i.test(uri) || /\s/.test(uri)) continue;
    if (match != null && ![0, 1, 2, 3].includes(match)) continue;
    const iconHost = uri === primary?.uri ? host : normalizedVaultWebsiteHost(uri);
    if (iconHost && /\.[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(iconHost)) return { host, iconHost };
  }
  return { host, iconHost: null };
}

export function vaultWebsiteHost(item: VaultPlatformItem): string | null {
  return loginHosts(item).host;
}

export function vaultPlatformPresentation(item: VaultPlatformItem) {
  const { host, iconHost } = loginHosts(item);
  return { platform: groupFor(item, host), iconHost, groupIconHost: iconHost === host ? iconHost : null };
}

export function resolveVaultPlatform(item: VaultPlatformItem): VaultPlatform | null {
  const group = vaultPlatformGroup(item);
  return group?.brand ? { id: group.brand, label: group.label } : null;
}

/** Stable grouping key: recognized product, otherwise the normalized actual website. */
export function vaultPlatformGroup(item: VaultPlatformItem): VaultPlatformGroup | null {
  return groupFor(item, vaultWebsiteHost(item));
}

function groupFor(item: VaultPlatformItem, host: string | null): VaultPlatformGroup | null {
  if (item.restricted || item.reprompt || (item.type !== 1 && !(item.type === 2 && item.hasApiKey))) return null;
  let id = host ? hostBrands.get(host) : undefined;
  // Never override an explicitly supplied unknown or deceptive website with a familiar title,
  // nor infer a service from the sign-in email's provider (many unrelated sites use Gmail accounts).
  if (!id && !itemUris(item).some(uri => uri.uri?.trim())) {
    id = nameBrands.get(item.name.trim().toLowerCase());
  }
  if (id) return { id: `brand:${id}`, label: brands[id].label, brand: id };
  return host ? { id: `host:${host}`, label: host } : null;
}
