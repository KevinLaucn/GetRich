import { useState } from 'react';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  SelectGroup,
} from '@/components/ui/select';

export type CrmBulkFieldId = 'owner' | 'sourceId' | 'levelId';

export interface CrmBulkFieldOption {
  value: string;
  label: string;
}

export interface CrmBulkField {
  id: CrmBulkFieldId;
  label: string;
  options: CrmBulkFieldOption[];
}

export interface CrmBulkActionsProps {
  selectedCount: number;
  fields: CrmBulkField[];
  onApply: (field: CrmBulkFieldId, value: string | null) => void;
  onClear: () => void;
}

export function CrmBulkActions({
  selectedCount,
  fields,
  onApply,
  onClear,
}: CrmBulkActionsProps) {
  const [fieldId, setFieldId] = useState<CrmBulkFieldId>(fields[0].id);
  const [value, setValue] = useState('');
  const field = fields.find((item) => item.id === fieldId) ?? fields[0];
  return (
    <div className="bg-muted/30 flex flex-col gap-3 border-y px-(--frame-panel-header-px) py-(--frame-panel-header-py) lg:flex-row lg:items-center lg:justify-between">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="primary-light">批量操作</Badge>
        <Badge variant="outline">已选 {selectedCount} 条</Badge>
      </div>
      <div className="flex flex-wrap items-center gap-2 lg:justify-end">
        <Select
          value={fieldId}
          onValueChange={(next: string) => {
            setFieldId(next as CrmBulkFieldId);
            setValue('');
          }}
        >
          <SelectTrigger aria-label="批量修改字段">
            <SelectValue>{field.label}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {fields.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <Select value={value || null} onValueChange={(next: string | null) => setValue(next ?? '')}>
          <SelectTrigger aria-label={`批量设置${field.label}`}>
            <SelectValue>
              {field.options.find((item) => item.value === value)?.label ?? '请选择…'}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {field.options.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <Button type="button" variant="outline" onClick={onClear}>
          取消选择
        </Button>
        <Button
          type="button"
          disabled={!value}
          onClick={() => onApply(fieldId, value === 'none' ? null : value)}
        >
          应用修改
        </Button>
      </div>
    </div>
  );
}
