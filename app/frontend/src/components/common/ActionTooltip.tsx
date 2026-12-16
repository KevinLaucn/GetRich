import type { ReactElement, ReactNode } from 'react';
import { Tooltip } from '@base-ui/react/tooltip';
import './action-tooltip.css';

const popupSelector = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]';

export type ActionTooltipSide = 'top' | 'bottom' | 'left' | 'right' | 'inline-end' | 'inline-start';

export interface ActionTooltipProps {
  label: ReactNode;
  shortcut?: ReactNode;
  trigger: ReactElement<Record<string, unknown>>;
  disabled?: boolean;
  wrapTrigger?: boolean;
  side?: ActionTooltipSide;
}

export function ActionTooltip({
  label,
  shortcut,
  trigger,
  disabled,
  wrapTrigger,
  side = 'top',
}: ActionTooltipProps) {
  const wrapped = disabled || wrapTrigger;
  return (
    <Tooltip.Root
      // Base UI attaches native hover listeners to the original trigger node.
      // Rebind them if loading changes the trigger from the wrapper to the button.
      key={wrapped ? 'wrapped' : 'direct'}
      onOpenChange={(open, details) => {
        if (open && details.reason === 'trigger-focus') {
          // The previous control may have been removed when a popup closed.
          // Keep real keyboard traversal and hover, but don't reopen hints on focus return.
          const target = details.event.target instanceof Element ? details.event.target : null;
          const relatedTarget =
            'relatedTarget' in details.event && details.event.relatedTarget instanceof Element
              ? details.event.relatedTarget
              : null;
          const previousPopup = relatedTarget?.closest?.(popupSelector);
          if (
            !relatedTarget ||
            (previousPopup && previousPopup !== target?.closest?.(popupSelector))
          ) {
            details.cancel();
          }
        }
        if (
          !open &&
          details.reason === 'escape-key' &&
          details.event.target instanceof Element &&
          details.event.target.closest?.('[role="dialog"],[role="alertdialog"]')
        ) {
          // A hint inside a dialog should not take the dialog's Escape key.
          details.allowPropagation();
        }
      }}
    >
      {wrapped ? (
        <Tooltip.Trigger
          delay={0}
          closeDelay={0}
          render={<span className={disabled ? 'mx-disabled-tip' : 'inline-flex'} />}
        >
          {trigger}
        </Tooltip.Trigger>
      ) : (
        <Tooltip.Trigger delay={0} closeDelay={0} render={trigger} />
      )}
      <Tooltip.Portal>
        <Tooltip.Positioner
          side={side}
          sideOffset={5}
          collisionAvoidance={{ side: 'none', align: 'shift', fallbackAxisSide: 'none' }}
          className="mx-tip-layer"
        >
          <Tooltip.Popup className="mx-action-tip">
            {label}
            {shortcut && <kbd>{shortcut}</kbd>}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
