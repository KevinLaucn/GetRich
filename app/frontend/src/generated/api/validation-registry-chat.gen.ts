// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import { zSocialInboxChannelUpdateBody, zSocialInboxChannelUpdateResponse, zSocialInboxConfigurationReadResponse, zSocialInboxConfigurationUpdateBody, zSocialInboxConfigurationUpdateResponse, zSocialInboxMessagesReadBody, zSocialInboxMessagesReadResponse, zSocialInboxPageReadBody, zSocialInboxPageReadResponse, zSocialInboxReadResponse, zSocialInboxReplyBody, zSocialInboxReplyResponse2, zSocialInboxWebhookStatusReadResponse } from './validation-schema-chat.gen.ts';

export default {
  "socialInboxChannelUpdate": { response: zSocialInboxChannelUpdateResponse, body: zSocialInboxChannelUpdateBody },
  "socialInboxConfigurationRead": { response: zSocialInboxConfigurationReadResponse },
  "socialInboxConfigurationUpdate": { response: zSocialInboxConfigurationUpdateResponse, body: zSocialInboxConfigurationUpdateBody },
  "socialInboxMessagesRead": { response: zSocialInboxMessagesReadResponse, body: zSocialInboxMessagesReadBody },
  "socialInboxPageRead": { response: zSocialInboxPageReadResponse, body: zSocialInboxPageReadBody },
  "socialInboxRead": { response: zSocialInboxReadResponse },
  "socialInboxReply": { response: zSocialInboxReplyResponse2, body: zSocialInboxReplyBody },
  "socialInboxWebhookStatusRead": { response: zSocialInboxWebhookStatusReadResponse },
};
