import React from 'react';
import { AppWindow, Clock, Languages, Link2, Monitor } from 'lucide-react';
import { CollapsibleFrame } from '@/components/common/CollapsibleFrame';
import { websiteVisitorSession } from '@/services/mock/chat-visitor-sessions';
import { chatTime } from '@/lib/chat-time';

export function WebsiteConversationInfo({ conversation }) {
  if (conversation?.channel !== 'web') return null;
  const session = websiteVisitorSession(conversation);
  const started = session?.startedAt ? chatTime({ sentAt: session.startedAt }) : null;
  const rows = [
    ['发起时间', Clock, started?.label ? <time dateTime={started.dateTime}>{started.label}</time> : null],
    ['浏览器语言', Languages, session?.language],
    ['发起页面', Link2, session?.entryPage],
    ['浏览器', AppWindow, session?.browser],
    ['操作系统', Monitor, session?.os],
  ].filter(([, , value]) => value);

  return (
    <CollapsibleFrame
      label="对话信息"
      data-slot="website-conversation-info"
    >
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
    </CollapsibleFrame>
  );
}
