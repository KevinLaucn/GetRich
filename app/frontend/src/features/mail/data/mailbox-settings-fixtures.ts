import { demoMailAccounts, inboxMailAccounts } from './mail-accounts';

export interface SampleMailboxAccount {
  id: string;
  email: string;
  label?: string;
  provider: string;
  canSetSenderName: boolean;
  canSetSignature: boolean;
  canDisconnect: boolean;
  senderName: string;
  signatureHtml: string;
}

const sampleMailbox = (
  account: (typeof inboxMailAccounts)[number],
  provider: string = 'google',
): SampleMailboxAccount => ({
  ...account,
  provider,
  canSetSenderName: true,
  canSetSignature: true,
  canDisconnect: true,
  senderName: '',
  signatureHtml: '',
});

export const sampleMailboxSettingsAccounts: SampleMailboxAccount[] = inboxMailAccounts.map(
  (account) => sampleMailbox(account),
);

export function nextSampleMailbox(
  accounts: Array<{ id: string }>,
  provider: string,
): SampleMailboxAccount | null {
  const next = demoMailAccounts.find(({ id }) => !accounts.some((account) => account.id === id));
  return next ? sampleMailbox(next, provider) : null;
}

export const sampleMailboxConnection = {
  details: {
    state: 'connected' as const,
    scopes: [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/gmail.settings.basic',
      'openid',
    ],
  },
  webhook: { state: 'not_configured', messageEvents: [] as string[] },
  test: { state: 'connected' as const, readable: true },
};
