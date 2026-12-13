// Local demo identities only. Connecting a real mailbox is not implemented.
export const demoMailAccounts = [
  { id: 'studio-demo', name: 'Kevin Lau', email: 'studio@huayin.example', initial: 'K' },
  { id: 'orders-demo', name: 'Hua Yin Orders', email: 'orders@huayin.example', initial: '订' },
  { id: 'support-demo', name: 'Hua Yin Support', email: 'support@huayin.example', initial: '客' },
];

export const defaultMailAccount = demoMailAccounts[0];

// Other demo identities are compose-only; list real inbox accounts here once connected.
export const inboxMailAccounts = [defaultMailAccount];
