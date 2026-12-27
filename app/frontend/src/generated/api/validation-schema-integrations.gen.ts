// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zAgentModelsResponse, zAgentPreferences, zCodexUsageResponse, zProviderHealthState, zShippingCustomsDeclaration, zShippingDimensionUnit, zShippingEnvironment, zShippingRateQuoteResponse, zShippingWeightUnit } from './validation-schema-common.gen.ts';

export const zAmazonAdsOAuthStartResponse = z.object({
    authorizationUrl: z.string(),
    callbackUrl: z.string(),
    expiresInSeconds: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zAmazonAdsProfileInfo = z.object({
    accountName: z.string(),
    accountType: z.string().nullish(),
    countryCode: z.string(),
    currencyCode: z.string().nullish(),
    marketplaceStringId: z.string().nullish(),
    profileId: z.string()
});

export const zAmazonAdsVerifyResponse = z.object({
    message: z.string().nullish(),
    profiles: z.array(zAmazonAdsProfileInfo),
    state: z.string()
});

export const zAmazonMarketplaceInfo = z.object({
    countryCode: z.string(),
    defaultCurrencyCode: z.string().nullish(),
    isParticipating: z.boolean(),
    marketplaceId: z.string(),
    name: z.string()
});

export const zAmazonSpApiTestResponse = z.object({
    marketplaces: z.array(zAmazonMarketplaceInfo),
    message: z.string().nullish(),
    state: z.string()
});

export const zCodexAccountSummary = z.object({
    authMode: z.string(),
    email: z.string().nullish(),
    planType: z.string().nullish()
});

export const zCodexLoginCancelRequest = z.object({
    loginId: z.string().nullish()
});

export const zCodexLoginMode = z.enum(['chatgpt', 'chatgpt_device_code']);

export const zCodexLoginStartRequest = z.object({
    mode: zCodexLoginMode.nullish()
});

export const zCodexLoginStartResponse = z.object({
    authUrl: z.string().nullish(),
    loginId: z.string(),
    mode: zCodexLoginMode,
    userCode: z.string().nullish(),
    verificationUrl: z.string().nullish()
});

export const zCommerceAmazonRegion = z.enum([
    'na',
    'eu',
    'fe'
]);

export const zAmazonAdsConfigurationResponse = z.object({
    authorized: z.boolean(),
    callbackUrl: z.string(),
    clientId: z.string().nullish(),
    configured: z.boolean(),
    enabled: z.boolean(),
    hasClientSecret: z.boolean(),
    health: z.string(),
    lastCheckedAt: z.string().nullish(),
    lastError: z.string().nullish(),
    profiles: z.array(zAmazonAdsProfileInfo),
    region: zCommerceAmazonRegion,
    revision: z.string().nullish(),
    selectedProfileId: z.string().nullish()
});

export const zAmazonSpApiConfigurationResponse = z.object({
    clientId: z.string().nullish(),
    configured: z.boolean(),
    enabled: z.boolean(),
    hasClientSecret: z.boolean(),
    hasRefreshToken: z.boolean(),
    health: z.string(),
    lastCheckedAt: z.string().nullish(),
    lastError: z.string().nullish(),
    marketplaces: z.array(zAmazonMarketplaceInfo),
    region: zCommerceAmazonRegion,
    revision: z.string().nullish(),
    selectedMarketplaceId: z.string().nullish()
});

export const zEtsyOAuthStartResponse = z.object({
    authorizationUrl: z.string(),
    callbackUrl: z.string(),
    expiresInSeconds: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    scopes: z.array(z.string())
});

export const zEtsyShopInfo = z.object({
    currencyCode: z.string().nullish(),
    shopId: z.string(),
    shopName: z.string(),
    url: z.string().nullish()
});

export const zEtsyConfigurationResponse = z.object({
    authorized: z.boolean(),
    callbackUrl: z.string(),
    configured: z.boolean(),
    enabled: z.boolean(),
    hasSharedSecret: z.boolean(),
    health: z.string(),
    keystring: z.string().nullish(),
    lastCheckedAt: z.string().nullish(),
    lastError: z.string().nullish(),
    revision: z.string().nullish(),
    scopes: z.array(z.string()),
    selectedShopId: z.string().nullish(),
    shops: z.array(zEtsyShopInfo),
    tokenExpiresAt: z.string().nullish()
});

export const zEtsyUpdateRequest = z.object({
    keystring: z.string(),
    revision: z.string().nullish(),
    scopes: z.array(z.string()).nullish(),
    selectedShopId: z.string().nullish(),
    sharedSecret: z.string().nullish()
});

export const zEtsyVerifyResponse = z.object({
    message: z.string().nullish(),
    refreshed: z.boolean(),
    shops: z.array(zEtsyShopInfo),
    state: z.string()
});

export const zFrankfurterLastStatus = z.enum([
    'healthy',
    'error',
    'unverified'
]);

export const zFrankfurterSampleRate = z.object({
    quote: z.string(),
    rate: z.number()
});

export const zFrankfurterSyncFrequency = z.enum([
    '15m',
    'hourly',
    '6h',
    'daily'
]);

export const zFrankfurterSettings = z.object({
    apiUrl: z.string(),
    baseCurrency: z.string(),
    enabled: z.boolean(),
    enabledAssets: z.array(z.string()),
    lastCheckedAt: z.string().nullish(),
    lastStatus: zFrankfurterLastStatus,
    syncFrequency: zFrankfurterSyncFrequency
});

export const zFrankfurterTestRequest = z.object({
    apiUrl: z.string().nullish(),
    baseCurrency: z.string().nullish(),
    enabledAssets: z.array(z.string()).nullish()
});

export const zFrankfurterTestState = z.enum(['healthy', 'error']);

export const zFrankfurterTestResponse = z.object({
    checkedAt: z.string(),
    message: z.string(),
    sampleDate: z.string(),
    sampleRates: z.array(zFrankfurterSampleRate),
    state: zFrankfurterTestState
});

export const zFrankfurterUpdateRequest = z.object({
    apiUrl: z.string().nullish(),
    baseCurrency: z.string().nullish(),
    enabled: z.boolean().nullish(),
    enabledAssets: z.array(z.string()).nullish(),
    syncFrequency: zFrankfurterSyncFrequency.nullish()
});

export const zGmailAuthorizeRequest = z.object({
    reauthorizeEmail: z.string().nullish(),
    returnTo: z.string().nullish()
});

export const zGmailAuthorizeResponse = z.object({
    url: z.string()
});

export const zGmailIntegrationConfigurationResponse = z.object({
    callbackUrl: z.string(),
    clientId: z.string().nullish(),
    configured: z.boolean(),
    enabled: z.boolean(),
    hasClientSecret: z.boolean(),
    pubsubAudience: z.string().nullish(),
    pubsubEnabled: z.boolean(),
    pubsubProjectId: z.string().nullish(),
    pubsubServiceAccountEmail: z.string().nullish(),
    pubsubSubscription: z.string().nullish(),
    pubsubTopic: z.string().nullish(),
    pubsubWebhookUrl: z.string(),
    requiredScopes: z.array(z.string()),
    revision: z.string().nullish(),
    syncEnabled: z.boolean(),
    trackingAvailable: z.boolean(),
    trackingEnabled: z.boolean()
});

export const zGoogleTranslateConfigurationResponse = z.object({
    apiKeyMasked: z.string().nullish(),
    configured: z.boolean(),
    defaultTargetLanguage: z.string(),
    enabled: z.boolean(),
    health: z.string(),
    lastCheckedAt: z.string().nullish(),
    lastError: z.string().nullish(),
    revision: z.string().nullish()
});

export const zGoogleTranslateTestResponse = z.object({
    detectedSourceLanguage: z.string().nullish(),
    message: z.string().nullish(),
    state: z.string(),
    translatedText: z.string().nullish()
});

export const zGoogleTranslateTextItem = z.object({
    detectedSourceLanguage: z.string().nullish(),
    translatedText: z.string()
});

export const zGoogleTranslateTextRequest = z.object({
    source: z.string().nullish(),
    target: z.string().nullish(),
    texts: z.array(z.string())
});

export const zGoogleTranslateTextResponse = z.object({
    targetLanguage: z.string(),
    translations: z.array(zGoogleTranslateTextItem)
});

export const zIntegrationCapabilities = z.object({
    canAuthorize: z.boolean(),
    canConfigure: z.boolean(),
    canHealthCheck: z.boolean(),
    canSync: z.boolean(),
    canToggle: z.boolean(),
    canWebhook: z.boolean()
});

export const zIntegrationCredential = z.enum([
    'gmail_client_secret',
    'zernio_api_key',
    'zernio_webhook_secret',
    'google_translate_api_key',
    'amazon_sp_client_secret',
    'amazon_sp_refresh_token',
    'amazon_ads_client_secret',
    'amazon_ads_refresh_token',
    'etsy_shared_secret',
    'medusa_secret_api_key',
    'fedex_api_key',
    'fedex_secret_key',
    'ups_client_secret',
    'yuntu_app_secret'
]);

export const zIntegrationCredentialRevealResponse = z.object({
    value: z.string()
});

export const zIntegrationDisconnectResponse = z.object({
    disconnected: z.boolean(),
    message: z.string()
});

export const zIntegrationGmailTestState = z.enum([
    'verified',
    'invalid_client_id',
    'missing_secret',
    'invalid_pubsub_config',
    'unavailable'
]);

export const zGmailIntegrationTestResponse = z.object({
    callbackUrl: z.string(),
    message: z.string().nullish(),
    pubsubWebhookUrl: z.string(),
    state: zIntegrationGmailTestState
});

export const zIntegrationLifecycleSummary = z.object({
    capabilities: zIntegrationCapabilities,
    configured: z.boolean(),
    connectedAccounts: z.coerce.bigint().min(BigInt('-9223372036854775808'), { error: 'Invalid value: Expected int64 to be >= -9223372036854775808' }).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    enabled: z.boolean(),
    health: z.string(),
    lastCheckedAt: z.string().nullish(),
    providerId: z.string(),
    revision: z.string().nullish(),
    runtimeState: z.string(),
    updatedAt: z.string().nullish()
});

export const zIntegrationLifecycleListResponse = z.object({
    integrations: z.array(zIntegrationLifecycleSummary)
});

export const zIntegrationToggleRequest = z.object({
    enabled: z.boolean(),
    revision: z.string().nullish()
});

export const zIntegrationToggleResponse = z.object({
    integration: zIntegrationLifecycleSummary
});

export const zIntegrationZernioDraft = z.object({
    apiKey: z.string().nullish()
});

export const zMedusaStoreInfo = z.object({
    defaultCurrencyCode: z.string().nullish(),
    id: z.string(),
    name: z.string()
});

export const zMedusaConfigurationResponse = z.object({
    baseUrl: z.string().nullish(),
    configured: z.boolean(),
    enabled: z.boolean(),
    hasSecretApiKey: z.boolean(),
    health: z.string(),
    lastCheckedAt: z.string().nullish(),
    lastError: z.string().nullish(),
    revision: z.string().nullish(),
    secretKeyMasked: z.string().nullish(),
    selectedStoreId: z.string().nullish(),
    stores: z.array(zMedusaStoreInfo)
});

export const zMedusaTestRequest = z.object({
    baseUrl: z.string(),
    secretApiKey: z.string().nullish()
});

export const zMedusaTestResponse = z.object({
    message: z.string().nullish(),
    normalizedOrigin: z.string().nullish(),
    state: z.string(),
    stores: z.array(zMedusaStoreInfo)
});

export const zMedusaUpdateRequest = z.object({
    baseUrl: z.string(),
    revision: z.string().nullish(),
    secretApiKey: z.string().nullish(),
    selectedStoreId: z.string().nullish()
});

export const zMetaIntegrationConfigurationResponse = z.object({
    appId: z.string().nullish(),
    configured: z.boolean(),
    connectedAccounts: z.int().gte(0),
    enabled: z.boolean(),
    hasAccessToken: z.boolean(),
    hasAppSecret: z.boolean(),
    revision: z.uuid().nullish(),
    webhookUrl: z.string()
});

export const zMetaIntegrationConfigurationUpdate = z.object({
    appId: z.string().nullish(),
    appSecret: z.string().nullish(),
    enabled: z.boolean(),
    expectedRevision: z.uuid().nullish(),
    verifyToken: z.string().nullish()
});

export const zMetaOAuthStartResponse = z.object({
    authorizeUrl: z.string()
});

export const zCodexTestResponse = z.object({
    message: z.string(),
    ok: z.boolean(),
    state: zProviderHealthState,
    version: z.string().nullish()
});

export const zCodexStatusResponse = z.object({
    account: zCodexAccountSummary.nullish(),
    compatible: z.boolean(),
    enabled: z.boolean(),
    installed: z.boolean(),
    message: z.string().nullish(),
    pendingLoginId: z.string().nullish(),
    preferences: zAgentPreferences,
    providerId: z.string(),
    state: zProviderHealthState,
    version: z.string().nullish()
});

export const zFedExConfigurationResponse = z.object({
    accountNumber: z.string().nullish(),
    apiKeyMasked: z.string().nullish(),
    configured: z.boolean(),
    enabled: z.boolean(),
    environment: zShippingEnvironment,
    hasSecretKey: z.boolean(),
    health: z.string(),
    lastCheckedAt: z.string().nullish(),
    lastError: z.string().nullish(),
    revision: z.string().nullish()
});

export const zShippingTestResponse = z.object({
    message: z.string().nullish(),
    state: z.string()
});

export const zShippingRateQuoteRequest = z.object({
    customsDeclaration: zShippingCustomsDeclaration.nullish(),
    destinationCity: z.string().nullish(),
    destinationCountry: z.string(),
    destinationPostalCode: z.string().nullish(),
    destinationStateProvince: z.string().nullish(),
    dimensionUnit: zShippingDimensionUnit.nullish(),
    height: z.number().nullish(),
    length: z.number().nullish(),
    originCity: z.string().nullish(),
    originCountry: z.string().nullish(),
    originPostalCode: z.string().nullish(),
    originStateProvince: z.string().nullish(),
    providers: z.array(z.string()).nullish(),
    shipDate: z.string().nullish(),
    weight: z.number(),
    weightUnit: zShippingWeightUnit.nullish(),
    width: z.number().nullish()
});

export const zUpsConfigurationResponse = z.object({
    accountNumber: z.string().nullish(),
    clientId: z.string().nullish(),
    configured: z.boolean(),
    enabled: z.boolean(),
    environment: zShippingEnvironment,
    hasClientSecret: z.boolean(),
    health: z.string(),
    lastCheckedAt: z.string().nullish(),
    lastError: z.string().nullish(),
    revision: z.string().nullish()
});

export const zVaultwardenConfigurationResponse = z.object({
    enabled: z.boolean(),
    hasPassword: z.boolean().optional(),
    hasPin: z.boolean().optional(),
    origin: z.string().nullish(),
    revision: z.string().nullish(),
    vaultEmail: z.string().nullish(),
    verifiedVersion: z.string().nullish()
});

export const zVaultwardenTestRequest = z.object({
    origin: z.string()
});

export const zVaultwardenTestResponse = z.object({
    origin: z.string(),
    version: z.string()
});

export const zVaultwardenUnlockResponse = z.object({
    challenge: z.string().nullish(),
    email: z.string().nullish(),
    masterPassword: z.string().nullish()
});

export const zYunTuConfigurationResponse = z.object({
    appId: z.string().nullish(),
    configured: z.boolean(),
    enabled: z.boolean(),
    environment: zShippingEnvironment,
    hasAppSecret: z.boolean(),
    health: z.string(),
    lastCheckedAt: z.string().nullish(),
    lastError: z.string().nullish(),
    originCode: z.string().nullish(),
    revision: z.string().nullish(),
    sourceKey: z.string().nullish()
});

export const zYunTuTestRequest = z.object({
    appId: z.string().nullish(),
    appSecret: z.string().nullish(),
    environment: zShippingEnvironment,
    sourceKey: z.string().nullish()
});

export const zYunTuUpdateRequest = z.object({
    appId: z.string(),
    appSecret: z.string().nullish(),
    environment: zShippingEnvironment,
    originCode: z.string().nullish(),
    revision: z.string().nullish(),
    sourceKey: z.string().nullish()
});

export const zZernioAuthorizedAccount = z.object({
    label: z.string(),
    platform: z.string()
});

export const zZernioChannelAuthorization = z.object({
    connectedCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    parkedCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    reconnectCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zZernioIntegrationConfigurationResponse = z.object({
    configured: z.boolean(),
    enabled: z.boolean(),
    hasApiKey: z.boolean(),
    hasWebhookSecret: z.boolean(),
    revision: z.string().nullish(),
    webhookUrl: z.string()
});

export const zZernioStatusResponse = z.union([
    z.object({
        accountCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
        authorizedAccounts: z.array(zZernioAuthorizedAccount),
        channels: z.record(z.string(), zZernioChannelAuthorization),
        connectedCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
        parkedCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
        reconnectCount: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
        state: z.enum(['verified'])
    }),
    z.object({
        state: z.enum(['not_configured'])
    }),
    z.object({
        state: z.enum(['disabled'])
    }),
    z.object({
        state: z.enum(['unavailable'])
    }),
    z.object({
        state: z.enum(['invalid_key'])
    }),
    z.object({
        state: z.enum(['insufficient_access'])
    }),
    z.object({
        state: z.enum(['billing_required'])
    }),
    z.object({
        state: z.enum(['rate_limited'])
    })
]);

export const zAmazonAdsUpdateRequestWritable = z.object({
    clientId: z.string(),
    clientSecret: z.string().nullish(),
    refreshToken: z.string().nullish(),
    region: zCommerceAmazonRegion,
    revision: z.string().nullish(),
    selectedProfileId: z.string().nullish()
});

export const zAmazonSpApiTestRequestWritable = z.object({
    clientId: z.string().nullish(),
    clientSecret: z.string().nullish(),
    refreshToken: z.string().nullish(),
    region: zCommerceAmazonRegion
});

export const zAmazonSpApiUpdateRequestWritable = z.object({
    clientId: z.string(),
    clientSecret: z.string().nullish(),
    refreshToken: z.string().nullish(),
    region: zCommerceAmazonRegion,
    revision: z.string().nullish(),
    selectedMarketplaceId: z.string().nullish()
});

export const zFedExTestRequestWritable = z.object({
    accountNumber: z.string().nullish(),
    apiKey: z.string().nullish(),
    environment: zShippingEnvironment,
    secretKey: z.string().nullish()
});

export const zFedExUpdateRequestWritable = z.object({
    accountNumber: z.string(),
    apiKey: z.string().nullish(),
    environment: zShippingEnvironment,
    revision: z.string().nullish(),
    secretKey: z.string().nullish()
});

export const zGoogleTranslateTestRequestWritable = z.object({
    apiKey: z.string().nullish(),
    targetLanguage: z.string().nullish()
});

export const zGoogleTranslateUpdateRequestWritable = z.object({
    apiKey: z.string().nullish(),
    defaultTargetLanguage: z.string().nullish(),
    revision: z.string().nullish()
});

export const zIntegrationCredentialRevealRequestWritable = z.object({
    account_password: z.string().nullish(),
    credential: zIntegrationCredential,
    revision: z.string()
});

export const zIntegrationGmailTestRequestWritable = z.object({
    clientId: z.string(),
    clientSecret: z.string().nullish(),
    pubsubAudience: z.string().nullish(),
    pubsubEnabled: z.boolean().nullish(),
    pubsubProjectId: z.string().nullish(),
    pubsubServiceAccountEmail: z.string().nullish(),
    pubsubSubscription: z.string().nullish(),
    pubsubTopic: z.string().nullish(),
    revision: z.string().nullish()
});

export const zIntegrationGmailUpdateRequestWritable = z.object({
    clientId: z.string(),
    clientSecret: z.string().nullish(),
    pubsubAudience: z.string().nullish(),
    pubsubEnabled: z.boolean().nullish(),
    pubsubProjectId: z.string().nullish(),
    pubsubServiceAccountEmail: z.string().nullish(),
    pubsubSubscription: z.string().nullish(),
    pubsubTopic: z.string().nullish(),
    revision: z.string().nullable(),
    syncEnabled: z.boolean().nullish(),
    trackingEnabled: z.boolean().nullish()
});

export const zIntegrationZernioUpdateRequestWritable = z.object({
    apiKey: z.string().nullish(),
    revision: z.string().nullable(),
    webhookSecret: z.string().nullish()
});

export const zUpsTestRequestWritable = z.object({
    accountNumber: z.string().nullish(),
    clientId: z.string().nullish(),
    clientSecret: z.string().nullish(),
    environment: zShippingEnvironment
});

export const zUpsUpdateRequestWritable = z.object({
    accountNumber: z.string(),
    clientId: z.string(),
    clientSecret: z.string().nullish(),
    environment: zShippingEnvironment,
    revision: z.string().nullish()
});

export const zVaultwardenPinRequestWritable = z.object({
    challenge: z.string(),
    masterPassword: z.string(),
    origin: z.string(),
    pin: z.string(),
    revision: z.string(),
    vaultEmail: z.string()
});

export const zVaultwardenUnlockRequestWritable = z.object({
    accountPassword: z.string().nullish(),
    challenge: z.string().nullish(),
    origin: z.string(),
    pin: z.string().nullish()
});

export const zVaultwardenUpdateRequestWritable = z.object({
    enabled: z.boolean(),
    masterPassword: z.string().nullish(),
    origin: z.string(),
    pin: z.string().nullish(),
    revision: z.string().nullish(),
    vaultEmail: z.string().nullish()
});

export const zAmazonAdsConfigGetResponse = zAmazonAdsConfigurationResponse;

export const zAmazonAdsConfigUpdateBody = zAmazonAdsUpdateRequestWritable;

export const zAmazonAdsConfigUpdateResponse = zAmazonAdsConfigurationResponse;

export const zAmazonAdsDisconnectResponse = zIntegrationDisconnectResponse;

export const zAmazonAdsOAuthStartResponse2 = zAmazonAdsOAuthStartResponse;

export const zAmazonAdsVerifyProfilesResponse = zAmazonAdsVerifyResponse;

export const zAmazonSpApiConfigGetResponse = zAmazonSpApiConfigurationResponse;

export const zAmazonSpApiConfigUpdateBody = zAmazonSpApiUpdateRequestWritable;

export const zAmazonSpApiConfigUpdateResponse = zAmazonSpApiConfigurationResponse;

export const zAmazonSpApiConfigTestBody = zAmazonSpApiTestRequestWritable;

export const zAmazonSpApiConfigTestResponse = zAmazonSpApiTestResponse;

export const zCodexLoginStartBody = zCodexLoginStartRequest;

export const zCodexLoginStartResponse2 = zCodexLoginStartResponse;

export const zCodexLoginCancelBody = zCodexLoginCancelRequest;

export const zCodexLoginCancelResponse = zCodexTestResponse;

export const zCodexLogoutResponse = zCodexTestResponse;

export const zCodexModelsResponse = zAgentModelsResponse;

export const zCodexStatusResponse2 = zCodexStatusResponse;

export const zCodexTestResponse2 = zCodexTestResponse;

export const zCodexUsageResponse2 = zCodexUsageResponse;

export const zIntegrationCredentialRevealBody = zIntegrationCredentialRevealRequestWritable;

export const zIntegrationCredentialRevealResponse2 = zIntegrationCredentialRevealResponse;

export const zEtsyConfigGetResponse = zEtsyConfigurationResponse;

export const zEtsyConfigUpdateBody = zEtsyUpdateRequest;

export const zEtsyConfigUpdateResponse = zEtsyConfigurationResponse;

export const zEtsyDisconnectResponse = zIntegrationDisconnectResponse;

export const zEtsyOAuthStartResponse2 = zEtsyOAuthStartResponse;

export const zEtsyVerifyShopsResponse = zEtsyVerifyResponse;

export const zFedexConfigGetResponse = zFedExConfigurationResponse;

export const zFedexConfigUpdateBody = zFedExUpdateRequestWritable;

export const zFedexConfigUpdateResponse = zFedExConfigurationResponse;

export const zFedexConfigTestBody = zFedExTestRequestWritable;

export const zFedexConfigTestResponse = zShippingTestResponse;

export const zFrankfurterReadResponse = zFrankfurterSettings;

export const zFrankfurterUpdateBody = zFrankfurterUpdateRequest;

export const zFrankfurterUpdateResponse = zFrankfurterSettings;

export const zFrankfurterTestBody = zFrankfurterTestRequest;

export const zFrankfurterTestResponse2 = zFrankfurterTestResponse;

export const zGoogleTranslateConfigGetResponse = zGoogleTranslateConfigurationResponse;

export const zGoogleTranslateConfigUpdateBody = zGoogleTranslateUpdateRequestWritable;

export const zGoogleTranslateConfigUpdateResponse = zGoogleTranslateConfigurationResponse;

export const zGoogleTranslateConfigTestBody = zGoogleTranslateTestRequestWritable;

export const zGoogleTranslateConfigTestResponse = zGoogleTranslateTestResponse;

export const zGoogleTranslateTextsBody = zGoogleTranslateTextRequest;

export const zGoogleTranslateTextsResponse = zGoogleTranslateTextResponse;

export const zIntegrationLifecycleListResponse2 = zIntegrationLifecycleListResponse;

export const zMedusaConfigGetResponse = zMedusaConfigurationResponse;

export const zMedusaConfigUpdateBody = zMedusaUpdateRequest;

export const zMedusaConfigUpdateResponse = zMedusaConfigurationResponse;

export const zMedusaConfigTestBody = zMedusaTestRequest;

export const zMedusaConfigTestResponse = zMedusaTestResponse;

export const zGetMetaFacebookConfigResponse = zMetaIntegrationConfigurationResponse;

export const zPutMetaFacebookConfigBody = zMetaIntegrationConfigurationUpdate;

export const zPutMetaFacebookConfigResponse = zMetaIntegrationConfigurationResponse;

export const zStartMetaFacebookOauthResponse = zMetaOAuthStartResponse;

export const zGetMetaInstagramConfigResponse = zMetaIntegrationConfigurationResponse;

export const zPutMetaInstagramConfigBody = zMetaIntegrationConfigurationUpdate;

export const zPutMetaInstagramConfigResponse = zMetaIntegrationConfigurationResponse;

export const zStartMetaInstagramOauthResponse = zMetaOAuthStartResponse;

export const zShippingQuoteRatesBody = zShippingRateQuoteRequest;

export const zShippingQuoteRatesResponse = zShippingRateQuoteResponse;

export const zUpsConfigGetResponse = zUpsConfigurationResponse;

export const zUpsConfigUpdateBody = zUpsUpdateRequestWritable;

export const zUpsConfigUpdateResponse = zUpsConfigurationResponse;

export const zUpsConfigTestBody = zUpsTestRequestWritable;

export const zUpsConfigTestResponse = zShippingTestResponse;

export const zVaultwardenConfigGetResponse = zVaultwardenConfigurationResponse;

export const zVaultwardenConfigUpdateBody = zVaultwardenUpdateRequestWritable;

export const zVaultwardenConfigUpdateResponse = zVaultwardenConfigurationResponse;

export const zVaultwardenPinUpdateBody = zVaultwardenPinRequestWritable;

export const zVaultwardenPinUpdateResponse = zVaultwardenConfigurationResponse;

export const zVaultwardenConfigTestBody = zVaultwardenTestRequest;

export const zVaultwardenConfigTestResponse = zVaultwardenTestResponse;

export const zVaultwardenUnlockBody = zVaultwardenUnlockRequestWritable;

export const zVaultwardenUnlockResponse2 = zVaultwardenUnlockResponse;

export const zYuntuConfigGetResponse = zYunTuConfigurationResponse;

export const zYuntuConfigUpdateBody = zYunTuUpdateRequest;

export const zYuntuConfigUpdateResponse = zYunTuConfigurationResponse;

export const zYuntuConfigTestBody = zYunTuTestRequest;

export const zYuntuConfigTestResponse = zShippingTestResponse;

export const zZernioConfigurationReadResponse = zZernioIntegrationConfigurationResponse;

export const zZernioConfigurationUpdateBody = zIntegrationZernioUpdateRequestWritable;

export const zZernioConfigurationUpdateResponse = zZernioIntegrationConfigurationResponse;

export const zZernioStatusResponse2 = zZernioStatusResponse;

export const zZernioConfigurationTestBody = zIntegrationZernioDraft;

export const zZernioConfigurationTestResponse = zZernioStatusResponse;

export const zIntegrationSetEnabledBody = zIntegrationToggleRequest;

export const zIntegrationSetEnabledResponse = zIntegrationToggleResponse;

export const zGetGmailIntegrationResponse = zGmailIntegrationConfigurationResponse;

export const zPutGmailIntegrationBody = zIntegrationGmailUpdateRequestWritable;

export const zPutGmailIntegrationResponse = zGmailIntegrationConfigurationResponse;

export const zAuthorizeGmailBody = zGmailAuthorizeRequest;

export const zAuthorizeGmailResponse = zGmailAuthorizeResponse;

export const zTestGmailIntegrationBody = zIntegrationGmailTestRequestWritable;

export const zTestGmailIntegrationResponse = zGmailIntegrationTestResponse;
