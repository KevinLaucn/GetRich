const permissions = [
  ['receive', '收件'],
  ['send', '发件'],
  ['contacts', '联系人'],
];

const googleScope = 'https://www.googleapis.com/auth/';
const graphScope = 'https://graph.microsoft.com/';

// Match only OAuth scopes documented for the current provider, not substring
// similarities. A provider without scope data (such as IMAP) stays unknown.
export function mailboxPermissions({ provider, scopes, state }) {
  const recognized = ['google', 'microsoft'].includes(provider);
  const known = state === 'connected' && recognized && Array.isArray(scopes) && scopes.length > 0;
  const exact = new Set(Array.isArray(scopes) ? scopes : []);
  let covered = {};
  if (known && provider === 'google') {
    const has = (...suffixes) => suffixes.some((name) => exact.has(googleScope + name));
    const full = exact.has('https://mail.google.com/');
    covered = {
      receive: full || has('gmail.readonly', 'gmail.modify'),
      send: full || has('gmail.send', 'gmail.compose', 'gmail.modify'),
      contacts: has('contacts.readonly', 'contacts'),
    };
  } else if (known && provider === 'microsoft') {
    const has = (...names) => names.some((name) => exact.has(name) || exact.has(graphScope + name));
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
  return permissions.map(([id, label]) => ({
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
