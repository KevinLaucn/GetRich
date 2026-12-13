import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import React from 'react';
import { ListGlide } from '@/components/common/ListGlide';
import { useListGlide } from '@/hooks/useListGlide';
import './workspace-navigation.css';

export function WorkspaceNavigation({ label, rows, current, onSelect, className = '' }) {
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
              data-glide-row={id}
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
