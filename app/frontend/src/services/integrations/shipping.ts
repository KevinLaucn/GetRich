import {
  requestAccountOperation,
  type FedExTestRequestWritable,
  type FedExUpdateRequestWritable,
  type ShippingRateQuoteRequest,
  type UpsTestRequestWritable,
  type UpsUpdateRequestWritable,
  type YunTuTestRequest,
  type YunTuUpdateRequest,
} from '../http-client.ts';

export const shippingIntegrationsApi = {
  getFedEx: (signal?: AbortSignal) => requestAccountOperation('fedexConfigGet', { signal }),
  saveFedEx: (body: FedExUpdateRequestWritable) =>
    requestAccountOperation('fedexConfigUpdate', { body }),
  testFedEx: (body: FedExTestRequestWritable) => requestAccountOperation('fedexConfigTest', { body }),

  getUps: (signal?: AbortSignal) => requestAccountOperation('upsConfigGet', { signal }),
  saveUps: (body: UpsUpdateRequestWritable) => requestAccountOperation('upsConfigUpdate', { body }),
  testUps: (body: UpsTestRequestWritable) => requestAccountOperation('upsConfigTest', { body }),

  getYunTu: (signal?: AbortSignal) => requestAccountOperation('yuntuConfigGet', { signal }),
  saveYunTu: (body: YunTuUpdateRequest) =>
    requestAccountOperation('yuntuConfigUpdate', { body }),
  testYunTu: (body: YunTuTestRequest) => requestAccountOperation('yuntuConfigTest', { body }),

  quoteRates: (body: ShippingRateQuoteRequest, signal?: AbortSignal) =>
    requestAccountOperation('shippingQuoteRates', { body, signal }),
};
