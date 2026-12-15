import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Paperclip, X } from 'lucide-react';

export interface FileChipProps {
  name: string;
  onRemove?: () => void;
}

export function FileChip({ name, onRemove }: FileChipProps) {
  return (
    <span className="inline-flex h-6 max-w-48 min-w-0 items-center gap-1 rounded-full border border-dashed border-(--shell-line) pl-2 text-xs font-medium text-(--shell-ink)">
      <Paperclip className="size-3 shrink-0 text-(--shell-ink-icon)" aria-hidden="true" />
      <span className="truncate" title={name}>
        {name}
      </span>
      {onRemove ? (
        <WorkspaceAction
          type="button"
          aria-label={`移除附件 ${name}`}
          onClick={onRemove}
          className="mr-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-(--shell-ink-soft) transition-colors hover:bg-(--shell-tint)"
        >
          <X className="size-3" />
        </WorkspaceAction>
      ) : (
        <span className="w-1.5" />
      )}
    </span>
  );
}
