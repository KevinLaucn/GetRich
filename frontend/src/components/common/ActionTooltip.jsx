import { Tooltip } from '@base-ui/react/tooltip';
import './action-tooltip.css';

export function ActionTooltip({ label, shortcut, trigger, disabled, wrapTrigger, side = 'top' }) {
  return (
    <Tooltip.Root>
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
