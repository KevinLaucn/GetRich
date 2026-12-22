// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import { zAgentMessagesListResponse, zAgentModelsListResponse, zAgentPreferencesReadResponse, zAgentPreferencesUpdateBody, zAgentPreferencesUpdateResponse, zAgentProvidersListResponse, zAgentRunsCancelResponse, zAgentRunsStreamBody, zAgentRunsStreamResponse, zAgentSessionsCreateBody, zAgentSessionsCreateResponse, zAgentSessionsDeleteResponse, zAgentSessionsGetResponse, zAgentSessionsListResponse, zAgentUsageReadResponse } from './validation-schema-assistant.gen.ts';

export default {
  "agentMessagesList": { response: zAgentMessagesListResponse },
  "agentModelsList": { response: zAgentModelsListResponse },
  "agentPreferencesRead": { response: zAgentPreferencesReadResponse },
  "agentPreferencesUpdate": { response: zAgentPreferencesUpdateResponse, body: zAgentPreferencesUpdateBody },
  "agentProvidersList": { response: zAgentProvidersListResponse },
  "agentRunsCancel": { response: zAgentRunsCancelResponse },
  "agentRunsStream": { response: zAgentRunsStreamResponse, body: zAgentRunsStreamBody },
  "agentSessionsCreate": { response: zAgentSessionsCreateResponse, body: zAgentSessionsCreateBody },
  "agentSessionsDelete": { response: zAgentSessionsDeleteResponse },
  "agentSessionsGet": { response: zAgentSessionsGetResponse },
  "agentSessionsList": { response: zAgentSessionsListResponse },
  "agentUsageRead": { response: zAgentUsageReadResponse },
};
