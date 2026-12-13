import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { useEffect } from 'react';
import { ArrowRight, RotateCcw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
} from '@/components/ui/message-scroller';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { AssistantPanel } from '@/components/blocks/app-shell-31/components/assistant-panel';
import { SHELL_TOKENS } from '@/components/blocks/app-shell-31/components/shell-tokens';
import { AssistantTabs } from './components/AssistantTabs';
import { AssistantComposer } from './components/AssistantComposer';
import { AssistantStart } from './components/AssistantStart';
import { AssistantTurn, UserTurn } from './components/AssistantTurn';
import { ContactProfile } from './components/ContactProfile';

function AssistantContent({ model, close, openAlert, contact }) {
  const asked = new Set(model.thread.map((turn) => turn.q));
  const suggestions = model.context.suggestions.filter((question) => !asked.has(question));
  const conversationOnly = model.route === 'contacts';
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1 text-(--shell-ink)">
      <header className="flex h-9 shrink-0 items-center justify-between rounded-(--radius-assistant-header) bg-(--shell-tint)">
        {conversationOnly ? (
          <h2 className="px-3 text-sm font-medium">AI 对话</h2>
        ) : (
          <AssistantTabs value={model.view} onChange={model.setView} />
        )}
        <Button variant="ghost" size="icon-sm" aria-label="关闭助手面板" onClick={close}>
          <X />
        </Button>
      </header>
      <div data-slot="assistant-tab-content" className="flex min-h-0 flex-1 flex-col gap-4 p-3">
        {!conversationOnly && model.view === 'contact' ? (
          <ContactProfile source={contact} route={model.route} />
        ) : (
          <>
            {!model.thread.length ? (
              <AssistantStart context={model.context} onAsk={model.reply} />
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">
                <MessageScrollerProvider key={model.route} autoScroll>
                  <MessageScroller>
                    <MessageScrollerViewport
                      role="log"
                      aria-live="off"
                      aria-label={`${model.context.title}的助手对话`}
                      className="[mask-image:var(--assistant-thread-mask)]"
                    >
                      <MessageScrollerContent className="justify-end gap-6 p-0">
                        {model.thread.flatMap((turn) => [
                          <MessageScrollerItem
                            key={turn.id + '-user'}
                            messageId={turn.id + '-user'}
                          >
                            <UserTurn turn={turn} />
                          </MessageScrollerItem>,
                          <MessageScrollerItem
                            key={turn.id + '-assistant'}
                            messageId={turn.id + '-assistant'}
                          >
                            <AssistantTurn turn={turn} onRetry={model.retry} onOpen={openAlert} />
                          </MessageScrollerItem>,
                        ])}
                      </MessageScrollerContent>
                    </MessageScrollerViewport>
                    <MessageScrollerButton aria-label="回到最新消息" />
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
                <Button variant="ghost" size="sm" onClick={model.clear}>
                  <RotateCcw data-icon="inline-start" />
                  新对话
                </Button>
              )}
            </div>
            <AssistantComposer model={model} />
          </>
        )}
      </div>
    </div>
  );
}

export function WorkbenchAssistant({
  open,
  setOpen,
  desktop,
  model,
  openAlert,
  contact,
  available,
}) {
  useEffect(() => {
    if (!open) model.stopDictation();
  }, [open]);
  const close = () => {
    model.stopDictation();
    setOpen(false);
  };
  const liveContact = !available && model.route === 'mail' && contact?.live;
  const content = available ? (
    <AssistantContent model={model} close={close} openAlert={openAlert} contact={contact} />
  ) : (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center justify-between gap-2 p-3">
        <h2 className="text-sm font-medium">{liveContact ? '联系信息' : 'AI 对话'}</h2>
        <Button variant="ghost" size="icon-sm" aria-label="关闭助手面板" onClick={close}>
          <X aria-hidden="true" />
        </Button>
      </header>
      {liveContact ? (
        <div className="flex min-h-0 flex-1 flex-col gap-4 p-3">
          <ContactProfile source={contact} route="mail" />
        </div>
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>真实数据助手尚未接入</EmptyTitle>
            <EmptyDescription>此模式不使用示例记录生成回答。</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  );
  if (desktop) return open ? <AssistantPanel>{content}</AssistantPanel> : null;
  return (
    <Sheet
      open={open}
      onOpenChange={(value) => {
        if (!value) model.stopDictation();
        setOpen(value);
      }}
    >
      <SheetContent
        side="right"
        showCloseButton={false}
        className={`gap-0 rounded-[calc(var(--radius)+12px)] border-0 bg-(--shell-panel) p-1 data-[side=right]:inset-y-3 data-[side=right]:right-3 data-[side=right]:h-auto data-[side=right]:w-[min(24rem,calc(100vw-1.5rem))] ${SHELL_TOKENS}`}
        id="workspace-assistant"
      >
        <SheetTitle className="sr-only">
          {model.route === 'contacts' ? 'AI 对话' : '联系人信息与对话'}
        </SheetTitle>
        <SheetDescription className="sr-only">
          {available ? '使用本地示例数据，不连接真实 AI。' : '此模式不使用示例数据。'}
        </SheetDescription>
        {content}
      </SheetContent>
    </Sheet>
  );
}
