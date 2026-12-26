// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import { zAccountLoginBody, zAccountLoginResponse, zAccountLogoutBody, zAccountLogoutResponse, zAccountSessionResponse, zDesktopSessionRefreshResponse, zPreferencesReadResponse, zPreferencesUpdateBody, zPreferencesUpdateResponse, zPushAckBody, zPushAckResponse2, zPushDeleteResponse, zPushForegroundResponse, zPushStatusResponse2, zPushSubscribeBody, zPushSubscribeResponse, zPushTestBody, zPushTestResponse2, zShippingToolQuoteRatesBody, zShippingToolQuoteRatesResponse, zSystemCapabilitiesResponse2, zToolsSettingsGetResponse, zToolsSettingsUpdateBody, zToolsSettingsUpdateResponse, zTranslationTextRunBody, zTranslationTextRunResponse } from './validation-schema-account.gen.ts';

export default {
  "accountLogin": { response: zAccountLoginResponse, body: zAccountLoginBody },
  "accountLogout": { response: zAccountLogoutResponse, body: zAccountLogoutBody },
  "accountSession": { response: zAccountSessionResponse },
  "desktopSessionRefresh": { response: zDesktopSessionRefreshResponse },
  "preferencesRead": { response: zPreferencesReadResponse },
  "preferencesUpdate": { response: zPreferencesUpdateResponse, body: zPreferencesUpdateBody },
  "pushAck": { response: zPushAckResponse2, body: zPushAckBody },
  "pushDelete": { response: zPushDeleteResponse },
  "pushForeground": { response: zPushForegroundResponse },
  "pushStatus": { response: zPushStatusResponse2 },
  "pushSubscribe": { response: zPushSubscribeResponse, body: zPushSubscribeBody },
  "pushTest": { response: zPushTestResponse2, body: zPushTestBody },
  "shippingToolQuoteRates": { response: zShippingToolQuoteRatesResponse, body: zShippingToolQuoteRatesBody },
  "systemCapabilities": { response: zSystemCapabilitiesResponse2 },
  "toolsSettingsGet": { response: zToolsSettingsGetResponse },
  "toolsSettingsUpdate": { response: zToolsSettingsUpdateResponse, body: zToolsSettingsUpdateBody },
  "translationTextRun": { response: zTranslationTextRunResponse, body: zTranslationTextRunBody },
};
