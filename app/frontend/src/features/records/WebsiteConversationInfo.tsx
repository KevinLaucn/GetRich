import type { ReactNode } from 'react';
import {
  AppWindow,
  ChevronRight,
  Clock,
  Languages,
  Link2,
  Monitor,
  type LucideIcon,
} from 'lucide-react';
import { DateTimeText } from '@/components/common/datetime';
import { WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import { Separator } from '@/components/ui/separator';
import { Frame, FrameHeader, FramePanel } from '@/components/reui/frame';
import {
  Collapsible,
  CollapsibleTrigger,
  AnimatedCollapsibleContent,
} from '@/components/ui/collapsible';
import { publicVisitLocation, type WebsiteVisitorSession } from '@/services/chat/contact-context';

export interface WebsiteConversationInfoProps {
  session: WebsiteVisitorSession;
}

type InfoRow = [string, LucideIcon, ReactNode];

export function WebsiteConversationInfo({ session }: WebsiteConversationInfoProps) {
  const entry = publicVisitLocation(session.entryPage);
  const visits = session.visits.flatMap((visit) => {
    const page = publicVisitLocation(visit.url);
    return page ? [{ ...visit, page }] : [];
  });
  const rows: InfoRow[] = [
    ['发起时间', Clock, <DateTimeText value={session.startedAt} mode="detail" />],
    ['浏览器语言', Languages, session.language],
    ['浏览器', AppWindow, session.browser],
    ['操作系统', Monitor, session.os],
  ];

  return (
    <>
      <Separator />
      {entry && (
        <div className="flex min-w-0 flex-col gap-1.5 text-xs">
          <h4 className="flex items-center gap-1.5 font-medium text-(--color-text-muted)">
            <Link2 className="size-3.5" aria-hidden="true" />
            入站 URL
          </h4>
          <p className="wrap-anywhere select-all">{entry.href}</p>
        </div>
      )}
      {visits.length > 0 && (
        <section aria-label="浏览路径" className="min-w-0 space-y-2">
          <h4 className="flex items-center gap-2 text-sm font-medium text-foreground">
            浏览路径<WorkspaceNavigationCount>{visits.length}</WorkspaceNavigationCount>
          </h4>
          <ol className="min-w-0 space-y-2.5">
            {visits.map(({ title, visitedAt, page }, index) => (
              <li key={index} className="flex min-w-0 items-start gap-3 text-xs">
                <DateTimeText
                  value={visitedAt}
                  mode="time"
                  className="shrink-0 text-(--color-text-muted)"
                />
                <div className="flex min-w-0 flex-col gap-0.5 wrap-anywhere">
                  <span>{title}</span>
                  <span className="text-(--color-text-muted)">{page.pathname}</span>
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}
      <Frame spacing="sm" className="w-full shrink-0" data-website-conversation-info="">
        <Collapsible defaultOpen>
          <FrameHeader className="px-0 py-0">
            <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 rounded-xl px-(--frame-panel-header-px) py-(--frame-panel-header-py) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              <span className="min-w-0 text-left text-sm font-medium">访客环境</span>
              <ChevronRight
                className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90 motion-reduce:transition-none"
                aria-hidden="true"
              />
            </CollapsibleTrigger>
          </FrameHeader>
          <AnimatedCollapsibleContent>
            <FramePanel className="mt-(--frame-gap)">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-xs">
                {rows.map(([label, Icon, value]) => (
                  <div key={label} className="col-span-2 grid grid-cols-subgrid items-start">
                    <dt className="flex min-w-0 items-center gap-2 whitespace-nowrap text-muted-foreground">
                      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                      {label}
                    </dt>
                    <dd className="min-w-0 wrap-anywhere font-medium text-foreground">{value}</dd>
                  </div>
                ))}
              </dl>
            </FramePanel>
          </AnimatedCollapsibleContent>
        </Collapsible>
      </Frame>
    </>
  );
}
