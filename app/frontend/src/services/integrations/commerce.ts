import {
  requestAccountOperation,
  type AmazonAdsUpdateRequestWritable,
  type AmazonSpApiTestRequestWritable,
  type AmazonSpApiUpdateRequestWritable,
  type EtsyUpdateRequest,
  type MedusaTestRequest,
  type MedusaUpdateRequest,
} from '../http-client.ts';

export const commerceIntegrationsApi = {
  // Amazon SP-API
  getAmazonSpApi: (signal?: AbortSignal) =>
    requestAccountOperation('amazonSpApiConfigGet', { signal }),
  saveAmazonSpApi: (body: AmazonSpApiUpdateRequestWritable) =>
    requestAccountOperation('amazonSpApiConfigUpdate', { body }),
  testAmazonSpApi: (body: AmazonSpApiTestRequestWritable) =>
    requestAccountOperation('amazonSpApiConfigTest', { body }),

  // Amazon Ads
  getAmazonAds: (signal?: AbortSignal) =>
    requestAccountOperation('amazonAdsConfigGet', { signal }),
  saveAmazonAds: (body: AmazonAdsUpdateRequestWritable) =>
    requestAccountOperation('amazonAdsConfigUpdate', { body }),
  startAmazonAdsOAuth: () => requestAccountOperation('amazonAdsOAuthStart', {}),
  verifyAmazonAds: () => requestAccountOperation('amazonAdsVerifyProfiles', {}),
  disconnectAmazonAds: () => requestAccountOperation('amazonAdsDisconnect', {}),

  // Etsy
  getEtsy: (signal?: AbortSignal) => requestAccountOperation('etsyConfigGet', { signal }),
  saveEtsy: (body: EtsyUpdateRequest) => requestAccountOperation('etsyConfigUpdate', { body }),
  startEtsyOAuth: () => requestAccountOperation('etsyOAuthStart', {}),
  verifyEtsy: () => requestAccountOperation('etsyVerifyShops', {}),
  disconnectEtsy: () => requestAccountOperation('etsyDisconnect', {}),

  // Medusa
  getMedusa: (signal?: AbortSignal) => requestAccountOperation('medusaConfigGet', { signal }),
  saveMedusa: (body: MedusaUpdateRequest) => requestAccountOperation('medusaConfigUpdate', { body }),
  testMedusa: (body: MedusaTestRequest) => requestAccountOperation('medusaConfigTest', { body }),
};
