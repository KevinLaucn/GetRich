// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';

export const zApiErrorResponse = z.strictObject({
    error: z.string().min(1),
    retryAfter: z.int().gte(0).optional()
});

export const zChatChannel = z.enum([
    'website',
    'facebook',
    'instagram',
    'whatsapp',
    'wechat'
]);

export const zForegroundMailEvent = z.strictObject({
    account: z.string(),
    description: z.string(),
    id: z.string(),
    path: z.string().regex(/^\/app\/mail(?:[?\/#]|$)/),
    receipt: z.string().regex(/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/),
    subtitle: z.string(),
    title: z.string()
});

export const zMailNotice = z.enum([
    'send_failed',
    'mutation_failed',
    'health',
    'disconnected',
    'sync_failed',
    'send_unconfirmed',
    'recovered',
    'opened'
]);

export const zMailbox = z.strictObject({
    aliases: z.array(z.string()).nullish(),
    authStatus: z.string().nullish(),
    canDisconnect: z.boolean().nullish(),
    canSetSenderDefaults: z.boolean().nullish(),
    canSetSenderName: z.boolean().nullish(),
    canSetSignature: z.boolean().nullish(),
    canTrack: z.boolean().nullish(),
    canWrite: z.boolean().nullish(),
    defaultNewSignature: z.boolean().nullish(),
    defaultReplySignature: z.boolean().nullish(),
    email: z.string(),
    id: z.string().regex(/^[a-f0-9]{64}$/),
    provider: z.string(),
    reauthReason: z.string().nullish(),
    replyTo: z.string().nullish(),
    senderName: z.string().nullish(),
    signatureHtml: z.string().nullish()
});

export const zMailAccountsResponse = z.strictObject({
    accounts: z.array(zMailbox)
});

export const zNotificationKind = z.enum([
    'mail_new',
    'chat_message',
    'task_reminder'
]);

export const zSocialInboxChannel = z.enum([
    'instagram',
    'facebook',
    'whatsapp'
]);

export const zNotificationTarget = z.union([
    z.object({
        threadId: z.string(),
        type: z.enum(['mail_thread'])
    }),
    z.object({
        accountId: z.string(),
        channel: zSocialInboxChannel,
        conversationId: z.string(),
        type: z.enum(['chat_conversation'])
    }),
    z.object({
        channel: zSocialInboxChannel.nullish(),
        type: z.enum(['chat_inbox'])
    }),
    z.object({
        channel: zChatChannel,
        connectionId: z.uuid(),
        externalThreadKey: z.string(),
        type: z.enum(['chat_connection_conversation'])
    }),
    z.object({
        taskId: z.string(),
        type: z.enum(['task_detail'])
    })
]);

export const zSocialInboxAccount = z.object({
    channel: zSocialInboxChannel,
    id: z.string(),
    label: z.string()
});

export const zSocialInboxChannelState = z.object({
    channel: zSocialInboxChannel,
    configuredEnabled: z.boolean(),
    effectiveEnabled: z.boolean(),
    selectedAccountCount: z.int().gte(0)
});

export const zSocialInboxConfiguration = z.object({
    accounts: z.array(zSocialInboxAccount),
    accountsUnavailable: z.boolean(),
    channelSettings: z.array(zSocialInboxChannelState),
    configured: z.boolean(),
    revision: z.string().nullish(),
    selectedAccountIds: z.array(z.string()),
    serviceEnabled: z.boolean()
});

export const zWorkspaceNotificationEvent = z.strictObject({
    channel: zChatChannel.nullish(),
    createdAt: z.string(),
    description: z.string(),
    id: z.string(),
    kind: zNotificationKind,
    mailNotice: zMailNotice.nullish(),
    path: z.string(),
    previewRedacted: z.boolean(),
    receipt: z.string(),
    recipient: z.string(),
    senderEmail: z.string().nullish(),
    sourceAccountId: z.string(),
    subtitle: z.string().nullish(),
    target: zNotificationTarget,
    title: z.string(),
    workspaceScope: z.string()
});

export const zMailAttachmentQuery2 = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/),
    message: z.string().regex(/^[a-f0-9]{64}$/),
    attachment: z.string().regex(/^[a-f0-9]{64}$/),
    preview: z.string().regex(/^(?:pdf|thumb)$/).nullish(),
    maxBytes: z.int().gte(1).lte(33554432).nullish()
});

export const zMailRawMessageQuery = z.object({
    account: z.string().regex(/^[a-f0-9]{64}$/),
    thread: z.string().regex(/^(?:[a-f0-9]{64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/),
    message: z.string().regex(/^[a-f0-9]{64}$/)
});
