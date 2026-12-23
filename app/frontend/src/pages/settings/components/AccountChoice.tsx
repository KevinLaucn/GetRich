import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { cn } from '@/lib/utils';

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
  placeholder?: string;
  singleLine?: boolean;
  contentClassName?: string;
  itemClassName?: string;
}

export function AccountChoice({
  label,
  options,
  value,
  onChange,
  disabled = false,
  placeholder = '暂无可选项',
  singleLine = false,
  contentClassName,
  itemClassName,
}: AccountChoiceProps) {
  const selected = options.find((option) => option.value === value) ?? options[0];
  const displayLabel = selected?.label ?? placeholder;
  const triggerDisabled = disabled || !selected;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${label}：${displayLabel}`}
        render={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={triggerDisabled}
            className={singleLine ? 'max-w-full min-w-0' : undefined}
          />
        }
      >
        {singleLine ? (
          <span className="min-w-0 truncate" title={displayLabel}>
            {displayLabel}
          </span>
        ) : (
          displayLabel
        )}
        <ChevronDown className="shrink-0" aria-hidden="true" />
      </DropdownMenuTrigger>
      <WorkspaceMenuContent
        align="end"
        aria-label={label}
        className={cn(singleLine && 'w-max max-w-(--available-width)', contentClassName)}
      >
        <DropdownMenuRadioGroup value={selected?.value ?? ''} onValueChange={onChange}>
          {options.map(({ value: id, label: name }) => (
            <WorkspaceMenuItem
              key={id}
              kind="radio"
              closeOnClick
              rowId={id}
              value={id}
              label={name}
              title={singleLine ? name : undefined}
              className={cn(singleLine && 'text-xs whitespace-nowrap', itemClassName)}
            >
              {singleLine ? <span className="min-w-0 truncate">{name}</span> : undefined}
            </WorkspaceMenuItem>
          ))}
        </DropdownMenuRadioGroup>
      </WorkspaceMenuContent>
    </DropdownMenu>
  );
}
