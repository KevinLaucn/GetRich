import { secretField as secret } from '../field.js';

export default {
  id: 'nylas',
  category: 'mail',
  name: 'Nylas',
  purpose: '连接邮箱，同步会话、邮件和附件。',
  homepage: 'https://www.nylas.com/',
  setup: {
    method: 'key',
    guidance: '先配置 Nylas 应用，再单独授权 Gmail、Outlook 或其他邮箱。',
    fields: [
      {
        id: 'region',
        label: 'API 区域',
        kind: 'select',
        options: [
          { value: 'us', label: '美国（US）' },
          { value: 'eu', label: '欧洲（EU）' },
        ],
      },
      secret('apiKey', 'API Key'),
    ],
    check: '验证 Nylas 应用',
  },
};
