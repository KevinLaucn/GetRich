import {
  Combobox,
  ComboboxInput,
  ComboboxContent,
  ComboboxList,
  ComboboxItem,
  ComboboxEmpty,
} from '@/components/ui/combobox';

// ISO 3166-1 alpha-2, including dependent regions. Do not include reserved or
// unofficial codes; carrier-specific support is decided by the quote API.
const isoCountries =
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(
    ' ',
  );
function displayNames(locale: string): Intl.DisplayNames | undefined {
  try {
    return new Intl.DisplayNames(locale, { type: 'region' });
  } catch {
    return undefined;
  }
}
const chinese = displayNames('zh-CN');
const english = displayNames('en');
const regions = isoCountries
  .map((code) => ({
    code,
    label: chinese?.of(code) || english?.of(code) || code,
    english: english?.of(code) || code,
  }))
  .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
const regionsByCode = new Map(regions.map((item) => [item.code, item]));
const regionCodes = regions.map((item) => item.code);
export const isIsoCountryCode = (code: string) => isoCountries.includes(code);
export const countryDisplayName = (code: string) => regionsByCode.get(code)?.label ?? code;

interface CountryComboboxProps {
  value: string;
  onValueChange: (code: string) => void;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
}

export function CountryCombobox({
  value,
  onValueChange,
  placeholder = '搜索国家或地区',
  disabled = false,
  id,
  'aria-label': ariaLabel,
}: CountryComboboxProps) {
  const selected = regionsByCode.has(value) ? value : null;
  return (
    <Combobox
      items={regionCodes}
      value={selected}
      onValueChange={(item: string | null) => onValueChange(item ?? '')}
      itemToStringLabel={countryDisplayName}
      itemToStringValue={(code: string) => code}
      filter={(code: string, query: string) => {
        const item = regionsByCode.get(code);
        const term = query.normalize('NFKC').toUpperCase().trim();
        if (regionsByCode.has(term)) return code === term;
        return `${item?.label ?? ''} ${item?.english ?? ''} ${code}`
          .normalize('NFKC')
          .toLowerCase()
          .includes(term.toLowerCase());
      }}
      disabled={disabled}
    >
      <ComboboxInput
        id={id}
        aria-label={ariaLabel}
        placeholder={placeholder}
        disabled={disabled}
        className="w-full"
        showClear
      />
      <ComboboxContent>
        <ComboboxEmpty>未找到国家或地区</ComboboxEmpty>
        <ComboboxList>
          {(code: string) => (
            <ComboboxItem key={code} value={code}>
              <span className="min-w-0 flex-1 truncate">{countryDisplayName(code)}</span>
              <small className="shrink-0 text-muted-foreground">{code}</small>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
