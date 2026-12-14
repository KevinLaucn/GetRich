import { demoMailAccounts, inboxMailAccounts } from './mail-accounts';

const sampleMailbox = (account, provider = 'google') => ({
  ...account,
  provider,
  canSetSenderName: true,
  canSetSignature: true,
  canDisconnect: true,
  senderName: '',
  signatureHtml: '',
});
export const sampleMailboxSettingsAccounts = inboxMailAccounts.map((account) =>
  sampleMailbox(account),
);
export function nextSampleMailbox(accounts, provider) {
  const next = demoMailAccounts.find(({ id }) => !accounts.some((account) => account.id === id));
  return next ? sampleMailbox(next, provider) : null;
}

// Separate, immutable fixture. No Nylas request or real account ID enters the
// example settings flow; use the same report and permission components.
export const sampleMailboxConnection = {
  details: {
    state: 'connected',
    scopes: [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/contacts.readonly',
      'openid',
    ],
  },
  webhook: { state: 'not_configured', messageEvents: [] },
  test: { state: 'connected', readable: true },
};
