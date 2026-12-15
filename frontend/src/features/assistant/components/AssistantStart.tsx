import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { ArrowRight, Sparkles } from 'lucide-react';
import type { AssistantContextInfo } from '../context';

export interface AssistantStartProps {
  context: AssistantContextInfo;
  onAsk: (question: string) => void;
}

export function AssistantStart({ context, onAsk }: AssistantStartProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-5 overflow-y-auto text-center">
      <div aria-hidden="true" className="relative h-24 w-48 shrink-0">
        <div className="absolute top-1 right-2 flex h-9 w-26 flex-col justify-center gap-1.5 rounded-(--radius-assistant-message) rounded-br-sm bg-(--assistant-bubble) px-3">
          <span className="h-1.5 w-full rounded-full bg-(--assistant-empty-line)" />
          <span className="h-1.5 w-2/3 rounded-full bg-(--assistant-empty-line)" />
        </div>
        <div className="absolute bottom-1 left-2 flex h-12 w-32 items-center gap-2.5 rounded-(--radius-assistant-message) rounded-bl-sm bg-(--assistant-card) px-3 ring-1 ring-(--shell-line)">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-(--assistant-mark) text-(--assistant-mark-foreground)">
            <Sparkles className="size-3" />
          </span>
          <span className="flex flex-1 flex-col gap-1.5">
            <span className="h-1.5 w-full rounded-full bg-(--shell-line)" />
            <span className="h-1.5 w-3/5 rounded-full bg-(--shell-line)" />
          </span>
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium">{context.title}</h3>
        <p className="text-xs text-balance text-(--shell-ink-soft)">{context.intro}</p>
      </div>
      <ul aria-label="建议问题" className="flex max-w-full flex-col items-center gap-2">
        {context.suggestions.map((question) => (
          <li key={question} className="max-w-full">
            <WorkspaceAction
              type="button"
              onClick={() => onAsk(question)}
              className="flex max-w-full items-center gap-2 rounded-full border border-(--shell-line) bg-(--assistant-card) px-3 py-1.5 text-left text-xs text-(--shell-ink) transition-colors hover:bg-(--shell-tint)"
            >
              <span className="truncate">{question}</span>
              <ArrowRight className="size-3.5 shrink-0" />
            </WorkspaceAction>
          </li>
        ))}
      </ul>
    </div>
  );
}
