import React from 'react';
import { CheckCheck } from 'lucide-react';
import { ActionTooltip } from '@/components/common/ActionTooltip';

export function ReadReceipt({ state, simulated = false }) {
  if (state !== 'read' && state !== 'unread') return null;
  const read = state === 'read';
  const label = (read ? '对方已读' : '对方未读') + (simulated ? '（模拟）' : '');

  return (
    <ActionTooltip
      label={label}
      trigger={
        <span
          role="img"
          aria-label={label}
          tabIndex={0}
          data-slot="read-receipt"
          data-state={state}
          className={'inline-flex ' + (read ? 'text-(--color-accent)' : 'text-(--color-text-muted)')}
        >
          <CheckCheck className="size-3.5" aria-hidden="true" />
        </span>
      }
    />
  );
}
