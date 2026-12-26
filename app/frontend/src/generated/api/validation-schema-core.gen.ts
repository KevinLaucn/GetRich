// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';

export const zChatChannel = z.enum([
    'website',
    'facebook',
    'instagram',
    'whatsapp'
]);

export const zMailbox = z.object({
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
    id: z.string(),
    provider: z.string(),
    reauthReason: z.string().nullish(),
    replyTo: z.string().nullish(),
    senderName: z.string().nullish(),
    signatureHtml: z.string().nullish()
});

export const zMailAccountsResponse = z.object({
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

export const zWorkspaceNotificationEvent = z.object({
    channel: zChatChannel.nullish(),
    createdAt: z.string(),
    description: z.string(),
    id: z.string(),
    kind: zNotificationKind,
    path: z.string(),
    previewRedacted: z.boolean(),
    receipt: z.string(),
    recipient: z.string(),
    sourceAccountId: z.string(),
    subtitle: z.string().nullish(),
    target: zNotificationTarget,
    title: z.string(),
    workspaceScope: z.string()
});
