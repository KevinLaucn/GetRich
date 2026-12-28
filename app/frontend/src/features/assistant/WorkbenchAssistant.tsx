import { Spinner } from '@/components/ui/spinner';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { useEffect, useRef } from 'react';
import { ArrowRight, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
} from '@/components/ui/message-scroller';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { navigateTo } from '@/lib/browser-navigation';
import { workspaceSettingsPath } from '@/config/page-paths';
import type { ReasoningEffort } from '@/generated/api';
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
      {model.liveMode && model.models.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 pb-2">
          <Select
            value={model.selectedModelId}
            onValueChange={(v: string | null) => v && model.setSelectedModelId(v)}
          >
            <SelectTrigger size="sm" className="h-7 min-w-0 flex-1 text-xs" aria-label="选择 AI 模型">
              <SelectValue>
                {model.models.find((m) => m.modelId === model.selectedModelId)?.displayName ||
                  model.selectedModelId ||
                  '选择模型'}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {model.models.map((m) => (
                <SelectItem key={`${m.providerId}:${m.modelId}`} value={m.modelId}>
                  {m.displayName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {model.models.find((m) => m.modelId === model.selectedModelId)?.capabilities.reasoning ? (
            <Select
              value={model.selectedReasoning}
              onValueChange={(v: string | null) =>
                v && model.setSelectedReasoning(v as ReasoningEffort)
              }
            >
              <SelectTrigger size="sm" className="h-7 w-20 text-xs" aria-label="推理强度">
                <SelectValue>{model.selectedReasoning}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(
                  model.models.find((m) => m.modelId === model.selectedModelId)?.capabilities
                    .supportedReasoningLevels ?? ['low', 'medium', 'high']
                ).map((lvl) => (
                  <SelectItem key={lvl} value={lvl}>
                    {lvl}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}

          {model.sessions.length > 0 ? (
            <Select
              value={model.activeSessionId ?? '__new__'}
              onValueChange={(v: string | null) =>
                void model.selectSession(v && v !== '__new__' ? v : null)
              }
            >
              <SelectTrigger size="sm" className="h-7 w-28 text-xs" aria-label="历史会话">
                <SelectValue>
                  {model.activeSessionId
                    ? model.sessions.find((s) => s.id === model.activeSessionId)?.title || '当前会话'
                    : '历史会话'}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__new__">新对话</SelectItem>
                {model.sessions.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          {model.hasMoreSessions ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs"
              disabled={model.loadingMoreSessions}
              onClick={model.loadMoreSessions}
            >
              {model.loadingMoreSessions
                ? <><Spinner aria-hidden="true" />加载中…</>
                : model.sessionPageLoadFailed
                  ? '重试加载会话'
                  : '更多会话'}
            </Button>
          ) : null}
        </div>
      ) : null}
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
                  {model.hasMoreHistory && (
                    <div className="flex justify-center">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 text-xs text-muted-foreground"
                        disabled={model.loadingMoreHistory}
                        onClick={() => void model.loadOlderMessages()}
                      >
                        {model.loadingMoreHistory ? <><Spinner aria-hidden="true" />正在加载…</> : '加载更早消息'}
                      </Button>
                    </div>
                  )}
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
          {model.busy
            ? model.statusLabel ||
              (model.liveMode ? '正在生成回复…' : '正在生成本地模拟回答…')
            : model.context.title}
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
  const stopDictation = useRef(model.stopDictation);
  stopDictation.current = model.stopDictation;
  // Model updates are expected while dictating; only close the dictation when
  // this panel unmounts. The model hook separately aborts on route/session change.
  useEffect(() => () => stopDictation.current(), []);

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

  if (model.liveMode && !model.providersLoading && !model.aiConnected) {
    return (
      <Empty className={undefined}>
        <EmptyHeader className={undefined}>
          <EmptyTitle className={undefined}>尚未连接 AI 服务</EmptyTitle>
          <EmptyDescription className={undefined}>
            连接 AI 服务后，即可使用掌柜助手。
          </EmptyDescription>
        </EmptyHeader>
        <Button
          type="button"
          size="sm"
          onClick={() => navigateTo(`${workspaceSettingsPath('connections')}?category=ai`)}
        >
          前往集成服务
        </Button>
      </Empty>
    );
  }

  return <AssistantContent model={model} openAlert={openAlert} />;
}
