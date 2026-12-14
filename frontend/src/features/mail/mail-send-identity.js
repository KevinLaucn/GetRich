export function defaultMailSignature(account, kind) {
  if (!account || (kind === 'new'
    ? account.defaultNewSignature === false
    : account.defaultReplySignature === false)) return null;
  return account.signatureHtml || null;
}
