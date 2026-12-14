// A stable identity chooses two colors and the highlight position.
// This assigns a reusable palette, not a random color on each render.
const tones = ['rose', 'amber', 'teal', 'blue', 'violet', 'mint', 'mauve'];
const positions = ['top', 'right', 'bottom', 'left'];

function identityHash(identity) {
  let index = 2166136261;
  for (const char of String(identity ?? '').trim().toLowerCase()) index = Math.imul(index ^ char.codePointAt(0), 16777619);
  return index >>> 0;
}

export function chatAvatarTone(identity) {
  const hash = identityHash(identity);
  const first = hash % tones.length;
  const second = (first + 1 + (Math.floor(hash / tones.length) % (tones.length - 1))) % tones.length;
  return [tones[first], tones[second], positions[(hash >>> 13) % positions.length]];
}

export function chatAvatarGradient(identity) {
  const hash = identityHash(identity);
  return {
    '--avatar-angle': `${hash % 360}deg`,
    '--avatar-stop': `${35 + ((hash >>> 9) % 31)}%`,
    '--avatar-x': `${15 + ((hash >>> 15) % 71)}%`,
    '--avatar-y': `${15 + ((hash >>> 22) % 71)}%`,
  };
}
