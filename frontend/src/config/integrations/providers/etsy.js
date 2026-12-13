export default {
  id: 'etsy',
  category: 'commerce',
  name: 'Etsy',
  purpose: '同步店铺订单、商品和经营数据。',
  homepage: 'https://www.etsy.com/',
  setup: {
    method: 'oauth',
    guidance: '使用 Etsy 账号授权店铺，不在这里填写店铺密码。',
    check: '验证店铺授权',
  },
};
