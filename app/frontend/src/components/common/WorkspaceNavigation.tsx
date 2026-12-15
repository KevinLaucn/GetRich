import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import React, { type ComponentType, type ReactNode } from 'react';
import { ListGlide } from '@/components/common/ListGlide';
import { useListGlide } from '@/hooks/useListGlide';
import './workspace-navigation.css';

export interface WorkspaceNavigationRow<TId extends string = string> {
  id: TId;
  name: ReactNode;
  icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
  trailing?: ReactNode;
  before?: ReactNode;
  compact?: boolean;
  className?: string;
  disabled?: boolean;
  title?: string;
}

export interface WorkspaceNavigationProps<TId extends string = string> {
  label: string;
  rows: ReadonlyArray<WorkspaceNavigationRow<TId>>;
  current: TId;
  onSelect: (id: TId) => void;
  className?: string;
}

export function WorkspaceNavigation<TId extends string = string>({
  label,
  rows,
  current,
  onSelect,
  className = '',
}: WorkspaceNavigationProps<TId>) {
  const glide = useListGlide(current, { trackWidth: true });
  return (
    <nav
      aria-label={label}
      className={'workspace-nav glide-list glide-navigation ' + className}
      {...glide.bindings}
    >
      <ListGlide hover={glide.hover} />
      {rows.map(
        ({
          id,
          name,
          icon: Icon,
          trailing,
          before,
          compact,
          className: rowClass,
          disabled,
          title,
        }) => (
          <React.Fragment key={id}>
            {before}
            <WorkspaceAction
              type="button"
              data-glide-row={disabled ? undefined : id}
              data-nav-compact={compact ? '' : undefined}
              data-hovered={glide.isHovered(id)}
              className={'workspace-nav-row workspace-current-row ' + (rowClass ?? '')}
              aria-current={current === id ? 'page' : undefined}
              disabled={disabled}
              title={title}
              onClick={() => onSelect(id)}
            >
              {Icon && <Icon className="size-3.75 workspace-nav-icon" aria-hidden="true" />}
              <span className="workspace-nav-label">{name}</span>
              {trailing}
            </WorkspaceAction>
          </React.Fragment>
        ),
      )}
    </nav>
  );
}
