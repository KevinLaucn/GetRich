import { Tooltip } from '@base-ui/react/tooltip';
import './action-tooltip.css';

const popupSelector = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]';

export function ActionTooltip({ label, shortcut, trigger, disabled, wrapTrigger, side = 'top' }) {
  return (
    <Tooltip.Root
      onOpenChange={(open, details) => {
        if (open && details.reason === 'trigger-focus') {
          // The previous control may have been removed when a popup closed.
          // Keep real keyboard traversal and hover, but don't reopen hints on focus return.
          const { relatedTarget, target } = details.event;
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
          details.event.target?.closest?.('[role="dialog"],[role="alertdialog"]')
        ) {
          // A hint inside a dialog should not take the dialog's Escape key.
          details.allowPropagation();
        }
      }}
    >
      {disabled || wrapTrigger ? (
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
