// Local demo records also run on the LAN preview, outside secure contexts.
export function createId(prefix: string): string {
  const bytes = new Uint32Array(4);
  globalThis.crypto.getRandomValues(bytes);
  return `${prefix}-${Array.from(bytes, (value) => value.toString(16).padStart(8, '0')).join('')}`;
}
