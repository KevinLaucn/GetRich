import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { useEffect } from 'react';
import { ArrowRight, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
} from '@/components/ui/message-scroller';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { AssistantComposer } from './components/AssistantComposer';
import { type AssistantOpenTarget } from './components/AssistantResult';
import { AssistantStart } from './components/AssistantStart';
import { AssistantTurn, UserTurn } from './components/AssistantTurn';
import type { WorkbenchAssistantModel } from './useWorkbenchAssistant';

interface AssistantContentProps {
  model: WorkbenchAssistantModel;
  openAlert: (target: AssistantOpenTarget) => void;
}

function AssistantContent({ model, openAlert }: AssistantContentProps) {
  const asked = new Set(model.thread.map((turn) => turn.q));
  const suggestions = model.context.suggestions.filter((question) => !asked.has(question));
  return (
    <div
      data-slot="assistant-tab-content"
      className="flex min-h-0 flex-1 flex-col gap-3 text-(--shell-ink)"
    >
      {!model.thread.length ? (
        <AssistantStart context={model.context} onAsk={model.reply} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <MessageScrollerProvider key={model.route} autoScroll>
            <MessageScroller className={undefined}>
              <MessageScrollerViewport
                role="log"
                aria-live="off"
                aria-label={`${model.context.title}的助手对话`}
                className="[mask-image:var(--assistant-thread-mask)]"
              >
                <MessageScrollerContent className="justify-end gap-6 p-0">
                  {model.thread.flatMap((turn) => [
                    <MessageScrollerItem key={turn.id + '-user'} messageId={turn.id + '-user'} className={undefined}>
                      <UserTurn turn={turn} />
                    </MessageScrollerItem>,
                    <MessageScrollerItem
                      key={turn.id + '-assistant'}
                      messageId={turn.id + '-assistant'}
                      className={undefined}
                    >
                      <AssistantTurn turn={turn} onRetry={model.retry} onOpen={openAlert} />
                    </MessageScrollerItem>,
                  ])}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton
                aria-label="回到最新消息"
                className={undefined}
                render={undefined}
              >
                {undefined}
              </MessageScrollerButton>
            </MessageScroller>
          </MessageScrollerProvider>
        </div>
      )}
      {!!model.thread.length && !model.busy && !!suggestions.length && (
        <ul aria-label="继续提问" className="flex shrink-0 flex-col gap-0.5">
          {suggestions.slice(0, 2).map((question) => (
            <li key={question}>
              <WorkspaceAction
                type="button"
                onClick={() => model.reply(question)}
                className="flex h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-xs text-(--shell-ink-soft) transition-colors hover:bg-(--shell-tint)"
              >
                <ArrowRight className="size-3.5 shrink-0" />
                <span className="truncate">{question}</span>
              </WorkspaceAction>
            </li>
          ))}
        </ul>
      )}
      <div className="flex shrink-0 items-center justify-between gap-2">
        <p
          className="min-w-0 truncate text-xs text-(--shell-ink-soft)"
          role="status"
          aria-live="polite"
        >
          {model.busy ? '正在生成本地模拟回答…' : model.context.title}
        </p>
        {!!model.thread.length && (
          <Button variant="ghost" size="sm" className={undefined} onClick={model.clear}>
            <RotateCcw data-icon="inline-start" />
            新对话
          </Button>
        )}
      </div>
      <AssistantComposer model={model} />
    </div>
  );
}

export interface WorkbenchAssistantContentProps {
  model: WorkbenchAssistantModel;
  openAlert: (target: AssistantOpenTarget) => void;
  available: boolean;
}

export function WorkbenchAssistantContent({
  model,
  openAlert,
  available,
}: WorkbenchAssistantContentProps) {
  useEffect(() => () => model.stopDictation(), [model]);

  if (!available) {
    return (
      <Empty className={undefined}>
        <EmptyHeader className={undefined}>
          <EmptyTitle className={undefined}>招财 AI 尚未接入真实数据</EmptyTitle>
          <EmptyDescription className={undefined}>此模式不使用示例记录生成回答。</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return <AssistantContent model={model} openAlert={openAlert} />;
}
