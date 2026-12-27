// Keep these known postal markets aligned with the authoritative backend rules
// (shipping_integrations.rs POSTAL_MARKETS). Unknown markets default to city,
// with the postal field still available under more address fields.
const postalMarkets = new Set('CN US CA PR GB AU DE FR IT ES JP KR NL SG NZ'.split(' '));
const cityMarkets = new Set(['HK', 'AE', 'MO']);

export type ShippingAddressField = 'postal' | 'city' | 'state';

export function shippingAddressFields(
  country: string,
  directUsCity = false,
): {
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

// Compact, separately licensed OPS geography reference data. Load only the
// selected country; these are suggestions, not an authoritative ZIP lookup.
export type ShippingCity = [name: string, native?: string];
export type ShippingRegion = [code: string, name: string, native: string, cities: ShippingCity[]];
const geography = import.meta.glob<ShippingRegion[]>('../../assets/shipping-geography/*.json', {
  import: 'default',
});

export function loadShippingGeography(country: string): Promise<ShippingRegion[]> {
  const load = geography[`../../assets/shipping-geography/${country}.json`];
  return load ? load() : Promise.resolve([]);
}

export function shippingSearchText(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase();
}

export function carrierRegionCode(code: string): string {
  // Both existing carrier contracts accept two-character codes. Longer ISO
  // subdivisions remain useful to filter cities but are not sent to carriers.
  return /^[a-z0-9]{2}$/i.test(code) ? code.toUpperCase() : '';
}

const postalExamples: Record<string, string> = {
  AR: 'C1000',
  AT: '1010',
  AU: '2000',
  BE: '1000',
  BR: '01001-000',
  CA: 'M5V 3A8',
  CH: '8001',
  CL: '8320000',
  CN: '100000',
  CO: '110111',
  DE: '10115',
  DK: '1050',
  ES: '28001',
  FI: '00100',
  FR: '75001',
  GB: 'SW1A 1AA',
  ID: '10110',
  IL: '61000',
  IN: '110001',
  IT: '00118',
  JP: '100-0001',
  KR: '04524',
  MX: '06000',
  MY: '50000',
  NL: '1012 JS',
  NO: '0150',
  PE: '15001',
  PL: '00-001',
  PT: '1000-001',
  SA: '11564',
  SE: '111 20',
  SG: '018956',
  TH: '10100',
  TR: '34000',
  TW: '100',
  US: '90002',
  VN: '100000',
  ZA: '2000',
};

export function shippingPostalPlaceholder(country: string): string {
  return postalExamples[country] ? `例如 ${postalExamples[country]}` : '邮政编码';
}
