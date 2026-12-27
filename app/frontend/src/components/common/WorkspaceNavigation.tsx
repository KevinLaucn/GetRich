import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Badge } from '@/components/reui/badge';
import React, { type ComponentType, type ReactNode } from 'react';
import './workspace-navigation.css';

export function WorkspaceNavigationCount({ children, title }: { children: ReactNode; title?: string }) {
  return <Badge variant="outline" size="sm" className="workspace-nav-count" title={title}>{children}</Badge>;
}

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
  return (
    <nav
      aria-label={label}
      className={'workspace-nav workspace-row-list ' + className}
    >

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
              data-workspace-row={disabled ? undefined : id}
              data-nav-compact={compact ? '' : undefined}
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
