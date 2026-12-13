import { secretField as secret } from '../field.js';

export default {
  id: 'fedex',
  category: 'shipping',
  name: 'FedEx',
  purpose: '查看运单和运输进度。',
  homepage: 'https://www.fedex.com/',
  setup: {
    method: 'key',
    guidance: '使用 FedEx Developer Portal 的项目凭据。',
    fields: [secret('clientId', 'API Key'), secret('clientSecret', 'Secret Key')],
    check: '验证 FedEx 项目凭据',
  },
};
