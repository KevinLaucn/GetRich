import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { ArrowUpRight, ChevronRight } from 'lucide-react';
import { RecordStatusBadge } from '@/components/common/RecordStatusBadge';
import type { AssistantRecord } from '@/services/assistant-demo';
import type { AssistantTurnResult } from '../useWorkbenchAssistant';

export type AssistantOpenTarget = AssistantRecord | { page: string };

export interface AssistantResultProps {
  result: AssistantTurnResult;
  onOpen: (target: AssistantOpenTarget) => void;
}

// The template's flat 14px reply card, filled with our own business records.
export function AssistantResult({ result, onOpen }: AssistantResultProps) {
  return (
    <section
      aria-label={result.title}
      className="flex min-w-0 flex-col gap-3 rounded-(--radius-assistant-message) border border-(--shell-line) bg-(--assistant-card) p-3 text-xs"
    >
      <h3 className="font-medium">{result.title}</h3>
      {!!result.records.length && (
        <ul className="flex min-w-0 flex-col gap-2.5">
          {result.records.map((record) => (
            <li key={record.id}>
              <WorkspaceAction
                type="button"
                onClick={() => onOpen(record)}
                className="flex w-full min-w-0 items-start gap-2 text-left transition-colors hover:text-(--shell-ink-icon)"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="truncate font-medium">{record.name}</span>
                  <span className="text-(--shell-ink-soft)">{record.detail}</span>
                </span>
                <RecordStatusBadge>{record.status}</RecordStatusBadge>
                <ChevronRight className="mt-0.5 size-3.5 shrink-0" />
              </WorkspaceAction>
            </li>
          ))}
        </ul>
      )}
      {result.page && (
        <WorkspaceAction
          type="button"
          onClick={() => {
            if (result.page) onOpen({ page: result.page });
          }}
          className="flex items-center gap-1 self-start font-medium underline underline-offset-2"
        >
          打开相关页面
          <ArrowUpRight className="size-3.5" />
        </WorkspaceAction>
      )}
    </section>
  );
}
