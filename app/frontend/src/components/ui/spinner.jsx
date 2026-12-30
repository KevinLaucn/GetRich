import { cn } from 'cn';

function Spinner({ className, size = 'inline', ...props }) {
  return (
    <span
      data-slot="spinner"
      role="status"
      aria-label="加载中"
      className={cn(
        'inline-flex shrink-0 items-center justify-center text-muted-foreground',
        size === 'page' ? 'h-6 w-9 gap-1.5' : 'size-4 gap-0.5',
        className,
      )}
      {...props}
    >
      <span aria-hidden="true" className="aspect-square min-w-0 flex-1 rounded-full bg-current motion-safe:animate-bounce motion-safe:[animation-delay:-0.3s]" />
      <span aria-hidden="true" className="aspect-square min-w-0 flex-1 rounded-full bg-current motion-safe:animate-bounce motion-safe:[animation-delay:-0.15s]" />
      <span aria-hidden="true" className="aspect-square min-w-0 flex-1 rounded-full bg-current motion-safe:animate-bounce" />
    </span>
  );
}

// The workspace content pane is relative; fill only that pane, leaving navigation usable.
function PageLoading({ label = '正在加载页面', fullScreen = false, children = null }) {
  const Container = fullScreen ? 'main' : 'div';
  return (
    <Container
      data-slot="page-loading"
      role="status"
      aria-label={label}
      aria-busy="true"
      className={cn('grid place-items-center', fullScreen ? 'min-h-svh' : 'absolute inset-0')}
    >
      {children ? (
        <div aria-hidden="true" className="flex flex-col items-center gap-4">
          {children}
          <Spinner size="page" />
        </div>
      ) : (
        <Spinner size="page" aria-hidden="true" />
      )}
    </Container>
  );
}

export { Spinner, PageLoading };
