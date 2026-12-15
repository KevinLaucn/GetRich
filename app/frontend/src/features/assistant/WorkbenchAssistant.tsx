import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import {
  panelGradientHeader,
  panelHeaderAction,
  panelHeaderTitle,
} from '@/components/common/workspace-panel-chrome';
import { cn } from 'cn';
import { useEffect } from 'react';
import { ArrowRight, ChevronRight, RotateCcw, X } from 'lucide-react';
import logo from '@/assets/brand/getrich-logo-round.png';
import { Button } from '@/components/ui/button';
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
} from '@/components/ui/message-scroller';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { SHELL_TOKENS } from '@/components/blocks/app-shell-31/components/shell-tokens';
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
      className="flex min-h-0 flex-1 flex-col gap-4 p-3 text-(--shell-ink)"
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

export interface WorkbenchAssistantProps {
  open: boolean;
  setOpen: (open: boolean) => void;
  model: WorkbenchAssistantModel;
  openAlert: (target: AssistantOpenTarget) => void;
  available: boolean;
}

export function WorkbenchAssistant({
  open,
  setOpen,
  model,
  openAlert,
  available,
}: WorkbenchAssistantProps) {
  useEffect(() => {
    if (!open) model.stopDictation();
  }, [open]);

  return (
    <Dialog modal={false} disablePointerDismissal open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="outline"
            aria-label={open ? '收起招财 AI 弹窗' : '打开招财 AI'}
            className="fixed z-30 bottom-(--workspace-corner-bottom) right-(--workspace-corner-right) h-(--workspace-assistant-launcher-height) w-(--workspace-assistant-width) justify-start gap-3 rounded-(--radius-assistant-composer) py-1 pl-2 pr-3 text-left shadow-md"
          />
        }
      >
        <img src={logo} alt="" className="size-11 shrink-0 rounded-full object-cover" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">招财 AI</span>
          <span className="truncate text-xs font-normal text-muted-foreground">
            {available ? '想了解什么？问问招财 AI' : '尚未接入真实数据'}
          </span>
        </span>
        <ChevronRight
          aria-hidden="true"
          className={cn('shrink-0 text-muted-foreground', open && '-rotate-90')}
        />
      </DialogTrigger>
      <DialogContent
        id="workspace-assistant"
        data-keyboard-scope="non-modal"
        overlayProps={undefined}
        showOverlay={false}
        showCloseButton={false}
        className={cn(
          SHELL_TOKENS,
          'top-(--workspace-assistant-popup-top) bottom-(--workspace-assistant-popup-bottom) right-(--workspace-corner-right) left-auto z-40 flex w-(--workspace-assistant-width) max-w-none translate-x-0 translate-y-0 origin-bottom-right flex-col gap-0 overflow-hidden bg-(--shell-panel) p-1 sm:max-w-none motion-reduce:animate-none',
        )}
      >
        <header
          className={cn(
            panelGradientHeader,
            'flex min-h-9 shrink-0 items-center justify-between gap-2 rounded-(--radius-assistant-header) px-3',
          )}
        >
          <DialogTitle className={panelHeaderTitle}>招财 AI</DialogTitle>
          <DialogClose
            aria-label="收起招财 AI"
            render={
              <Button type="button" variant="ghost" size="icon-sm" className={panelHeaderAction} />
            }
          >
            <X aria-hidden="true" />
          </DialogClose>
        </header>
        <DialogDescription className="sr-only">工作台助手对话</DialogDescription>
        {available ? (
          <AssistantContent model={model} openAlert={openAlert} />
        ) : (
          <Empty className={undefined}>
            <EmptyHeader className={undefined}>
              <EmptyTitle className={undefined}>招财 AI 尚未接入真实数据</EmptyTitle>
              <EmptyDescription className={undefined}>此模式不使用示例记录生成回答。</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </DialogContent>
    </Dialog>
  );
}
