import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';

export interface AccountChoiceOption {
  value: string;
  label: string;
}

export interface AccountChoiceProps {
  label: string;
  options: readonly AccountChoiceOption[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

export function AccountChoice({
  label,
  options,
  value,
  onChange,
  disabled = false,
}: AccountChoiceProps) {
  const selected = options.find((option) => option.value === value) ?? options[0];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${label}：${selected.label}`}
        render={<Button type="button" size="sm" variant="outline" disabled={disabled} />}
      >
        {selected.label}
        <ChevronDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <WorkspaceMenuContent align="end" aria-label={label}>
        <DropdownMenuRadioGroup value={selected.value} onValueChange={onChange}>
          {options.map(({ value: id, label: name }) => (
            <WorkspaceMenuItem
              key={id}
              kind="radio"
              closeOnClick
              rowId={id}
              value={id}
              label={name}
            />
          ))}
        </DropdownMenuRadioGroup>
      </WorkspaceMenuContent>
    </DropdownMenu>
  );
}
