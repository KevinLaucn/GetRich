import { Search } from 'lucide-react';
import { Input as InputPrimitive } from '@base-ui/react/input';
import { cn } from '@/lib/utils';

// Robot Fleet's shared field control: 36px pill, a hairline, and keyboard focus.
const CONTROL =
  'w-full min-w-0 border border-(--shell-line) bg-transparent text-(--shell-ink) transition-colors outline-none placeholder:text-(--shell-ink-soft) hover:border-(--shell-field-hover) focus-visible:border-(--shell-field-focus) focus-visible:ring-2 focus-visible:ring-(--shell-field-ring) data-invalid:border-(--shell-field-invalid) aria-invalid:border-(--shell-field-invalid) disabled:opacity-50';

export function WorkspaceInput({
  className,
  leadingIcon: LeadingIcon,
  rootClassName,
  expanded = false,
  appearance,
  ...props
}) {
  const input = (
    <InputPrimitive
      data-slot="workspace-input"
      className={cn(
        CONTROL,
        'h-9 rounded-full px-3.5 text-xs',
        expanded ? 'h-16 pl-14 pr-6 text-lg' : LeadingIcon && 'pl-8',
        appearance === 'surface' &&
          'rounded-(--radius-control) bg-(--color-surface) text-(length:--font-size-ui)',
        className,
      )}
      {...props}
    />
  );

  if (!LeadingIcon) return input;

  return (
    <label className={cn('relative block min-w-0', rootClassName)}>
      <LeadingIcon
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute top-1/2 -translate-y-1/2 text-(--shell-ink-icon)',
          expanded ? 'left-6 size-5' : 'left-3 size-3.5',
        )}
      />
      {input}
    </label>
  );
}

export function WorkspaceSearch({ className, expanded = false, ...props }) {
  return (
    <WorkspaceInput
      leadingIcon={Search}
      rootClassName={className}
      expanded={expanded}
      type="search"
      autoComplete="off"
      {...props}
    />
  );
}

export function WorkspaceTextarea({ className, plain = false, ...props }) {
  return (
    <textarea
      data-slot="workspace-textarea"
      className={cn(
        !plain && CONTROL,
        !plain && 'min-h-9 resize-y rounded-(--radius-row) px-3.5 py-2 text-sm',
        className,
      )}
      {...props}
    />
  );
}

// Keep the genuine browser file picker. Clear it so the same file can be
// picked again, and keep this behavior identical across all composers.
export function WorkspaceFileInput({ onFiles, ...props }) {
  return (
    <input
      type="file"
      hidden
      multiple
      {...props}
      onChange={(event) => {
        onFiles(Array.from(event.target.files ?? []));
        event.target.value = '';
      }}
    />
  );
}
