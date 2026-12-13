import { secretField as secret } from '../field.js';

export default {
  id: 'ups',
  category: 'shipping',
  name: 'UPS',
  purpose: '追踪包裹状态和配送进度。',
  homepage: 'https://www.ups.com/',
  setup: {
    method: 'key',
    guidance: '使用 UPS Developer Portal 的应用凭据。',
    fields: [secret('clientId', 'Client ID'), secret('clientSecret', 'Client Secret')],
    check: '验证 UPS 应用凭据',
  },
};
