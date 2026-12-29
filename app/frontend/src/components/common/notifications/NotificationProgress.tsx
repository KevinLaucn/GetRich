export interface NotificationProgressProps {
  value?: number;
  variant?: 'tone' | 'theme';
}

export function NotificationProgress({ value, variant = 'tone' }: NotificationProgressProps) {
  const determinate = typeof value === 'number' && Number.isFinite(value);
  const clamped = determinate ? Math.max(0, Math.min(100, Math.round(value))) : undefined;
  return (
    <span
      className="workspace-notification__progress"
      role="progressbar"
      aria-label="当前进度"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      data-indeterminate={determinate ? undefined : 'true'}
      data-variant={variant}
    >
      <span
        className="workspace-notification__progress-fill"
        style={determinate ? { width: `${clamped}%` } : undefined}
      />
    </span>
  );
}
