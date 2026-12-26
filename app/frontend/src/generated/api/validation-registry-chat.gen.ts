// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import { zGetConnectionCapabilitiesResponse, zGetConnectionsResponse, zPostConnectionConversationsBody, zPostConnectionConversationsResponse, zPostConnectionMessagesBody, zPostConnectionMessagesResponse, zPostConnectionResolveSendIntentBody, zPostConnectionResolveSendIntentResponse, zPostConnectionSendBody, zPostConnectionSendIntentBody, zPostConnectionSendIntentResponse, zPostConnectionSendResponse, zPostNativeWebsiteMarkReadBody, zPostNativeWebsiteMarkReadResponse, zPutNativeWebsiteConnectionBody, zPutNativeWebsiteConnectionResponse, zSocialInboxChannelUpdateBody, zSocialInboxChannelUpdateResponse, zSocialInboxConfigurationReadResponse, zSocialInboxConfigurationUpdateBody, zSocialInboxConfigurationUpdateResponse, zSocialInboxMessagesReadBody, zSocialInboxMessagesReadResponse, zSocialInboxPageReadBody, zSocialInboxPageReadResponse, zSocialInboxReadResponse, zSocialInboxReplyBody, zSocialInboxReplyResponse2, zSocialInboxWebhookStatusReadResponse } from './validation-schema-chat.gen.ts';

export default {
  "getConnectionCapabilities": { response: zGetConnectionCapabilitiesResponse },
  "getConnections": { response: zGetConnectionsResponse },
  "postConnectionConversations": { response: zPostConnectionConversationsResponse, body: zPostConnectionConversationsBody },
  "postConnectionMessages": { response: zPostConnectionMessagesResponse, body: zPostConnectionMessagesBody },
  "postConnectionResolveSendIntent": { response: zPostConnectionResolveSendIntentResponse, body: zPostConnectionResolveSendIntentBody },
  "postConnectionSend": { response: zPostConnectionSendResponse, body: zPostConnectionSendBody },
  "postConnectionSendIntent": { response: zPostConnectionSendIntentResponse, body: zPostConnectionSendIntentBody },
  "postNativeWebsiteMarkRead": { response: zPostNativeWebsiteMarkReadResponse, body: zPostNativeWebsiteMarkReadBody },
  "putNativeWebsiteConnection": { response: zPutNativeWebsiteConnectionResponse, body: zPutNativeWebsiteConnectionBody },
  "socialInboxChannelUpdate": { response: zSocialInboxChannelUpdateResponse, body: zSocialInboxChannelUpdateBody },
  "socialInboxConfigurationRead": { response: zSocialInboxConfigurationReadResponse },
  "socialInboxConfigurationUpdate": { response: zSocialInboxConfigurationUpdateResponse, body: zSocialInboxConfigurationUpdateBody },
  "socialInboxMessagesRead": { response: zSocialInboxMessagesReadResponse, body: zSocialInboxMessagesReadBody },
  "socialInboxPageRead": { response: zSocialInboxPageReadResponse, body: zSocialInboxPageReadBody },
  "socialInboxRead": { response: zSocialInboxReadResponse },
  "socialInboxReply": { response: zSocialInboxReplyResponse2, body: zSocialInboxReplyBody },
  "socialInboxWebhookStatusRead": { response: zSocialInboxWebhookStatusReadResponse },
};
