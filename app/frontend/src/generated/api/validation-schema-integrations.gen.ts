// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';
import { zAgentPreferences, zMessageDeliveryStatus, zProviderHealthState, zShippingCustomsDeclaration, zShippingDimensionUnit, zShippingEnvironment, zShippingWeightUnit } from './validation-schema-common.gen.ts';

export const zAmazonAdsOAuthStartResponse = z.object({
    authorizationUrl: z.string(),
    callbackUrl: z.string(),
    expiresInSeconds: z.int()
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

export const zAmazonSpApiPreset = z.enum([
    'na',
    'eu',
    'jp',
    'au'
]);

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

export const zAmazonSpApiAuthorization = z.object({
    hasRefreshToken: z.boolean(),
    health: z.string(),
    id: z.string(),
    lastCheckedAt: z.string().nullish(),
    lastError: z.string().nullish(),
    marketplaces: z.array(zAmazonMarketplaceInfo),
    name: z.string(),
    preset: zAmazonSpApiPreset.nullish(),
    region: zCommerceAmazonRegion,
    selectedMarketplaceId: z.string().nullish(),
    sellerId: z.string().nullish()
});

export const zAmazonSpApiConfigurationResponse = z.object({
    authorizations: z.array(zAmazonSpApiAuthorization),
    clientId: z.string().nullish(),
    configured: z.boolean(),
    defaultAuthorizationId: z.string().nullish(),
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
    expiresInSeconds: z.int(),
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
    grantedScopes: z.array(z.string()).nullish(),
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

export const zEtsyUpdateRequest = z.strictObject({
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

export const zFrankfurterSampleRate = z.strictObject({
    quote: z.string().regex(/^[A-Z0-9]{2,10}$/),
    rate: z.number()
});

export const zFrankfurterSyncFrequency = z.enum([
    '15m',
    'hourly',
    '6h',
    'daily'
]);

export const zFrankfurterSettings = z.strictObject({
    apiUrl: z.string().optional(),
    baseCurrency: z.string().regex(/^[A-Z0-9]{2,10}$/),
    enabled: z.boolean(),
    enabledAssets: z.array(z.string()).max(32),
    lastCheckedAt: z.string().nullable(),
    lastStatus: zFrankfurterLastStatus,
    syncFrequency: zFrankfurterSyncFrequency
});

export const zFrankfurterTestRequest = z.strictObject({
    apiUrl: z.string().nullish(),
    baseCurrency: z.string().regex(/^[A-Z0-9]{2,10}$/).nullish(),
    enabledAssets: z.array(z.string()).max(32).nullish()
});

export const zFrankfurterTestState = z.enum(['healthy', 'error']);

export const zFrankfurterTestResponse = z.strictObject({
    checkedAt: z.string(),
    message: z.string(),
    sampleDate: z.string(),
    sampleRates: z.array(zFrankfurterSampleRate).max(10),
    state: zFrankfurterTestState
});

export const zFrankfurterUpdateRequest = z.strictObject({
    apiUrl: z.string().nullish(),
    baseCurrency: z.string().regex(/^[A-Z0-9]{2,10}$/).nullish(),
    enabled: z.boolean().nullish(),
    enabledAssets: z.array(z.string()).max(32).nullish(),
    syncFrequency: zFrankfurterSyncFrequency.nullish()
});

export const zGmailAuthorizeRequest = z.strictObject({
    reauthorizeEmail: z.string().nullish(),
    returnTo: z.string().nullish()
});

export const zGmailAuthorizeResponse = z.strictObject({
    url: z.string()
});

export const zGmailIntegrationConfigurationResponse = z.object({
    callbackUrl: z.string(),
    clientId: z.string().nullish(),
    configured: z.boolean(),
    enabled: z.boolean(),
    hasClientSecret: z.boolean(),
    optionalScopes: z.array(z.string()).optional(),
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

export const zGoogleTranslateTextRequest = z.strictObject({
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
    connectedAccounts: z.int().nullish(),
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

export const zIntegrationToggleRequest = z.strictObject({
    enabled: z.boolean(),
    revision: z.string().nullish()
});

export const zIntegrationToggleResponse = z.object({
    integration: zIntegrationLifecycleSummary
});

export const zIntegrationZernioDraft = z.strictObject({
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

export const zMedusaTestRequest = z.strictObject({
    baseUrl: z.string(),
    secretApiKey: z.string().nullish()
});

export const zMedusaTestResponse = z.object({
    message: z.string().nullish(),
    normalizedOrigin: z.string().nullish(),
    state: z.string(),
    stores: z.array(zMedusaStoreInfo)
});

export const zMedusaUpdateRequest = z.strictObject({
    baseUrl: z.string(),
    revision: z.string().nullish(),
    secretApiKey: z.string().nullish(),
    selectedStoreId: z.string().nullish()
});

export const zMetaGrantSummary = z.object({
    accounts: z.int().gte(0),
    expiresAtMs: z.int().nullish(),
    grantedScopes: z.array(z.string()),
    nonExpiring: z.boolean()
});

export const zMetaIntegrationConfigurationResponse = z.object({
    appId: z.string().nullish(),
    configId: z.string().nullish(),
    configured: z.boolean(),
    confirmNonExpiring: z.boolean(),
    connectedAccounts: z.int().gte(0),
    enabled: z.boolean(),
    grants: z.array(zMetaGrantSummary),
    hasAccessToken: z.boolean(),
    hasAppSecret: z.boolean(),
    hasVerifyToken: z.boolean(),
    oauthCallbackUrl: z.string(),
    revision: z.uuid().nullish(),
    webhookUrl: z.string()
});

export const zMetaIntegrationConfigurationUpdate = z.object({
    appId: z.string().nullish(),
    appSecret: z.string().nullish(),
    configId: z.string().nullish(),
    confirmNonExpiring: z.boolean().nullish(),
    disconnect: z.boolean().nullish(),
    enabled: z.boolean(),
    expectedRevision: z.uuid().nullish(),
    reuseFacebookSecret: z.boolean().nullish(),
    verifyToken: z.string().nullish()
});

export const zMetaOAuthStartResponse = z.object({
    authorizeUrl: z.string()
});

export const zPageWebhookRequest = z.strictObject({
    expectedRevision: z.uuid()
});

export const zPageWebhookStatus = z.object({
    active: z.boolean()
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

export const zShippingRateQuoteRequest = z.strictObject({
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

export const zThreadsCheck = z.strictObject({
    expectedRevision: z.uuid()
});

export const zThreadsConfiguration = z.object({
    appId: z.string(),
    callbackUrl: z.string(),
    enabled: z.boolean(),
    expiresAtMs: z.int().nullish(),
    hasAppSecret: z.boolean(),
    needsReauthorization: z.boolean(),
    revision: z.uuid().nullish(),
    username: z.string().nullish()
});

export const zThreadsUpdate = z.strictObject({
    appId: z.string(),
    appSecret: z.string().nullish(),
    disconnect: z.boolean().optional(),
    enabled: z.boolean(),
    expectedRevision: z.uuid().nullish()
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

export const zWechatBotAccount = z.object({
    connectionId: z.uuid(),
    displayName: z.string(),
    enabled: z.boolean(),
    ownerHint: z.string(),
    state: z.string()
});

export const zWechatBotAction = z.enum([
    'enable',
    'disable',
    'unbind'
]);

export const zWechatBotAddRequest = z.strictObject({
    displayName: z.string()
});

export const zWechatBotCancelRequest = z.strictObject({
    id: z.uuid()
});

export const zWechatBotCancelled = z.object({
    ok: z.boolean()
});

export const zWechatBotLogin = z.object({
    id: z.uuid(),
    ownerHint: z.string().nullish(),
    qrDataUrl: z.string().nullish(),
    state: z.string()
});

export const zWechatBotManageRequest = z.strictObject({
    action: zWechatBotAction,
    connectionId: z.uuid(),
    revision: z.uuid()
});

export const zWechatBotPollRequest = z.strictObject({
    confirm: z.boolean().optional(),
    id: z.uuid(),
    pin: z.string().nullish()
});

export const zWechatBotReauthorizeRequest = z.strictObject({
    connectionId: z.uuid(),
    revision: z.uuid()
});

export const zWechatBotBindRequest = z.union([
    zWechatBotAddRequest,
    zWechatBotReauthorizeRequest
]);

export const zWechatBotStatus = z.object({
    accounts: z.array(zWechatBotAccount),
    enabled: z.boolean(),
    latestVersion: z.string().nullish(),
    protocolVersion: z.string(),
    revision: z.uuid(),
    updateAvailable: z.boolean()
});

export const zWhatsAppCloudConfiguration = z.object({
    connected: z.boolean(),
    displayNumber: z.string(),
    enabled: z.boolean(),
    hasCredentials: z.boolean(),
    phoneId: z.string(),
    revision: z.uuid().nullish(),
    testRecipient: z.string(),
    verified: z.boolean(),
    wabaId: z.string(),
    webhookUrl: z.string()
});

export const zWhatsAppCloudUpdate = z.strictObject({
    accessToken: z.string().nullish(),
    appSecret: z.string().nullish(),
    disconnect: z.boolean().optional(),
    enabled: z.boolean(),
    expectedRevision: z.uuid().nullish(),
    phoneId: z.string().nullish(),
    testRecipient: z.string().nullish(),
    verifyToken: z.string().nullish(),
    wabaId: z.string().nullish()
});

export const zWhatsAppReconcileResult = z.object({
    requestStatus: z.string().nullish(),
    unresolvedRequestId: z.uuid().nullish()
});

export const zWhatsAppTemplate = z.object({
    body: z.string(),
    category: z.string(),
    id: z.string(),
    language: z.string(),
    name: z.string(),
    parameters: z.int().gte(0).nullish(),
    reason: z.string().nullish(),
    status: z.string()
});

export const zWhatsAppTemplateCreate = z.strictObject({
    body: z.string(),
    category: z.string(),
    examples: z.array(z.string()),
    expectedRevision: z.uuid(),
    language: z.string(),
    name: z.string()
});

export const zWhatsAppTemplateCreated = z.object({
    id: z.string(),
    status: z.string()
});

export const zWhatsAppTemplatePage = z.object({
    after: z.string().nullish(),
    items: z.array(zWhatsAppTemplate)
});

export const zWhatsAppTemplatePageRequest = z.strictObject({
    after: z.string().nullish(),
    expectedRevision: z.uuid()
});

export const zWhatsAppTemplateReceipt = z.object({
    deliveryStatus: zMessageDeliveryStatus
});

export const zWhatsAppTemplateSend = z.strictObject({
    after: z.string().nullish(),
    body: z.string(),
    confirmed: z.boolean(),
    expectedRevision: z.uuid(),
    id: z.string(),
    language: z.string(),
    name: z.string(),
    requestId: z.uuid(),
    values: z.array(z.string())
});

export const zWhatsAppReconcileRequest = z.strictObject({
    message: zWhatsAppTemplateSend,
    resolution: z.string().nullish()
});

export const zWhatsAppVerifyRequest = z.strictObject({
    expectedRevision: z.uuid()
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

export const zYunTuTestRequest = z.strictObject({
    appId: z.string().nullish(),
    appSecret: z.string().nullish(),
    environment: zShippingEnvironment,
    sourceKey: z.string().nullish()
});

export const zYunTuUpdateRequest = z.strictObject({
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
    connectedCount: z.int().gte(0),
    parkedCount: z.int().gte(0),
    reconnectCount: z.int().gte(0)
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
        accountCount: z.int().gte(0),
        authorizedAccounts: z.array(zZernioAuthorizedAccount).optional(),
        channels: z.record(z.string(), zZernioChannelAuthorization).optional(),
        connectedCount: z.int().gte(0),
        parkedCount: z.int().gte(0),
        reconnectCount: z.int().gte(0),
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

export const zAmazonAdsUpdateRequestWritable = z.strictObject({
    clientId: z.string(),
    clientSecret: z.string().nullish(),
    refreshToken: z.string().nullish(),
    region: zCommerceAmazonRegion,
    revision: z.string().nullish(),
    selectedProfileId: z.string().nullish()
});

export const zAmazonSpApiTestRequestWritable = z.strictObject({
    authorizationId: z.string().nullish(),
    clientId: z.string().nullish(),
    clientSecret: z.string().nullish(),
    newAuthorization: z.boolean().optional(),
    refreshToken: z.string().nullish(),
    region: zCommerceAmazonRegion
});

export const zAmazonSpApiUpdateRequestWritable = z.strictObject({
    authorizationId: z.string().nullish(),
    clientId: z.string(),
    clientSecret: z.string().nullish(),
    makeDefault: z.boolean().optional(),
    name: z.string().nullish(),
    newAuthorization: z.boolean().optional(),
    preset: zAmazonSpApiPreset.nullish(),
    refreshToken: z.string().nullish(),
    region: zCommerceAmazonRegion,
    revision: z.string().nullish(),
    selectedMarketplaceId: z.string().nullish(),
    sellerId: z.string().nullish()
});

export const zFedExTestRequestWritable = z.strictObject({
    accountNumber: z.string().nullish(),
    apiKey: z.string().nullish(),
    environment: zShippingEnvironment,
    secretKey: z.string().nullish()
});

export const zFedExUpdateRequestWritable = z.strictObject({
    accountNumber: z.string(),
    apiKey: z.string().nullish(),
    environment: zShippingEnvironment,
    revision: z.string().nullish(),
    secretKey: z.string().nullish()
});

export const zGoogleTranslateTestRequestWritable = z.strictObject({
    apiKey: z.string().nullish(),
    targetLanguage: z.string().nullish()
});

export const zGoogleTranslateUpdateRequestWritable = z.strictObject({
    apiKey: z.string().nullish(),
    defaultTargetLanguage: z.string().nullish(),
    revision: z.string().nullish()
});

export const zIntegrationCredentialRevealRequestWritable = z.strictObject({
    account_password: z.string().nullish(),
    authorization_id: z.string().nullish(),
    credential: zIntegrationCredential,
    revision: z.string()
});

export const zIntegrationGmailTestRequestWritable = z.strictObject({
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

export const zIntegrationGmailUpdateRequestWritable = z.strictObject({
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

export const zIntegrationZernioUpdateRequestWritable = z.strictObject({
    apiKey: z.string().nullish(),
    revision: z.string().nullable(),
    webhookSecret: z.string().nullish()
});

export const zUpsTestRequestWritable = z.strictObject({
    accountNumber: z.string().nullish(),
    clientId: z.string().nullish(),
    clientSecret: z.string().nullish(),
    environment: zShippingEnvironment
});

export const zUpsUpdateRequestWritable = z.strictObject({
    accountNumber: z.string(),
    clientId: z.string(),
    clientSecret: z.string().nullish(),
    environment: zShippingEnvironment,
    revision: z.string().nullish()
});

export const zAmazonAdsConfigUpdateBody = zAmazonAdsUpdateRequestWritable;

export const zAmazonSpApiConfigUpdateBody = zAmazonSpApiUpdateRequestWritable;

export const zAmazonSpApiConfigTestBody = zAmazonSpApiTestRequestWritable;

export const zCodexLoginStartBody = zCodexLoginStartRequest;

export const zCodexLoginCancelBody = zCodexLoginCancelRequest;

export const zIntegrationCredentialRevealBody = zIntegrationCredentialRevealRequestWritable;

export const zEtsyConfigUpdateBody = zEtsyUpdateRequest;

export const zFedexConfigUpdateBody = zFedExUpdateRequestWritable;

export const zFedexConfigTestBody = zFedExTestRequestWritable;

export const zFrankfurterUpdateBody = zFrankfurterUpdateRequest;

export const zFrankfurterTestBody = zFrankfurterTestRequest;

export const zGoogleTranslateConfigUpdateBody = zGoogleTranslateUpdateRequestWritable;

export const zGoogleTranslateConfigTestBody = zGoogleTranslateTestRequestWritable;

export const zGoogleTranslateTextsBody = zGoogleTranslateTextRequest;

export const zMedusaConfigUpdateBody = zMedusaUpdateRequest;

export const zMedusaConfigTestBody = zMedusaTestRequest;

export const zPutMetaFacebookConfigBody = zMetaIntegrationConfigurationUpdate;

export const zConfigureMetaFacebookWebhookBody = zPageWebhookRequest;

export const zPutMetaInstagramConfigBody = zMetaIntegrationConfigurationUpdate;

export const zPutMetaThreadsConfigBody = zThreadsUpdate;

export const zRefreshMetaThreadsBody = zThreadsCheck;

export const zPutMetaWhatsappConfigBody = zWhatsAppCloudUpdate;

export const zCreateWhatsappTemplateBody = zWhatsAppTemplateCreate;

export const zListWhatsappTemplatesBody = zWhatsAppTemplatePageRequest;

export const zReconcileWhatsappTemplateBody = zWhatsAppReconcileRequest;

export const zSendWhatsappTemplateBody = zWhatsAppTemplateSend;

export const zVerifyMetaWhatsappConfigBody = zWhatsAppVerifyRequest;

export const zShippingQuoteRatesBody = zShippingRateQuoteRequest;

export const zUpsConfigUpdateBody = zUpsUpdateRequestWritable;

export const zUpsConfigTestBody = zUpsTestRequestWritable;

export const zWechatBotBindStartBody = zWechatBotBindRequest;

export const zWechatBotBindCancelBody = zWechatBotCancelRequest;

export const zWechatBotBindPollBody = zWechatBotPollRequest;

export const zWechatBotManageBody = zWechatBotManageRequest;

export const zYuntuConfigUpdateBody = zYunTuUpdateRequest;

export const zYuntuConfigTestBody = zYunTuTestRequest;

export const zZernioConfigurationUpdateBody = zIntegrationZernioUpdateRequestWritable;

export const zZernioConfigurationTestBody = zIntegrationZernioDraft;

export const zIntegrationSetEnabledBody = zIntegrationToggleRequest;

export const zIntegrationSetEnabledPath = z.object({
    provider: z.string()
});

export const zPutGmailIntegrationBody = zIntegrationGmailUpdateRequestWritable;

export const zAuthorizeGmailBody = zGmailAuthorizeRequest;

export const zTestGmailIntegrationBody = zIntegrationGmailTestRequestWritable;
