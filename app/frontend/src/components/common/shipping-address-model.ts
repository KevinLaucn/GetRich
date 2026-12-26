// Keep these known postal markets aligned with the authoritative backend rules
// (shipping_integrations.rs POSTAL_MARKETS). Unknown markets default to city,
// with the postal field still available under more address fields.
const postalMarkets = new Set('CN US CA PR GB AU DE FR IT ES JP KR NL SG NZ'.split(' '));
const cityMarkets = new Set(['HK', 'AE', 'MO']);

export type ShippingAddressField = 'postal' | 'city' | 'state';

export function shippingAddressFields(country: string, directUsCity = false): {
  primary: ShippingAddressField[];
  additional: ShippingAddressField[];
} {
  if (!country) return { primary: [], additional: [] };
  if (postalMarkets.has(country)) {
    return directUsCity && country === 'US'
      ? { primary: ['postal', 'city'], additional: ['state'] }
      : { primary: ['postal'], additional: ['city', 'state'] };
  }
  if (cityMarkets.has(country)) return { primary: ['city'], additional: ['postal', 'state'] };
  return { primary: ['city'], additional: ['postal', 'state'] };
}

export function isShippingPostalMarket(country: string): boolean {
  return postalMarkets.has(country);
}
