import {
  notificationMailDefaults,
  notificationQuietDefaults,
  type NotificationMailPreferences,
  type NotificationQuietPreferences,
} from '../notification-preferences.ts';
import { defaultDataSource, normalizeDataSource } from '../../config/data-source.ts';
import { defaultWorkspaceFont, normalizeWorkspaceFont } from '../../config/workspace-fonts.ts';

export interface LocalProfile extends NotificationQuietPreferences, NotificationMailPreferences {
  fullName: string;
  avatar: string;
  timeZone: string;
  timeFormat?: '24h' | '12h';
  locale?: 'zh-CN' | 'en-US';
  font: string;
  landing: string;
  browserNotificationsEnabled: boolean;
  dataSource: string;
  mutedUnreadMailAccountIds?: string[];
  [key: string]: unknown;
}

// Profile preferences are local and scoped to the login, not auth credentials.
export const profileNameLimit = 60;
export const avatarMimeTypes: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];
export const avatarMaxBytes = 5 * 1024 * 1024;
const avatarEdge = 256;
const legacyKey = (email: string): string => `fcj-profile:${email.trim().toLowerCase()}`;
const profileKey = (email: string): string => `fcj-account-profile:${email.trim().toLowerCase()}`;
const defaults: LocalProfile = {
  fullName: '',
  avatar: '',
  timeZone: 'device',
  timeFormat: '24h',
  locale: 'zh-CN',
  font: defaultWorkspaceFont,
  landing: 'home',
  browserNotificationsEnabled: false,
  dataSource: defaultDataSource,
  ...notificationQuietDefaults,
  ...notificationMailDefaults,
};

export function readLocalProfile(email?: string): LocalProfile {
  if (!email) return { ...defaults };
  try {
    const saved = JSON.parse(localStorage.getItem(profileKey(email)) ?? 'null') as
      | (Record<string, unknown> & {
          mailRemoteImagesEnabled?: unknown;
          mailOpenTrackingEnabled?: unknown;
          dataSource?: unknown;
        })
      | null;
    const { mailRemoteImagesEnabled, mailOpenTrackingEnabled, ...local } = saved ?? {};
    return {
      ...defaults,
      fullName: localStorage.getItem(legacyKey(email)) ?? '',
      ...local,
      font: normalizeWorkspaceFont(local.font),
      dataSource: normalizeDataSource(saved?.dataSource),
    };
  } catch {
    return { ...defaults };
  }
}

export function saveLocalProfile(
  email: string | undefined,
  profile: Partial<LocalProfile>,
): boolean {
  if (!email) return false;
  try {
    localStorage.setItem(profileKey(email), JSON.stringify(profile));
    return true;
  } catch {
    return false;
  }
}

export async function prepareAvatar(file: File): Promise<string> {
  if (!avatarMimeTypes.includes(file.type) || !file.size || file.size > avatarMaxBytes) {
    throw new Error('请选择不超过 5 MB 的 PNG、JPG 或 WebP 图片。');
  }
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = avatarEdge;
    const span = Math.min(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D context is unavailable');
    context.drawImage(
      bitmap,
      (bitmap.width - span) / 2,
      (bitmap.height - span) / 2,
      span,
      span,
      0,
      0,
      avatarEdge,
      avatarEdge,
    );
    return canvas.toDataURL('image/webp', 0.85);
  } catch {
    throw new Error('这张图片无法读取，请换一张。');
  } finally {
    bitmap?.close();
  }
}
