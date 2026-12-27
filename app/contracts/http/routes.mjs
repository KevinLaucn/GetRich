import { apiOperationMetadata } from './api-operation-metadata.gen.mjs';

// Compatibility is limited to legacy error-code semantics and rules that can't
// be expressed by the generated operation's ordinary field schemas. Method,
// path, transport and every structural contract come from Rust OpenAPI.
const bodyError = {
  mailUnread: 'invalid_mail_input',
  mailArchive: 'invalid_mail_input',
  mailSpam: 'invalid_mail_input',
  mailTrash: 'invalid_mail_input',
  mailSend: 'invalid_mail_input',
  mailSenderName: 'invalid_sender_name',
  mailSignature: 'invalid_mail_signature',
  mailSenderDefaults: 'invalid_input',
  mailDisconnect: 'mail_confirmation_mismatch',
};
export const routes = Object.freeze(Object.fromEntries(
  Object.entries(apiOperationMetadata).map(([id, metadata]) => [id,
    Object.freeze(bodyError[id] ? {...metadata, bodyError: bodyError[id]} : metadata)]),
));

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const genuineObject = (value) => object(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const undoSecondsValid = (value) => [0, 3, 5, 10].includes(value);
const currencyCodesValid = (codes) => Array.isArray(codes) && codes.every(code => typeof code === 'string' && /^[A-Z0-9]{2,10}$/.test(code));
const optionalCurrencyCodesValid = (payload) => payload.enabledAssets === undefined || currencyCodesValid(payload.enabledAssets);
const presentFields = (record) => Object.values(record).filter(value => value !== undefined);

/** Preserve request normalization and non-structural domain checks. Run the
 * generated operation schema on the returned data; this is not an alternate
 * parser and deliberately leaves unknown/malformed fields for it to reject. */
export function legacyRequestFallback(id, payload) {
  const success = (data = payload) => ({ success: true, data });
  const failure = { success: false };
  switch (id) {
    case 'accountLogin': {
      if (!genuineObject(payload) || typeof payload.email !== 'string') return failure;
      return success({...payload, email: payload.email.trim().toLowerCase()});
    }
    case 'preferencesUpdate': {
      // The PATCH handler rejects explicit null and a patch that writes nothing.
      if (!genuineObject(payload)) return failure;
      const values = presentFields(payload);
      if (!values.length || values.includes(null) ||
        (payload.mailUndoSendSeconds !== undefined && !undoSecondsValid(payload.mailUndoSendSeconds))) return failure;
      return success();
    }
    case 'frankfurterUpdate':
    case 'frankfurterTest': {
      // A vector of string currency codes shares the scalar format. Utoipa's
      // array annotation describes cardinality, not this item constraint.
      if (!genuineObject(payload) || presentFields(payload).includes(null) || !optionalCurrencyCodesValid(payload)) return failure;
      return success();
    }
    case 'mailSend': {
      if (!genuineObject(payload)) return failure;
      // The draft reference is a pair: provider draft ID and its revision must
      // either both be supplied or both absent; never overwrite by guessing.
      const draft = payload.draft;
      if (draft !== undefined && (!genuineObject(draft) ||
        ((draft.id !== undefined) !== (draft.revision !== undefined)))) return failure;
      return success();
    }
    default:
      return success();
  }
}

/** Status-specific values and business invariants are not inferred from a
 * common response DTO (e.g. PushTestResponse is used for both 2xx and errors). */
export function legacyResponseFallback(id, data) {
  switch (id) {
    case 'preferencesRead':
    case 'preferencesUpdate':
      return object(data) && undoSecondsValid(data.mailUndoSendSeconds);
    case 'frankfurterRead':
    case 'frankfurterUpdate':
      return object(data) && currencyCodesValid(data.enabledAssets);
    case 'pushTest':
      return object(data) && ['sent', 'quiet', 'empty'].includes(data.result);
    case 'pushAck':
      return object(data) && data.accepted === true;
    case 'mailTrash':
      // Untagged union variants have exactly one outcome discriminator.
      return object(data) && (Object.hasOwn(data, 'restored') !== Object.hasOwn(data, 'trashed')) &&
        Object.keys(data).every(key => ['restored', 'trashed', 'mutationId'].includes(key));
    case 'mailArchive':
      return object(data) && data.archived === true;
    case 'mailDisconnect':
      return object(data) && data.disconnected === true;
    // The verified variant originally permitted newer authorization metadata;
    // unverified variants have only the single state discriminator.
    case 'zernioStatus':
      return object(data) && (data.state === 'verified' || Object.keys(data).length === 1);
    default:
      return true;
  }
}

/** Only the old structured failure envelopes not covered by ApiErrorResponse. */
export function legacyFailureMatches(id, data) {
  if (!object(data) || Object.keys(data).length !== 1) return false;
  return (id === 'pushTest' && ['gone', 'retry', 'failed', 'disabled'].includes(data.result)) ||
    (id === 'pushAck' && data.accepted === false);
}
