import {
  requestAccountOperation,
  type FedExTestRequest,
  type FedExUpdateRequest,
  type ShippingRateQuoteRequest,
  type UpsTestRequest,
  type UpsUpdateRequest,
  type YunTuTestRequest,
  type YunTuUpdateRequest,
} from '../http-client.ts';

export const shippingIntegrationsApi = {
  getFedEx: (signal?: AbortSignal) => requestAccountOperation('fedexConfigGet', { signal }),
  saveFedEx: (body: FedExUpdateRequest) =>
    requestAccountOperation('fedexConfigUpdate', { body }),
  testFedEx: (body: FedExTestRequest) => requestAccountOperation('fedexConfigTest', { body }),

  getUps: (signal?: AbortSignal) => requestAccountOperation('upsConfigGet', { signal }),
  saveUps: (body: UpsUpdateRequest) => requestAccountOperation('upsConfigUpdate', { body }),
  testUps: (body: UpsTestRequest) => requestAccountOperation('upsConfigTest', { body }),

  getYunTu: (signal?: AbortSignal) => requestAccountOperation('yuntuConfigGet', { signal }),
  saveYunTu: (body: YunTuUpdateRequest) =>
    requestAccountOperation('yuntuConfigUpdate', { body }),
  testYunTu: (body: YunTuTestRequest) => requestAccountOperation('yuntuConfigTest', { body }),

  quoteRates: (body: ShippingRateQuoteRequest, signal?: AbortSignal) =>
    requestAccountOperation('shippingQuoteRates', { body, signal }),
};
