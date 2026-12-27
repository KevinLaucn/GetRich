import { z } from 'zod';

const s = z.string();
const b = z.boolean();
const positive = z.number().int().nonnegative();
const count = positive.nullable();
const empty = z.strictObject({});
const ok = (key) => z.strictObject({ [key]: z.literal(true) });
const nullableText = s.nullable();
const optBool = b.optional();
const opaqueId = s.regex(/^[a-f0-9]{64}$/);
const uuid = s.regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
const threadId = z.union([opaqueId, uuid]);
const time = s.regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const preferenceText = s.max(128).refine((v) => v.trim().length > 0);
const sender = z.strictObject({
  email: s.max(254).refine((v) => v.trim().includes('@')),
  name: s.max(128).optional(),
  blockedAt: s.max(64).optional(),
});
const maxBlockedSenders = 500;
// Allow the maximum list even when every UTF-16 unit is JSON-escaped (six bytes per unit).
export const preferencesPatchBodyLimit = maxBlockedSenders * (6 * (254 + 128 + 64) + 64) + 8192;
const preferences = z.strictObject({
  mailRemoteImagesEnabled: b,
  mailRemoteImagesMode: z.enum(['manual', 'always', 'never']),
  mailOpenTrackingEnabled: b,
  mailBlockTrackersEnabled: b,
  mailNotificationsEnabled: b,
  chatNotificationsEnabled: b.optional(),
  taskNotificationsEnabled: b.optional(),
  mailNotificationScope: preferenceText,
  mailNotificationPreview: b,
  mailNotificationSound: b,
  quietHoursEnabled: b,
  quietHoursStart: time,
  quietHoursEnd: time,
  browserNotificationsEnabled: b,
  mailDefaultSendAccount: preferenceText,
  mailDefaultReplyMode: z.enum(['reply', 'replyAll']),
  mailUndoSendSeconds: z.literal([0, 3, 5, 10]),
  mailAutoArchiveOnSend: b,
  mailBlockedSenders: z.array(sender).max(maxBlockedSenders),
});
const preferencesPatch = preferences.partial().refine((v) => Object.keys(v).length > 0);
const session = z.strictObject({ email: s, isSuperAdmin: b, vaultwardenOrigin: s.optional() });
const subscription = z.strictObject({
  endpoint: s.max(2048),
  expirationTime: z.number().nullable().optional(),
  keys: z.strictObject({ p256dh: s, auth: s }),
});
export const foregroundMail = z.strictObject({
  receipt: uuid,
  id: s,
  title: s,
  subtitle: s,
  description: s,
  account: s,
  path: s.regex(/^\/app\/mail(?:[?/#]|$)/),
});
export const apiError = z.strictObject({ error: s.min(1), retryAfter: positive.optional() });
export const apiFailureMatches = (route, data) =>
  apiError.safeParse(data).success || Boolean(route?.failure?.safeParse(data).success);

const make = (
  method,
  path,
  { query = empty, params, body, response, transport = 'json', bodyError, failure } = {},
) => Object.freeze({ method, path, query, params, body, response, transport, bodyError, failure });
const accountRoot = '/api/account';
const mailRoot = '/api/mail';
const a = (method, path, opts) => make(method, accountRoot + path, opts);
const m = (method, path, opts) => make(method, mailRoot + path, opts);
const response = (schema) => ({ response: schema });
const account = z.strictObject({ account: opaqueId });
const mailbox = z.strictObject({
  id: opaqueId,
  email: s,
  provider: s,
  canWrite: optBool,
  canDisconnect: optBool,
  canSetSenderName: optBool,
  senderName: s.optional(),
  signatureHtml: s.optional(),
  canSetSignature: optBool,
  replyTo: s.optional(),
  aliases: z.array(s).optional(),
  defaultNewSignature: optBool,
  defaultReplySignature: optBool,
  canSetSenderDefaults: optBool,
  canTrack: optBool,
  authStatus: s.optional(),
  reauthReason: s.optional(),
});
const contact = z.strictObject({ name: s, email: s });
const baseThread = z.strictObject({ id: threadId, subject: s, unread: b, starred: b });
const tracking = z.enum(['opened', 'pending']);
const thread = baseThread.extend({
  snippet: s,
  participants: z.array(contact).max(8),
  representativeFrom: z.array(contact).max(8).optional(),
  representativeTo: z.array(contact).max(8).optional(),
  hasAttachments: b,
  timestamp: count,
  count,
  tracking: tracking.optional(),
  trackingOpenedAt: nullableText.optional(),
});
const inlineAssetRef = z.strictObject({
  cid: s,
  assetRef: s,
  sourceRevision: s,
  authGeneration: z.number().int().optional(),
});
const attachmentMeta = z.strictObject({
  id: opaqueId,
  filename: s,
  contentType: s,
  byteSize: count,
  assetRef: s.optional(),
  sourceRevision: s.optional(),
  authGeneration: z.number().int().optional(),
});
const message = z.strictObject({
  id: opaqueId,
  from: z.array(contact),
  to: z.array(contact),
  cc: z.array(contact),
  replyTo: z.array(contact),
  subject: s,
  timestamp: count,
  snippet: s,
  body: s,
  bodyMissing: b,
  truncated: b,
  tracking: tracking.optional(),
  trackingOpenedAt: nullableText.optional(),
  sent: optBool,
  unread: optBool,
  inlineIds: z.array(s),
  inlineAssetRefs: z.array(inlineAssetRef).optional(),
  attachments: z.array(attachmentMeta),
  files: z.array(s),
  originalThreadId: threadId.optional(),
  conversationId: threadId.optional(),
});
const preview = z.strictObject({
  id: s,
  timestamp: positive,
  sender: s,
  senderEmail: s,
  subject: s,
  snippet: s,
  threadId: threadId.optional(),
});
const source = z.literal('archive').optional();
const page = { nextCursor: s.nullable(), source };
const messageQuery = account.extend({ thread: threadId, message: opaqueId });
const sync = z.strictObject({
  enabled: b,
  state: s,
  syncedCount: positive,
  totalCount: count,
  lastCompletedAt: nullableText,
  lastManualCompletedAt: nullableText.optional(),
  lastSyncedAt: nullableText.optional(),
  error: nullableText.optional(),
  finishedAt: nullableText.optional(),
  requested: optBool,
});
const health = { state: z.enum(['connected', 'reauthorize', 'unknown']), checkedAt: s };
const publicConfig = z.strictObject({
  name: s,
  applicationId: s,
  region: z.enum(['us', 'eu']),
  environment: nullableText.optional(),
  callback: nullableText.optional(),
  accounts: z.array(z.strictObject({ email: nullableText, provider: nullableText })),
});
const senderDefaults = z.strictObject({
  senderName: s.optional(),
  replyTo: s,
  aliases: z.array(s).max(10),
  defaultNewSignature: b,
  defaultReplySignature: b,
});
const mailRecipient = z.strictObject({ email: s.max(320), name: s.max(400).nullish() });
const send = z.strictObject({
  kind: z.enum(['new', 'reply', 'forward']),
  subject: s.max(998),
  body: s.min(1),
  requestKey: s,
  draft: z.strictObject({
    mailbox: opaqueId,
    localId: z.uuid(),
    id: s.min(1).max(1024).optional(),
    revision: s.regex(/^[a-fA-F0-9]{64}$/).optional(),
  }).refine((draft) => (draft.id === undefined) === (draft.revision === undefined)).optional(),
  to: z.array(mailRecipient).min(1).max(50),
  cc: z.array(mailRecipient).max(50).nullish(),
  bcc: z.array(mailRecipient).max(50).nullish(),
  fromEmail: s.max(320).optional(),
  thread: threadId.optional(),
  message: opaqueId.optional(),
  tracking: optBool,
  delaySeconds: z.number().int().min(0).max(30).optional(),
  archiveAfterSend: optBool,
  files: z
    .array(
      z.strictObject({
        filename: s.max(255),
        content: s,
        content_type: s.optional(),
        content_id: s.nullish(),
      }),
    )
    .max(40)
    .optional(),
  stagedAttachments: z
    .array(
      z.strictObject({
        id: z.uuid(),
        sha256: s.regex(/^[a-fA-F0-9]{64}$/),
        byteSize: z.number().int().min(0).max(18_000_000),
      }),
    )
    .max(40)
    .optional(),
});
const view = z.enum(['inbox', 'important', 'other', 'unread', 'starred', 'sent', 'all', 'archive', 'junk', 'trash']);
const mailSendState = z.enum(['pending', 'running', 'sent', 'cancelled', 'failed', 'unconfirmed']);
const mailSendResult = z.strictObject({
  sent: b,
  errorCode: s.optional(),
  jobId: s.optional(),
  state: mailSendState.optional(),
  undoUntil: s.optional(),
  admissionRejected: b.optional(),
  rejectedRequestKey: s.optional(),
});
const mailSendStatusResult = z.strictObject({
  jobId: s,
  state: mailSendState,
  errorCode: s.optional(),
  undoUntil: s.optional(),
  messageId: s.optional(),
  threadId: s.optional(),
});
const mailSendCancelResult = z.strictObject({
  jobId: s,
  cancelled: b,
  state: mailSendState,
});
const mailSendHistoryResult = z.strictObject({
  items: z.array(z.strictObject({
    jobId: s,
    state: mailSendState,
    submittedAt: s,
    updatedAt: s,
    errorCode: s.optional(),
    undoUntil: s.optional(),
    sentCopyConfirmedAt: s.optional(),
    deliveryFailure: z.strictObject({
      smtpCode: z.number().int(),
      reportedAt: s,
      threadIds: z.array(s).max(2).optional(),
    }).optional(),
  })).max(40),
  truncated: b,
});
const mailRead = (path, result, query = account) =>
  m('GET', '/' + path, { query, response: result });
const mailWrite = (path, body, result, bodyError = 'invalid_mail_input') =>
  m('POST', '/' + path, { query: account, body, response: result, bodyError });
// The legacy parity registry permits the new opt-in only for these existing
// mutation operations; strict old callers may continue omitting it.
const mailMutationWrite = (path, body, result) =>
  m('POST', '/' + path, {
    query: account.extend({ async: z.enum(['true', 'false']).optional() }),
    body, response: result, bodyError: 'invalid_mail_input',
  });
const mutationResult = (field) => z.strictObject({
  [field]: b, mutationId: s.nullish(),
});

const frankfurterSettings = z.strictObject({
  apiUrl: s.optional(),
  enabled: z.boolean(),
  baseCurrency: z.string().regex(/^[A-Z0-9]{2,10}$/),
  enabledAssets: z.array(z.string().regex(/^[A-Z0-9]{2,10}$/)).max(32),
  // Stored for compatibility; currently not a background schedule.
  syncFrequency: z.enum(['15m', 'hourly', '6h', 'daily']),
  lastStatus: z.enum(['healthy', 'error', 'unverified']),
  lastCheckedAt: nullableText,
});

export const routes = Object.freeze({
  systemCapabilities: make('GET', '/api/system/capabilities', {
    query: empty,
    response: z.strictObject({
      serverVersion: s,
      apiVersion: s,
      minDesktopVersion: s,
      recommendedDesktopVersion: s,
      accountApiEnabled: b,
      mailEnabled: b,
      capabilities: z.array(s),
    }),
  }),
  accountSession: a('GET', '/session', response(session)),
  accountLogin: a('POST', '/login', {
    body: z.strictObject({
      email: s
        .trim()
        .toLowerCase()
        .max(254)
        .regex(/^[^@\s]+@[^@\s]+$/),
      password: s.min(1).max(128),
    }),
    response: session,
  }),
  accountLogout: a('POST', '/logout', response(empty)),
  preferencesRead: a('GET', '/mail-preferences', response(preferences)),
  preferencesUpdate: a('PATCH', '/mail-preferences', {
    body: preferencesPatch,
    response: preferences,
  }),
  zernioStatus: a(
    'GET',
    '/integrations/zernio/status',
    response(
      z.discriminatedUnion('state', [
        // Keep checking legacy fields; new authorization metadata is owned by OpenAPI.
        z.object({
          state: z.literal('verified'),
          accountCount: positive,
          connectedCount: positive,
          reconnectCount: positive,
          parkedCount: positive,
        }),
        z.strictObject({
          state: z.enum([
            'not_configured',
            'unavailable',
            'invalid_key',
            'insufficient_access',
            'billing_required',
            'rate_limited',
          ]),
        }),
      ]),
    ),
  ),
  frankfurterRead: a('GET', '/integrations/frankfurter', response(frankfurterSettings)),
  frankfurterUpdate: a('PATCH', '/integrations/frankfurter', {
    body: frankfurterSettings.pick({
      enabled: true, apiUrl: true, baseCurrency: true, enabledAssets: true, syncFrequency: true,
    }).partial(),
    response: frankfurterSettings,
  }),
  frankfurterTest: a('POST', '/integrations/frankfurter/test', {
    body: z.strictObject({
      apiUrl: s.optional(),
      baseCurrency: z.string().regex(/^[A-Z0-9]{2,10}$/).optional(),
      enabledAssets: z.array(z.string().regex(/^[A-Z0-9]{2,10}$/)).max(32).optional(),
    }),
    response: z.strictObject({
      state: z.enum(['healthy', 'error']),
      checkedAt: s,
      sampleDate: s,
      sampleRates: z
        .array(
          z.strictObject({
            quote: z.string().regex(/^[A-Z0-9]{2,10}$/),
            rate: z.number().finite(),
          }),
        )
        .max(10),
      message: s,
    }),
  }),
  pushStatus: a(
    'GET',
    '/mail-push',
    response(z.strictObject({ publicKey: s, endpointHash: nullableText })),
  ),
  pushSubscribe: a('POST', '/mail-push', {
    body: z.strictObject({ subscription, timeZone: s.max(128).optional() }),
    response: empty,
  }),
  pushDelete: a('DELETE', '/mail-push', response(empty)),
  pushTest: a('POST', '/mail-push/test', {
    body: z.strictObject({ testId: uuid }),
    response: z.strictObject({ result: z.enum(['sent', 'quiet', 'empty']) }),
    failure: z.strictObject({ result: z.enum(['gone', 'retry', 'failed', 'disabled']) }),
  }),
  pushAck: a('POST', '/mail-push/foreground/ack', {
    body: z.strictObject({ receipt: uuid }),
    response: z.strictObject({ accepted: z.literal(true) }),
    failure: z.strictObject({ accepted: z.literal(false) }),
  }),
  pushForeground: a('GET', '/mail-push/foreground', { transport: 'sse' }),
  mailAccounts: mailRead('accounts', z.strictObject({ accounts: z.array(mailbox) }), empty),
  mailContactPicture: mailRead(
    'contact-picture',
    z.strictObject({ url: nullableText, source: s.optional() }),
    account.extend({ email: s.max(320).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/) }),
  ),
  mailInbox: mailRead(
    'inbox',
    z.strictObject({ threads: z.array(thread), ...page }),
    account.extend({ cursor: opaqueId.optional(), view: view.optional(), search: s.max(200).optional() }),
  ),
  mailThread: mailRead(
    'thread',
    z.strictObject({ messages: z.array(message), ...page, refreshing: optBool }),
    account.extend({ thread: threadId, cursor: opaqueId.optional(), cache: z.literal('archive').optional(), scope: z.enum(['conversation', 'original_thread']).optional() }),
  ),
  mailThreadRoute: mailRead(
    'thread-route',
    z.strictObject({ account: opaqueId, thread: baseThread }),
    z.strictObject({ thread: uuid }),
  ),
  mailMessage: mailRead(
    'message', z.strictObject({ message }), messageQuery.extend({ purpose: z.literal('compose').optional() }),
  ),
  mailInlineImage: mailRead(
    'inline-image',
    z.strictObject({ url: s }),
    messageQuery.extend({ cid: s.regex(/^[\w.@+-]{1,256}$/), purpose: z.literal('forward').optional() }),
  ),
  mailRawMessage: m('GET', '/raw-message', { query: messageQuery, transport: 'binary' }),
  mailAttachment: m('GET', '/attachment', {
    query: messageQuery.extend({
      attachment: opaqueId,
      preview: z.enum(['pdf', 'thumb']).optional(),
      maxBytes: s.regex(/^[1-9]\d{0,7}$/).refine((value) => Number(value) <= 32 * 1024 * 1024).optional(),
    }),
    transport: 'binary',
  }),
  mailUnreadCount: mailRead('unread-count', z.strictObject({ unreadCount: count })),
  mailTotalCount: mailRead('total-count', z.strictObject({ totalCount: count })),
  mailSidebarCounts: mailRead(
    'sidebar-counts',
    z.strictObject({
      allCount: count,
      importantCount: count,
      junkUnreadCount: count,
      trashUnreadCount: count,
    }),
  ),
  mailNotificationPreview: mailRead(
    'notification-preview',
    z.strictObject({ messages: z.array(preview) }),
  ),
  mailSync: mailRead('sync-status', sync),
  mailSyncRetry: m('POST', '/sync-retry', {
    query: account,
    body: empty.optional(),
    response: sync,
  }),
  mailResync: m('POST', '/resync', { query: account, body: empty.optional(), response: sync }),
  mailHealthSummary: m('GET', '/health-summary', {
    response: z.strictObject({
      overallStatus: s,
      windowDescription: s,
      webhookPending: count,
      webhookErrors7d: count,
      latestWebhookReceivedAt: nullableText,
      latestWebhookFinishedAt: nullableText,
      sendSucceeded7d: count,
      sendUnconfirmed: count,
      sendFailed7d: count,
      notifications: z.strictObject({
        queued: count,
        oldestDueAt: nullableText,
        failedJobs7d: count,
        processedWithoutDelivery7d: count,
        foregroundAcknowledged7d: count,
        pushServiceAccepted7d: count,
      }).optional(),
      accounts: z.array(
        z.strictObject({
          accountId: s,
          address: s,
          provider: s,
          connected: b,
          disconnectedAt: nullableText,
          syncState: s,
          syncAttempts: count,
          syncError: nullableText,
          nextAt: nullableText,
          lastSyncedAt: nullableText,
          lastCompletedAt: nullableText,
          lastRepairAt: nullableText,
          lastFullAt: nullableText,
          localMessageCount: count,
        }),
      ),
    }),
  }),
  mailConnectionCheck: mailRead('connection-check', z.strictObject(health)),
  mailConnectionDetails: mailRead(
    'connection-details',
    z.strictObject({
      ...health,
      scopes: z.array(s).nullable(),
      createdAt: nullableText,
      updatedAt: nullableText,
    }),
  ),
  mailConnectionTest: mailRead('connection-test', z.strictObject({ ...health, readable: b })),
  mailWebhookStatus: mailRead(
    'webhook-status',
    z.strictObject({ state: s, messageEvents: z.array(s) }),
  ),
  mailAliases: mailRead(
    'aliases',
    z.strictObject({
      aliases: z.array(s),
      providerSenderName: nullableText,
      sendAsProfiles: z.array(z.strictObject({
        email: s,
        displayName: nullableText.optional(),
        replyTo: nullableText.optional(),
        signature: nullableText.optional(),
        isPrimary: optBool,
        isDefault: optBool,
      })).optional(),
    }),
  ),
  mailUnread: mailMutationWrite(
    'unread',
    z.strictObject({ thread: threadId, unread: b, message: opaqueId.optional() }),
    mutationResult('unread'),
  ),
  mailArchive: mailWrite('archive', z.strictObject({ thread: threadId, restore: optBool }), ok('archived')),
  mailSpam: mailMutationWrite('spam', z.strictObject({ thread: threadId }), mutationResult('spammed')),
  mailTrash: mailMutationWrite(
    'trash',
    z.strictObject({ thread: threadId, restore: optBool }),
    z.union([mutationResult('restored'), mutationResult('trashed')]),
  ),
  mailSend: mailWrite('send', send, mailSendResult),
  mailDraftAttachmentUpload: m('POST', '/drafts/attachments', {
    query: account.extend({
      draftLocalId: z.uuid(),
      filename: s.min(1).max(255),
      contentType: s.max(255).optional(),
      contentId: s.max(255).optional(),
      sha256: s.regex(/^[a-fA-F0-9]{64}$/).optional(),
      clientUploadKey: s.max(128).optional(),
    }),
    response: z.strictObject({
      id: z.uuid(),
      filename: s,
      contentType: s,
      contentId: nullableText.optional(),
      byteSize: count,
      sha256: s,
      authGeneration: count,
    }),
  }),
  mailDraftAttachmentStageFromMessage: m('POST', '/drafts/attachments/from-message', {
    body: z.strictObject({
      account: opaqueId,
      draftLocalId: z.uuid(),
      thread: threadId,
      message: opaqueId,
      partType: z.enum(['attachment', 'cid']),
      partId: s.min(1).max(512),
      clientUploadKey: s.max(128).optional(),
    }),
    response: z.strictObject({
      id: z.uuid(),
      filename: s,
      contentType: s,
      contentId: nullableText.optional(),
      byteSize: count,
      sha256: s,
      authGeneration: count,
    }),
  }),
  mailDraftAttachmentList: m('GET', '/drafts/attachments', {
    query: account.extend({ draftLocalId: z.uuid() }),
    response: z.strictObject({
      attachments: z.array(
        z.strictObject({
          id: z.uuid(),
          filename: s,
          contentType: s,
          contentId: nullableText.optional(),
          byteSize: count,
          sha256: s,
          authGeneration: count,
        }),
      ),
    }),
  }),
  mailDraftAttachmentDelete: m('DELETE', '/drafts/attachments', {
    query: account.extend({ draftLocalId: z.uuid(), attachmentId: z.uuid().optional(), clientUploadKey: z.string().min(1).max(128).optional(), prepareKey: z.uuid().optional(), finishPreparation: z.enum(['true', 'false']).optional() }),
    response: z.strictObject({ deleted: b }),
  }),
  mailSendHistory: mailRead('send-history', mailSendHistoryResult, account.extend({
    includeThreadRefs: z.enum(['true', 'false']).optional(),
  })),
  mailSendStatus: m('GET', '/send/{jobId}', {
    params: z.strictObject({ jobId: s }),
    response: mailSendStatusResult,
  }),
  mailSendCancel: m('POST', '/send/{jobId}/cancel', {
    params: z.strictObject({ jobId: s }),
    response: mailSendCancelResult,
  }),
  mailSendRelease: m('POST', '/send/{jobId}/release', {
    params: z.strictObject({ jobId: s }),
    body: z.strictObject({ account: opaqueId }),
    response: z.strictObject({ released: b }),
  }),
  mailSenderName: mailWrite(
    'sender-name',
    z.strictObject({ name: s }),
    z.strictObject({ senderName: s }),
    'invalid_sender_name',
  ),
  mailSignature: mailWrite(
    'signature',
    z.strictObject({ signatureHtml: s }),
    z.strictObject({ signatureHtml: s }),
    'invalid_mail_signature',
  ),
  mailSenderDefaults: mailWrite(
    'sender-defaults',
    senderDefaults.partial(),
    senderDefaults,
    'invalid_input',
  ),
  mailDisconnect: mailWrite(
    'disconnect',
    z.strictObject({ confirmEmail: s }),
    ok('disconnected'),
    'mail_confirmation_mismatch',
  ),
});

const byTransport = new Map(
  Object.values(routes).map((route) => [route.method + ' ' + route.path, route]),
);
export const findRoute = (method, path) => byTransport.get(method + ' ' + path);

export function parseQuery(route, entries) {
  const pairs = [...entries];
  if (new Set(pairs.map(([key]) => key)).size !== pairs.length) return { success: false };
  return route.query.safeParse(Object.fromEntries(pairs));
}

export const knownPath = (path) => Object.values(routes).some((route) => route.path === path);
