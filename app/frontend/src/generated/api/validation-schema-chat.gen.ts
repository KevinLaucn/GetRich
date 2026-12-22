// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zSocialInboxAccount, zSocialInboxChannel, zSocialInboxConfiguration } from './validation-schema-core.gen.ts';

export const zSocialInboxChannelUpdateRequest = z.object({
    accountIds: z.array(z.string()).nullish(),
    channel: zSocialInboxChannel,
    enabled: z.boolean().nullish(),
    revision: z.string()
});

export const zSocialInboxConfigurationUpdate = z.object({
    accountIds: z.array(z.string()),
    revision: z.string()
});

export const zSocialInboxConversation = z.object({
    accountId: z.string(),
    accountUsername: z.string().nullish(),
    archived: z.boolean(),
    channel: zSocialInboxChannel,
    id: z.string(),
    name: z.string(),
    participantPicture: z.string().nullish(),
    participantUsername: z.string().nullish(),
    preview: z.string(),
    unread: z.boolean(),
    updatedAt: z.string()
});

export const zSocialInboxList = z.object({
    accounts: z.array(zSocialInboxAccount),
    conversations: z.array(zSocialInboxConversation),
    failedAccountIds: z.array(z.string()),
    nextCursor: z.string().nullish(),
    truncated: z.boolean(),
    webhookChangeToken: z.string().nullish()
});

export const zSocialInboxMessage = z.object({
    deliveryStatus: z.string().nullish(),
    id: z.string(),
    outgoing: z.boolean(),
    sentAt: z.string().nullish(),
    text: z.string()
});

export const zSocialInboxMessageQuery = z.object({
    accountId: z.string(),
    conversationId: z.string(),
    cursor: z.string().nullish()
});

export const zSocialInboxMessages = z.object({
    messages: z.array(zSocialInboxMessage),
    nextCursor: z.string().nullish()
});

export const zSocialInboxPageQuery = z.object({
    accountId: z.string().nullish(),
    archived: z.boolean().nullish(),
    cursor: z.string().nullish()
});

export const zSocialInboxReplyRequest = z.object({
    accountId: z.string(),
    conversationId: z.string(),
    idempotencyKey: z.string(),
    text: z.string()
});

export const zSocialInboxReplyResponse = z.object({
    conversationId: z.string(),
    messageId: z.string().nullish()
});

export const zSocialInboxWebhookStatus = z.object({
    changeToken: z.string(),
    configured: z.boolean(),
    lastEventAt: z.string().nullish(),
    lastTestAt: z.string().nullish()
});

export const zSocialInboxReadResponse = zSocialInboxList;

export const zSocialInboxConfigurationReadResponse = zSocialInboxConfiguration;

export const zSocialInboxConfigurationUpdateBody = zSocialInboxConfigurationUpdate;

export const zSocialInboxConfigurationUpdateResponse = zSocialInboxConfiguration;

export const zSocialInboxChannelUpdateBody = zSocialInboxChannelUpdateRequest;

export const zSocialInboxChannelUpdateResponse = zSocialInboxConfiguration;

export const zSocialInboxMessagesReadBody = zSocialInboxMessageQuery;

export const zSocialInboxMessagesReadResponse = zSocialInboxMessages;

export const zSocialInboxPageReadBody = zSocialInboxPageQuery;

export const zSocialInboxPageReadResponse = zSocialInboxList;

export const zSocialInboxReplyBody = zSocialInboxReplyRequest;

export const zSocialInboxReplyResponse2 = zSocialInboxReplyResponse;

export const zSocialInboxWebhookStatusReadResponse = zSocialInboxWebhookStatus;
