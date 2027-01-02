export type CustomsDeclarationFields = {
  description: string;
  countryOfManufacture: string;
  quantity: string;
  netWeightKg: string;
  declaredValue: string;
  declaredCurrency: string;
  dutiesPayer: '' | 'sender' | 'recipient';
};

export const emptyCustomsDeclaration = (): CustomsDeclarationFields => ({
  description: '',
  countryOfManufacture: '',
  quantity: '',
  netWeightKg: '',
  declaredValue: '',
  declaredCurrency: '',
  dutiesPayer: '',
});

export type CustomsDeclaration = {
  description: string;
  countryOfManufacture: string;
  quantity: number;
  netWeightKg: number;
  declaredValue: number;
  declaredCurrency: string;
  dutiesPayer: 'sender' | 'recipient';
};

export function hasCrossBorderCustoms(
  origin: string | null | undefined,
  destination: string,
  providers: readonly string[],
): boolean {
  return Boolean(
    origin &&
    destination &&
    origin !== destination &&
    providers.some((provider) => provider === 'fedex' || provider === 'ups'),
  );
}

export function parseCustomsDeclaration(
  fields: CustomsDeclarationFields,
  grossWeight: number,
  weightUnit: 'kg' | 'lb' = 'kg',
): { declaration?: CustomsDeclaration; error?: string } {
  if (Object.values(fields).every((value) => !value.trim())) return {};
  if (Object.values(fields).some((value) => !value.trim())) {
    return { error: '请填写完整的跨境货品申报，或全部清空。' };
  }
  const quantity = Number(fields.quantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1_000_000) {
    return { error: '商品数量必须为 1 至 1,000,000 的整数。' };
  }
  const netWeightKg = Number(fields.netWeightKg);
  const declaredValue = Number(fields.declaredValue);
  const grossKg = weightUnit === 'lb' ? grossWeight * 0.45359237 : grossWeight;
  const declaredCurrency = fields.declaredCurrency.trim().toUpperCase();
  if (
    !fields.description.trim() ||
    fields.description.trim().length > 450 ||
    /[\x00-\x1f\x7f]/.test(fields.description.trim()) ||
    !/^[A-Z]{2}$/.test(fields.countryOfManufacture) ||
    !/^[A-Z]{3}$/.test(declaredCurrency) ||
    !Number.isFinite(netWeightKg) ||
    netWeightKg <= 0 ||
    !Number.isFinite(declaredValue) ||
    declaredValue <= 0 ||
    declaredValue > 1e9 ||
    !['sender', 'recipient'].includes(fields.dutiesPayer)
  )
    return { error: '请检查货品描述、制造国家、数量、净重、申报价值、三位币种代码及税费承担方。' };
  if (netWeightKg > grossKg + 1e-9) {
    return { error: '商品总净重不得超过包裹总毛重。' };
  }
  return {
    declaration: {
      description: fields.description.trim(),
      countryOfManufacture: fields.countryOfManufacture,
      quantity,
      netWeightKg,
      declaredValue,
      declaredCurrency,
      dutiesPayer: fields.dutiesPayer as 'sender' | 'recipient',
    },
  };
}
