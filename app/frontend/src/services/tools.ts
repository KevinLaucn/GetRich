import { requestAccountOperation, type ToolsSettingsUpdateRequest, type ShippingToolQuoteRequest } from './http-client.ts';
export { toolsSettingsKey, invalidateToolsSettings } from '../lib/query-client.ts';

export const toolsApi = {
  getSettings: (signal?: AbortSignal) => requestAccountOperation('toolsSettingsGet', { signal }),
  updateSettings: (body: ToolsSettingsUpdateRequest) =>
    requestAccountOperation('toolsSettingsUpdate', { body }),
  quoteRates: (body: ShippingToolQuoteRequest, signal?: AbortSignal) =>
    requestAccountOperation('shippingToolQuoteRates', { body, signal }),
};
