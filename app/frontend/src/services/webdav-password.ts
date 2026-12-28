import type { WebDavCredentialDto } from './http-client.ts';
import type { webdavApi } from './webdav.ts';

type PasswordCopy = {
  credential: WebDavCredentialDto;
  signal: AbortSignal;
  currentCredential: () => WebDavCredentialDto | undefined;
  requestPassword: (signal: AbortSignal) => Promise<string | null>;
  revealPassword: typeof webdavApi.revealCredentialPassword;
  copy: (value: string) => Promise<void>;
};

// Recheck both async boundaries. A cached list can change while the account
// prompt or the reveal request is open. Never publish a password as query data.
export async function copyWebDavPassword({
  credential, signal, currentCredential, requestPassword, revealPassword, copy,
}: PasswordCopy) {
  const { id, generation } = credential;
  const isCurrent = () => {
    if (signal.aborted) return false;
    const current = currentCredential();
    return current?.id === id && current.generation === generation &&
      current.status === 'active' && current.passwordAvailable;
  };
  if (!isCurrent()) return;
  const accountPassword = await requestPassword(signal);
  if (!accountPassword || !isCurrent()) return;
  const { value } = await revealPassword(id, generation, accountPassword, signal);
  if (isCurrent()) await copy(value);
}
