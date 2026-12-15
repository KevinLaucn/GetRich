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
