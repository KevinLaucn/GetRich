// A stable identity chooses two colors and the highlight position.
// This assigns a reusable palette, not a random color on each render.
const tones = ['rose', 'amber', 'teal', 'blue', 'violet', 'mint', 'mauve'];
const positions = ['top', 'right', 'bottom', 'left'];

export function chatAvatarTone(identity) {
  let index = 2166136261;
  for (const char of String(identity)) index = Math.imul(index ^ char.codePointAt(0), 16777619);
  const hash = index >>> 0;
  const first = hash % tones.length;
  const second = (first + 1 + (Math.floor(hash / tones.length) % (tones.length - 1))) % tones.length;
  return [tones[first], tones[second], positions[(hash >>> 13) % positions.length]];
}
