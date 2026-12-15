import { ContactRound } from 'lucide-react';
import { cn } from 'cn';
import { AssistantPanel } from '@/components/blocks/app-shell-31/components/assistant-panel';
import { SHELL_TOKENS } from '@/components/blocks/app-shell-31/components/shell-tokens';
import { panelGradientHeader, panelHeaderTitle } from '@/components/common/workspace-panel-chrome';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { ContactProfile, type ContactSource } from './ContactProfile';

const title = '联系人信息';
const heading = cn(
  panelGradientHeader,
  'flex min-h-9 shrink-0 items-center rounded-(--radius-assistant-header) px-3',
);
const body = 'flex min-h-0 flex-1 flex-col p-3 text-(--shell-ink)';

export interface RecordContactPanelProps {
  compact: boolean;
  route: string;
  source?: ContactSource | null;
}

export function RecordContactPanel({ compact, route, source }: RecordContactPanelProps) {
  if (compact) {
    return (
      <Sheet>
        <SheetTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="absolute right-18 top-6 z-10 lg:hidden"
              aria-label={title}
            />
          }
        >
          <ContactRound aria-hidden="true" />
        </SheetTrigger>
        <SheetContent className={cn(SHELL_TOKENS, 'gap-0')}>
          <header className={heading}>
            <SheetTitle className={panelHeaderTitle}>{title}</SheetTitle>
          </header>
          <div className={body}>
            <ContactProfile source={source} route={route} />
          </div>
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <AssistantPanel docked id="workspace-contact" label={title} className="hidden lg:flex">
      <header className={heading}>
        <h2 className={panelHeaderTitle}>{title}</h2>
      </header>
      <div className={body}>
        <ContactProfile source={source} route={route} />
      </div>
    </AssistantPanel>
  );
}
