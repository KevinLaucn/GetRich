export default {
  id: 'amazon',
  category: 'commerce',
  name: 'Amazon',
  purpose: '查看订单、商品和销售数据。',
  homepage: 'https://sell.amazon.com/',
  setup: {
    method: 'oauth',
    guidance: '通过 Amazon Seller Central 授权卖家账号。',
    check: '验证卖家授权',
  },
};
