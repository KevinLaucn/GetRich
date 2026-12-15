import { readFile } from 'node:fs/promises';

// Docker Desktop's host port forwarder reaches the container from its bridge
// gateway. Resolve that peer from the kernel table, never from HTTP headers.
export async function dockerGatewayPeer() {
  const raw = await readFile('/proc/net/route', 'utf8');
  const defaults = raw
    .trim()
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(
      (row) =>
        row[1] === '00000000' &&
        row[7] === '00000000' &&
        (parseInt(row[3], 16) & 3) === 3 &&
        /^[0-9a-f]{8}$/i.test(row[2]),
    );
  if (defaults.length !== 1)
    throw new Error('Expected a dedicated Docker bridge with one default gateway.');
  return Buffer.from(defaults[0][2], 'hex').reverse().join('.');
}
