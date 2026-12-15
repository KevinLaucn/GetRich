import type { ReactNode } from 'react';
import { AppWindow, ChevronRight, Clock, Languages, Link2, Monitor, type LucideIcon } from 'lucide-react';
import { Frame, FrameHeader, FramePanel } from '@/components/reui/frame';
import {
  Collapsible,
  CollapsibleTrigger,
  AnimatedCollapsibleContent,
} from '@/components/ui/collapsible';
import { exampleChatVisitorSession } from '@/services/chat-example-store';
import { chatTime } from '@/lib/chat-time';

type ExampleConversationInput = Parameters<typeof exampleChatVisitorSession>[0];

export interface WebsiteConversationInfoProps {
  conversation?: (ExampleConversationInput & { channel?: string }) | null;
}

type InfoRow = [string, LucideIcon, ReactNode];

export function WebsiteConversationInfo({ conversation }: WebsiteConversationInfoProps) {
  if (conversation?.channel !== 'web') return null;
  const session = exampleChatVisitorSession(conversation);
  const started = session?.startedAt ? chatTime({ sentAt: session.startedAt }) : null;
  const candidateRows: Array<[string, LucideIcon, ReactNode | undefined | null]> = [
    [
      '发起时间',
      Clock,
      started?.label ? <time dateTime={started.dateTime}>{started.label}</time> : null,
    ],
    ['浏览器语言', Languages, session?.language],
    ['发起页面', Link2, session?.entryPage],
    ['浏览器', AppWindow, session?.browser],
    ['操作系统', Monitor, session?.os],
  ];
  const rows = candidateRows.filter((row): row is InfoRow => Boolean(row[2]));

  return (
    <Frame
      variant={undefined}
      spacing="sm"
      stacked={undefined}
      dense={undefined}
      className="w-full shrink-0"
      data-website-conversation-info=""
    >
      <Collapsible defaultOpen>
        <FrameHeader className="px-0 py-0">
          <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 rounded-xl px-(--frame-panel-header-px) py-(--frame-panel-header-py) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <span className="min-w-0 text-left text-sm font-medium">
              对话信息
            </span>
            <ChevronRight
              className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90 motion-reduce:transition-none"
              aria-hidden="true"
            />
          </CollapsibleTrigger>
        </FrameHeader>
        <AnimatedCollapsibleContent className={undefined}>
          <FramePanel fit={undefined} className="mt-(--frame-gap)">
            {rows.length ? (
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
            ) : (
              <p className="text-xs text-muted-foreground">这条对话没有记录访客环境。</p>
            )}
          </FramePanel>
        </AnimatedCollapsibleContent>
      </Collapsible>
    </Frame>
  );
}
