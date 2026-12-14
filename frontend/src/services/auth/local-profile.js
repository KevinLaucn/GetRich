import { notificationMailDefaults, notificationQuietDefaults } from '../notification-preferences.js';
import { defaultDataSource, normalizeDataSource } from '../../config/data-source.js';
import { defaultWorkspaceFont, normalizeWorkspaceFont } from '../../config/workspace-fonts.js';

// Profile preferences are local and scoped to the login, not auth credentials.
export const profileNameLimit = 60;
export const avatarMimeTypes = ['image/png', 'image/jpeg', 'image/webp'];
export const avatarMaxBytes = 5 * 1024 * 1024;
const avatarEdge = 256;
const legacyKey = (email) => `fcj-profile:${email.trim().toLowerCase()}`;
const profileKey = (email) => `fcj-account-profile:${email.trim().toLowerCase()}`;
const defaults = {
  fullName: '',
  avatar: '',
  timeZone: 'device',
  font: defaultWorkspaceFont,
  landing: 'home',
  browserNotificationsEnabled: false,
  dataSource: defaultDataSource,
  ...notificationQuietDefaults,
  ...notificationMailDefaults,
};

export function readLocalProfile(email) {
  if (!email) return { ...defaults };
  try {
    const saved = JSON.parse(localStorage.getItem(profileKey(email)) ?? 'null');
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

export function saveLocalProfile(email, profile) {
  if (!email) return false;
  try {
    localStorage.setItem(profileKey(email), JSON.stringify(profile));
    return true;
  } catch {
    return false;
  }
}

export async function prepareAvatar(file) {
  if (!avatarMimeTypes.includes(file.type) || !file.size || file.size > avatarMaxBytes) {
    throw new Error('请选择不超过 5 MB 的 PNG、JPG 或 WebP 图片。');
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = avatarEdge;
    const span = Math.min(bitmap.width, bitmap.height);
    canvas
      .getContext('2d')
      .drawImage(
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
