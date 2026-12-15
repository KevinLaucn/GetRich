const dimensions = /^(?:(?:0|\d{1,3}(?:\.\d{1,3})?(?:px|pt|em|rem|%)|auto)\s*){1,4}$/i;
const colors = /^(?:#[a-f\d]{3,8}|[a-z]{3,24}|rgba?\([\d\s,.%]+\))$/i;
const sizeFields = new Set<string>([
  'width', 'max-width', 'height', 'max-height', 'font-size',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border-radius', 'border-width', 'border-spacing',
]);
const simple: Record<string, RegExp> = {
  'text-align': /^(?:left|right|center|start|end|justify)$/i,
  'vertical-align': /^(?:top|middle|bottom|baseline)$/i,
  'border-collapse': /^(?:separate|collapse)$/i,
  'border-style': /^(?:none|solid|dashed|dotted)$/i,
  'text-decoration': /^(?:none|underline|line-through)$/i,
  'font-style': /^(?:normal|italic)$/i,
  'font-weight': /^(?:normal|bold|[1-9]00)$/i,
  'font-family': /^[\w ,"'-]{1,100}$/i,
  'line-height': /^(?:normal|[1-3](?:\.\d{1,3})?|(?:[1-9]\d?|[12]\d\d)(?:px|%))$/i,
  border: /^\d(?:px)?\s+(?:solid|dashed|dotted)\s+(?:#[a-f\d]{3,8}|[a-z]{3,24})$/i,
  display: /^(?:none|block|inline|inline-block|table)$/i,
  'white-space': /^(?:normal|pre-wrap|nowrap)$/i,
};

export interface SafeMailStyleOptions {
  preserveAlignment?: boolean;
}

export function safeMailStyle(
  source: Element,
  target: HTMLElement,
  { preserveAlignment = false }: SafeMailStyleOptions = {},
): void {
  const style = source.getAttribute('style') ?? '';
  if (style.length < 4096) {
    for (const entry of style.split(';')) {
      const colon = entry.indexOf(':');
      if (colon < 0) continue;
      const property = entry.slice(0, colon).trim().toLowerCase();
      const value = entry.slice(colon + 1).trim().replace(/\s*!important$/i, '');
      const rule = sizeFields.has(property)
        ? dimensions
        : ['color', 'background-color', 'border-color', 'background'].includes(property)
          ? colors
          : simple[property];
      if (!(rule instanceof RegExp) || !rule.test(value)) continue;
      if (property === 'font-size' && parseFloat(value) > (value.endsWith('%') ? 240 : 72))
        continue;
      if (sizeFields.has(property) && /\b(?:[3-9]|\d{2,})(?:\.\d+)?(?:em|rem)\b/i.test(value))
        continue;
      target.style.setProperty(property === 'background' ? 'background-color' : property, value);
    }
  }
  const attrPairs: Array<[string, string]> = [
    ['align', 'text-align'],
    ['valign', 'vertical-align'],
    ['bgcolor', 'background-color'],
    ['width', 'width'],
    ['height', 'height'],
  ];
  for (const [field, property] of attrPairs) {
    if (preserveAlignment && field === 'align') continue;
    let value = source.getAttribute(field);
    if (!value || target.style.getPropertyValue(property)) continue;
    if ((field === 'width' || field === 'height') && /^\d{1,3}$/.test(value)) value += 'px';
    const rule = simple[property] ?? (property === 'background-color' ? colors : dimensions);
    if (rule.test(value)) target.style.setProperty(property, value);
  }
  if (
    !preserveAlignment &&
    source.tagName === 'TABLE' &&
    source.getAttribute('align')?.toLowerCase() === 'center'
  ) {
    target.style.marginInline = 'auto';
  }
}
