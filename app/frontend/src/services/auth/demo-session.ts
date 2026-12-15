import { scryptAsync } from '@noble/hashes/scrypt.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

declare const __FACAI_DEMO_VERIFIER__: string | undefined;

export interface DemoSession {
  email: string;
}

const SESSION_KEY = 'fcj-demo-session-v1';

// This is a front-end preview, not an authentication boundary.
export async function verifyDemoAccount(
  email: unknown,
  password: unknown,
  verifier?: string,
): Promise<DemoSession | null> {
  if (typeof email !== 'string' || typeof password !== 'string') return null;
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized.length > 254 || !password || password.length > 128) return null;
  const [salt, digest] = (verifier ?? '').split(':');
  if (!/^[a-f0-9]{32}$/.test(salt) || !/^[a-f0-9]{64}$/.test(digest ?? '')) {
    throw new Error('Demo sign-in is not configured');
  }
  const derived = await scryptAsync(
    utf8ToBytes(JSON.stringify([normalized, password])),
    utf8ToBytes(salt),
    { N: 32768, r: 8, p: 1, dkLen: 32 },
  );
  return bytesToHex(derived) === digest ? { email: normalized } : null;
}

export function readDemoSession(): DemoSession | null {
  try {
    const session: unknown = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null');
    if (
      session &&
      typeof session === 'object' &&
      'email' in session &&
      typeof (session as { email: unknown }).email === 'string' &&
      (session as { email: string }).email
    ) {
      return { email: (session as { email: string }).email };
    }
    return null;
  } catch {
    return null;
  }
}

export async function signIn(email: string, password: string): Promise<DemoSession | null> {
  const session = await verifyDemoAccount(
    email,
    password,
    typeof __FACAI_DEMO_VERIFIER__ === 'string' ? __FACAI_DEMO_VERIFIER__ : undefined,
  );
  if (session) {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch {
      // The demo still works in memory if this browser blocks storage.
    }
  }
  return session;
}

export function signOut(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // The app also clears the in-memory session.
  }
}
