export interface MailSignatureAccount {
  defaultNewSignature?: boolean;
  defaultReplySignature?: boolean;
  signatureHtml?: string | null;
}

export function defaultMailSignature(
  account: MailSignatureAccount | null | undefined,
  kind: 'new' | 'reply' | 'forward',
): string | null {
  if (
    !account ||
    (kind === 'new'
      ? account.defaultNewSignature === false
      : account.defaultReplySignature === false)
  ) {
    return null;
  }
  return account.signatureHtml || null;
}
