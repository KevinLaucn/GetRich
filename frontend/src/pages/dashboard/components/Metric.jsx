import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Card, CardContent } from '@/components/ui/card';
import { SLOT } from '@/components/blocks/app-shell-31/components/workspace-content';
import { ArrowUpRight } from 'lucide-react';
import { Sparkline } from '@/components/charts/Sparkline';

export function Metric({ def, i, go }) {
  const [name, val, Icon, page] = def;
  return (
    <Card className={`${SLOT} h-20 sm:h-[120px] lg:h-[160px]`}>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-3">
        <WorkspaceAction className="flex min-h-0 flex-1 flex-col gap-3 text-left" onClick={() => go(page)}>
          <span className="flex w-full items-center gap-2 text-xs text-muted-foreground">
            <Icon className="size-3.5" />
            {name}
            <ArrowUpRight className="size-3.5 ml-auto" />
          </span>
          <span className="mt-auto flex w-full items-end justify-between gap-2">
            <strong className="text-xl font-medium tracking-tight">{val}</strong>
            <Sparkline kind={i} />
          </span>
        </WorkspaceAction>
      </CardContent>
    </Card>
  );
}
