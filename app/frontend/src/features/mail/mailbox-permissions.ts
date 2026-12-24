type PermissionId = 'receive' | 'send' | 'contacts' | 'settings';

const permissions: Array<[PermissionId, string]> = [
  ['receive', '收件'],
  ['send', '发件'],
  ['contacts', '联系人'],
];

const googleScope = 'https://www.googleapis.com/auth/';
const graphScope = 'https://graph.microsoft.com/';

export interface MailboxPermissionInput {
  provider: string;
  scopes?: string[] | null;
  state: string;
}

export interface MailboxPermissionItem {
  id: PermissionId;
  label: string;
  state: 'expired' | 'unknown' | 'granted' | 'missing';
}

export function mailboxPermissions({
  provider,
  scopes,
  state,
}: MailboxPermissionInput): MailboxPermissionItem[] {
  const recognized = ['google', 'microsoft'].includes(provider);
  const known = state === 'connected' && recognized && Array.isArray(scopes) && scopes.length > 0;
  const exact = new Set(Array.isArray(scopes) ? scopes : []);
  let covered: Partial<Record<PermissionId, boolean>> = {};
  if (known && provider === 'google') {
    const has = (...suffixes: string[]) => suffixes.some((name) => exact.has(googleScope + name));
    const full = exact.has('https://mail.google.com/');
    covered = {
      receive: full || has('gmail.readonly', 'gmail.modify'),
      send: full || has('gmail.send', 'gmail.compose', 'gmail.modify'),
      settings: full || has('gmail.settings.basic'),
    };
  } else if (known && provider === 'microsoft') {
    const has = (...names: string[]) =>
      names.some((name) => exact.has(name) || exact.has(graphScope + name));
    const mailWrite = has('Mail.ReadWrite', 'Mail.ReadWrite.Shared');
    covered = {
      receive: mailWrite || has('Mail.Read', 'Mail.Read.Shared'),
      send: mailWrite && has('Mail.Send'),
      contacts: has(
        'Contacts.Read',
        'Contacts.ReadWrite',
        'Contacts.Read.Shared',
        'Contacts.ReadWrite.Shared',
      ),
    };
  }
  const shown: Array<[PermissionId, string]> = provider === 'google'
    ? [['receive', '收件'], ['send', '发件'], ['settings', 'Gmail 邮箱设置']]
    : permissions;
  return shown.map(([id, label]) => ({
    id,
    label,
    state:
      state === 'reauthorize'
        ? 'expired'
        : !known
          ? 'unknown'
          : covered[id]
            ? 'granted'
            : 'missing',
  }));
}
