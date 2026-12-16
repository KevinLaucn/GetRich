import type { CSSProperties } from 'react';

// A stable identity chooses two colors and the highlight position.
// This assigns a reusable palette, not a random color on each render.
const tones = ['rose', 'amber', 'teal', 'blue', 'violet', 'mint', 'mauve'] as const;
const positions = ['top', 'right', 'bottom', 'left'] as const;

export type ChatAvatarTone = (typeof tones)[number];
export type ChatAvatarPosition = (typeof positions)[number];
export type ChatAvatarGradientStyle = CSSProperties &
  Record<'--avatar-angle' | '--avatar-stop' | '--avatar-x' | '--avatar-y', string>;

function identityHash(identity?: string | number | null): number {
  let index = 2166136261;
  for (const char of String(identity ?? '').trim().toLowerCase()) {
    index = Math.imul(index ^ (char.codePointAt(0) ?? 0), 16777619);
  }
  return index >>> 0;
}

export function chatAvatarTone(
  identity?: string | number | null,
): [ChatAvatarTone, ChatAvatarTone, ChatAvatarPosition] {
  const hash = identityHash(identity);
  const first = hash % tones.length;
  const second = (first + 1 + (Math.floor(hash / tones.length) % (tones.length - 1))) % tones.length;
  return [tones[first], tones[second], positions[(hash >>> 13) % positions.length]];
}

export function chatAvatarGradient(identity?: string | number | null): ChatAvatarGradientStyle {
  const hash = identityHash(identity);
  return {
    '--avatar-angle': `${hash % 360}deg`,
    '--avatar-stop': `${35 + ((hash >>> 9) % 31)}%`,
    '--avatar-x': `${15 + ((hash >>> 15) % 71)}%`,
    '--avatar-y': `${15 + ((hash >>> 22) % 71)}%`,
  };
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const ASCII_WORD_RE = /^[A-Za-z0-9]+$/;

export function sanitizeAvatarUrl(rawUrl?: string | null): string | undefined {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:image/')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') return parsed.toString();
  } catch {
    return undefined;
  }
  return undefined;
}

export function contactInitials(
  displayName?: string | null,
  emailOrHandle?: string | null,
): string {
  const cleanedName = String(displayName ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[·•|()\[\]{}<>,，。、"'`~]+/g, ' ')
    .trim();

  if (cleanedName) {
    const chars = Array.from(cleanedName);
    const firstCjk = chars.find((ch) => CJK_CHAR_RE.test(ch));
    if (firstCjk && !ASCII_WORD_RE.test(chars[0] ?? '')) {
      return firstCjk;
    }
    const words = cleanedName.split(/\s+/).filter(Boolean);
    if (words.length >= 2 && ASCII_WORD_RE.test(words[0]) && ASCII_WORD_RE.test(words[words.length - 1])) {
      const a = Array.from(words[0])[0] ?? '';
      const b = Array.from(words[words.length - 1])[0] ?? '';
      return `${a}${b}`.toUpperCase();
    }
    const firstWordChar = Array.from(words[0] ?? cleanedName)[0];
    if (firstWordChar) {
      return CJK_CHAR_RE.test(firstWordChar) ? firstWordChar : firstWordChar.toUpperCase();
    }
  }

  const handle = String(emailOrHandle ?? '').trim();
  if (handle) {
    const localPart = handle.includes('@') ? handle.split('@')[0] : handle;
    const firstChar = Array.from(localPart.replace(/^[@._\-\s]+/, ''))[0];
    if (firstChar) {
      return CJK_CHAR_RE.test(firstChar) ? firstChar : firstChar.toUpperCase();
    }
  }
  return '';
}

export interface ContactAvatarResolution {
  avatarUrl?: string;
  initials: string;
}

export function resolveContactAvatar(input: {
  manualAvatarUrl?: string | null;
  providerAvatarUrl?: string | null;
  avatarSrc?: string | null;
  displayName?: string | null;
  email?: string | null;
  initials?: string | null;
}): ContactAvatarResolution {
  const avatarUrl =
    sanitizeAvatarUrl(input.manualAvatarUrl) ??
    sanitizeAvatarUrl(input.providerAvatarUrl) ??
    sanitizeAvatarUrl(input.avatarSrc);
  const explicitInitials = String(input.initials ?? '').trim();
  const initials = explicitInitials
    ? Array.from(explicitInitials).slice(0, 2).join('')
    : contactInitials(input.displayName, input.email);
  return { avatarUrl, initials };
}
