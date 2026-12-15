import { cn } from 'cn';

export function Kbd({ className, ...props }) {
  return (
    <kbd
      className={cn(
        'inline-flex min-h-5 min-w-5 items-center justify-center whitespace-nowrap rounded-sm border border-border bg-muted px-1.5 font-sans text-xs text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}
