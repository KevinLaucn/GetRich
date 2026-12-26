import { CountryCombobox } from '@/components/common/CountryCombobox';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { emptyCustomsDeclaration, type CustomsDeclarationFields } from './shipping-customs-model';

export function ShippingCustomsFields({
  idPrefix,
  otherCarriersAvailable = true,
  fedexRequired = true,
  upsDateOptional = false,
  value,
  onChange,
}: {
  idPrefix: string;
  otherCarriersAvailable?: boolean;
  fedexRequired?: boolean;
  upsDateOptional?: boolean;
  value: CustomsDeclarationFields;
  onChange: (next: CustomsDeclarationFields) => void;
}) {
  const update = (key: keyof CustomsDeclarationFields, text: string) =>
    onChange({ ...value, [key]: text });
  return (
    <fieldset className="grid min-w-0 gap-3 border-t border-border pt-3">
      <legend className="text-sm font-medium">跨境货品申报（仅询价）</legend>
      <p className="text-xs text-muted-foreground">
        {fedexRequired ? 'FedEx 跨境货品报价需要准确的单项商品申报信息。' : ''}
        {upsDateOptional
          ? 'UPS 普通运价无需申报；填写完整真实申报资料可以查询指定发货日期的预计时效。'
          : ''}
        {fedexRequired && otherCarriersAvailable ? '留空时仍可查询其他已连接运输商。' : ''}
        请输入真实信息，此操作不会创建货件。
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-2 sm:col-span-2">
          <Label htmlFor={`${idPrefix}-description`}>商品描述</Label>
          <Input
            id={`${idPrefix}-description`}
            value={value.description}
            maxLength={450}
            onChange={(event) => update('description', event.target.value)}
            placeholder="填写商品实际品名"
          />
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <Label htmlFor={`${idPrefix}-manufacture`}>制造国家/地区</Label>
          <CountryCombobox
            id={`${idPrefix}-manufacture`}
            value={value.countryOfManufacture}
            onValueChange={(code) => update('countryOfManufacture', code)}
          />
        </div>
        {(
          [
            ['quantity', '商品数量', 'number', '1'],
            ['netWeightKg', '商品总净重（kg）', 'number', 'any'],
            ['declaredValue', '总申报价值', 'number', 'any'],
            ['declaredCurrency', '申报币种（ISO 三位代码）', 'text', undefined],
          ] as const
        ).map(([key, label, type, step]) => (
          <div className="flex min-w-0 flex-col gap-2" key={key}>
            <Label htmlFor={`${idPrefix}-${key}`}>{label}</Label>
            <Input
              id={`${idPrefix}-${key}`}
              type={type}
              step={step}
              min={key === 'quantity' ? 1 : type === 'number' ? 0 : undefined}
              maxLength={key === 'declaredCurrency' ? 3 : undefined}
              value={value[key]}
              onChange={(event) => update(key, event.target.value)}
              placeholder={key === 'declaredCurrency' ? '例如 USD' : undefined}
            />
          </div>
        ))}
        <div className="flex min-w-0 flex-col gap-2">
          <Label htmlFor={`${idPrefix}-payer`}>税费承担方</Label>
          <Select
            value={value.dutiesPayer || null}
            onValueChange={(payer: string | null) => update('dutiesPayer', payer || '')}
          >
            <SelectTrigger id={`${idPrefix}-payer`} className="w-full">
              <SelectValue placeholder="选择承担方">
                {value.dutiesPayer === 'sender'
                  ? '发件人'
                  : value.dutiesPayer === 'recipient'
                    ? '收件人'
                    : undefined}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="sender">发件人</SelectItem>
              <SelectItem value="recipient">收件人</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="self-start justify-self-start"
        onClick={() => onChange(emptyCustomsDeclaration())}
      >
        清空货品申报
      </Button>
    </fieldset>
  );
}
