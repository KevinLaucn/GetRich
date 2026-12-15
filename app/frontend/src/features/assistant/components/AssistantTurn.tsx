import { useState } from 'react';
import { Check, CheckCircle2, CircleAlert, Copy, RotateCcw, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Message, MessageContent, MessageHeader } from '@/components/ui/message';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import {
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
} from '@/components/ui/trace';
import { FileChip } from './FileChip';
import { AssistantResult, type AssistantOpenTarget } from './AssistantResult';
import type { AssistantTurnItem } from '../useWorkbenchAssistant';

function Steps({ turn }: { turn: AssistantTurnItem }) {
  const currentStep = turn.currentStep ?? 0;
  return (
    <Trace className={undefined}>
      {turn.steps.map((label, index) => (
        <TraceLine
          key={label}
          className={undefined}
          status={
            turn.status === 'thinking' && index === currentStep
              ? 'running'
              : index > currentStep && turn.status === 'thinking'
                ? 'pending'
                : undefined
          }
        >
          <TraceIcon className={undefined}>
            <CheckCircle2 />
          </TraceIcon>
          <TraceTitle className={undefined}>{label}</TraceTitle>
        </TraceLine>
      ))}
    </Trace>
  );
}

export function UserTurn({ turn }: { turn: AssistantTurnItem }) {
  return (
    <Message align="end" className={undefined}>
      <Avatar className="size-5 self-end">
        <AvatarFallback className="text-(length:--font-size-avatar)">掌</AvatarFallback>
      </Avatar>
      <MessageContent className={undefined}>
        {!!turn.files.length && (
          <div className="flex flex-wrap justify-end gap-1.5">
            {turn.files.map((file, i) => (
              <FileChip key={`${file.name}-${i}`} name={file.name} />
            ))}
          </div>
        )}
        {turn.q && (
          <Bubble variant="secondary" align="end" className={undefined}>
            <BubbleContent className="whitespace-pre-wrap" render={undefined}>{turn.q}</BubbleContent>
          </Bubble>
        )}
      </MessageContent>
    </Message>
  );
}

export interface AssistantTurnProps {
  turn: AssistantTurnItem;
  onRetry: (id: string) => void;
  onOpen: (target: AssistantOpenTarget) => void;
}

export function AssistantTurn({ turn, onRetry, onOpen }: AssistantTurnProps) {
  const [copied, setCopied] = useState(false);
  const processing = turn.status === 'thinking';
  const streaming = turn.status === 'streaming';
  async function copy() {
    try {
      await navigator.clipboard.writeText(turn.text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <Message aria-busy={processing || streaming} data-turn-status={turn.status} className={undefined}>
      <MessageContent className={undefined}>
        <MessageHeader className="gap-2 px-0">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-(--assistant-mark) text-(--assistant-mark-foreground)">
            <Sparkles className="size-3" />
          </span>
          <span>招财 AI</span>
          <span className="ml-auto text-xs text-(--shell-ink-soft)">{turn.time}</span>
        </MessageHeader>
        <div className="ml-2.5 flex min-w-0 flex-col gap-3 border-l border-(--shell-line) pl-[17px]">
          {processing ? (
            <>
              <p role="status" className="text-xs text-(--shell-ink-soft)">
                正在核对本地样例…
              </p>
              <Steps turn={turn} />
            </>
          ) : (
            !!turn.steps.length && (
              <Trace className={undefined}>
                <TraceCollapsible className={undefined}>
                  <TraceCollapsibleTrigger className={undefined}>
                    <TraceLine className={undefined} status={undefined}>
                      <TraceIcon className={undefined}>
                        <CheckCircle2 />
                      </TraceIcon>
                      <TraceTitle className={undefined}>
                        {turn.status === 'complete'
                          ? '处理记录'
                          : turn.status === 'error'
                            ? '处理未完成'
                            : turn.status === 'stopped'
                              ? '生成已停止'
                              : '正在生成回答'}
                      </TraceTitle>
                      {turn.elapsed && (
                        <TraceDescription className={undefined}>{(turn.elapsed / 1000).toFixed(1)} 秒</TraceDescription>
                      )}
                    </TraceLine>
                  </TraceCollapsibleTrigger>
                  <TraceCollapsibleContent className={undefined}>
                    <Steps turn={turn} />
                  </TraceCollapsibleContent>
                </TraceCollapsible>
              </Trace>
            )
          )}
          {!!turn.text && (
            <Bubble variant="ghost" className={undefined}>
              <BubbleContent className="whitespace-pre-wrap" render={undefined}>{turn.text}</BubbleContent>
            </Bubble>
          )}
          {turn.status === 'complete' && turn.result && (
            <AssistantResult result={turn.result} onOpen={onOpen} />
          )}
          {turn.status === 'error' && (
            <p role="alert" className="flex items-start gap-2 text-sm text-destructive">
              <CircleAlert className="mt-0.5 size-4 shrink-0" />
              {turn.error}
            </p>
          )}
          {turn.status === 'stopped' && (
            <p className="text-xs text-(--shell-ink-soft)">已停止，保留当前内容。</p>
          )}
          {['error', 'stopped'].includes(turn.status) && (
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => onRetry(turn.id)}
            >
              <RotateCcw data-icon="inline-start" />
              重试回答
            </Button>
          )}
          {turn.status === 'complete' && (
            <Button variant="ghost" size="sm" className="self-start" onClick={copy}>
              {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
              {copied ? '已复制' : '复制回答'}
            </Button>
          )}
        </div>
      </MessageContent>
    </Message>
  );
}
