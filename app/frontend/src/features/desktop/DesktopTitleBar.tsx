import { useEffect, useState, type Ref } from 'react';
import { Copy, Minus, Square, X } from 'lucide-react';
import { ReuiGlyph } from '@/components/blocks/app-shell/components/reui-mark';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { desktopWindow } from '@/lib/platform';
import { cn } from '@/lib/utils';

function reportWindowError(error: unknown) {
  console.error('窗口操作失败', error);
}

export function DesktopTitleBar({ navigationRef }: { navigationRef: Ref<HTMLDivElement> }) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    // A title-bar double click and OS shortcuts can change state outside React.
    let revision = 0;
    const sync = () => {
      const current = ++revision;
      desktopWindow.isMaximized().then((value) => {
        if (current === revision) setMaximized(value);
      }, reportWindowError);
    };
    sync();
    window.addEventListener('resize', sync);
    return () => {
      revision++;
      window.removeEventListener('resize', sync);
    };
  }, []);

  const controls = [
    { label: '最小化', Icon: Minus, action: 'minimize' },
    {
      label: maximized ? '还原' : '最大化',
      Icon: maximized ? Copy : Square,
      action: 'toggleMaximize',
    },
    { label: '关闭', Icon: X, action: 'close' },
  ] as const;

  return (
    <header
      data-tauri-drag-region="deep"
      aria-label="窗口标题栏"
      className="sticky top-0 z-20 flex h-(--size-desktop-titlebar) items-center px-1 select-none"
    >
      <div
        ref={navigationRef}
        data-tauri-drag-region="false"
        className="flex items-center gap-1 text-muted-foreground in-data-[platform=windows]:mr-auto in-data-[platform=windows]:not-empty:ml-3 in-data-[platform=windows]:gap-2"
      />
      <div
        data-slot="desktop-brand"
        className="pointer-events-none mr-auto ml-2 flex items-center gap-2 text-(length:--font-size-ui) in-data-[platform=windows]:order-first in-data-[platform=windows]:mr-0 in-data-[platform=windows]:ml-2.5"
      >
        <span aria-hidden="true">
          <ReuiGlyph className="size-5" />
        </span>
        <span className="hidden font-semibold sm:inline">GetRich</span>
        <Separator orientation="vertical" className="my-1 hidden sm:block" />
        <span className="text-muted-foreground">搞钱办</span>
      </div>
      {controls.map(({ label, Icon, action }) => (
        <ActionTooltip
          key={action}
          side="bottom"
          label={label}
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={label}
              className={cn(
                'w-10 text-muted-foreground',
                action === 'close' && 'hover:text-destructive',
              )}
              onClick={() => void desktopWindow[action]().catch(reportWindowError)}
            >
              <Icon aria-hidden="true" className="size-3.5" />
            </Button>
          }
        />
      ))}
    </header>
  );
}
