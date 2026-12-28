import type {
  ComponentPropsWithRef,
  ComponentType,
  InputHTMLAttributes,
  Ref,
  TextareaHTMLAttributes,
} from 'react';
import { Search } from 'lucide-react';
import { Input as InputPrimitive } from '@base-ui/react/input';
import { cn } from '@/lib/utils';

// Robot Fleet's shared field control: 36px pill, a hairline, and keyboard focus.
const CONTROL =
  'w-full min-w-0 border border-(--shell-line) bg-transparent text-(--shell-ink) transition-colors outline-none placeholder:text-(--shell-ink-soft) hover:border-(--shell-line) focus-visible:border-(--shell-line) focus-visible:ring-1 focus-visible:ring-(--shell-line) data-invalid:border-(--shell-field-invalid) aria-invalid:border-(--shell-field-invalid) disabled:opacity-50';

export const workspaceFieldSurface = 'rounded-(--radius-control) border-(--shell-line) bg-(--color-surface) text-(--shell-ink) text-(length:--font-size-ui) focus-visible:border-(--shell-line) focus-visible:ring-1 focus-visible:ring-(--shell-line) dark:bg-(--color-surface) dark:hover:bg-(--color-surface)';

export interface WorkspaceInputProps
  extends Omit<ComponentPropsWithRef<typeof InputPrimitive>, 'className'> {
  className?: string;
  leadingIcon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
  rootClassName?: string;
  expanded?: boolean;
  appearance?: 'default' | 'surface';
}

export function WorkspaceInput({
  className,
  leadingIcon: LeadingIcon,
  rootClassName,
  expanded = false,
  appearance,
  ...props
}: WorkspaceInputProps) {
  const input = (
    <InputPrimitive
      data-slot="workspace-input"
      className={cn(
        CONTROL,
        'h-9 rounded-full px-3.5 text-xs',
        expanded ? 'h-16 pl-14 pr-6 text-lg' : LeadingIcon && 'pl-8',
        appearance === 'surface' && workspaceFieldSurface,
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

export type WorkspaceSearchProps = Omit<WorkspaceInputProps, 'leadingIcon' | 'type'>;

export function WorkspaceSearch({ className, expanded = false, ...props }: WorkspaceSearchProps) {
  return (
    <form
      role="search"
      autoComplete="off"
      className="contents"
      onSubmit={(event) => event.preventDefault()}
    >
      <WorkspaceInput
        leadingIcon={Search}
        rootClassName={className}
        expanded={expanded}
        type="search"
        name="workspace-search"
        autoComplete="off"
        data-lpignore="true"
        data-1p-ignore="true"
        data-bwignore="true"
        data-form-type="other"
        {...props}
        className="focus-visible:border-(--shell-line) focus-visible:ring-1 focus-visible:ring-(--shell-line)"
      />
    </form>
  );
}

export interface WorkspaceTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  plain?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
}

export function WorkspaceTextarea({
  className,
  plain = false,
  ...props
}: WorkspaceTextareaProps) {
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

export interface WorkspaceFileInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> {
  ref?: Ref<HTMLInputElement>;
  onFiles: (files: File[]) => void;
}

// Keep the genuine browser file picker. Clear it so the same file can be
// picked again, and keep this behavior identical across all composers.
export function WorkspaceFileInput({ onFiles, ...props }: WorkspaceFileInputProps) {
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
