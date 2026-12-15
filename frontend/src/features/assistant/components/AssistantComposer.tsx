import type { ChangeEvent, FormEvent, KeyboardEvent } from 'react';
import { composerBindings } from '@/lib/shortcuts/bindings';
import { matchShortcut } from '@/lib/shortcuts/events';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceFileInput, WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { useLayoutEffect, useRef } from 'react';
import { ArrowUp, Mic, Plus, Square } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { WorkbenchAssistantModel } from '../useWorkbenchAssistant';
import { FileChip } from './FileChip';

const ROUND =
  'relative flex size-8 shrink-0 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-(--shell-ink)/30';

export interface AssistantComposerProps {
  model: WorkbenchAssistantModel;
}

// Robot Fleet composer, with multiline/IME input and an explicitly simulated microphone.
export function AssistantComposer({ model }: AssistantComposerProps) {
  const picker = useRef<HTMLInputElement | null>(null);
  const input = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight}px`;
  }, [model.prompt]);
  const ready = Boolean(model.prompt.trim() || model.files.length);
  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      {model.notice && (
        <p role="alert" className="px-2 text-xs text-destructive">
          {model.notice}
        </p>
      )}
      <form
        data-slot="assistant-composer"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          model.reply();
        }}
        className="flex shrink-0 flex-col gap-1.5 rounded-(--radius-assistant-composer) border border-(--shell-line) bg-(--assistant-field-background) p-1.5 transition-colors focus-within:border-(--shell-field-hover)"
      >
        {!!model.files.length && (
          <div className="flex flex-wrap gap-1.5 px-1 pt-1">
            {model.files.map((file, index) => (
              <FileChip
                key={`${file.name}-${file.size}`}
                name={file.name}
                onRemove={() => model.removeFile(index)}
              />
            ))}
          </div>
        )}
        <div className="flex min-h-8 items-center px-2">
          <WorkspaceTextarea
            plain
            ref={input}
            rows={1}
            maxLength={8000}
            aria-label="询问招财 AI"
            value={model.prompt}
            onChange={(event: ChangeEvent<HTMLTextAreaElement>) => model.setPrompt(event.target.value)}
            placeholder="问问待报价询价或客户跟进…"
            className="min-h-8 max-h-(--size-assistant-textarea-max) min-w-0 flex-1 resize-none bg-transparent py-1.5 text-xs text-(--shell-ink) outline-none placeholder:text-(--shell-ink-soft)"
            onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
              if (matchShortcut(event, composerBindings, { allowEditable: true }) === 'submit') {
                event.preventDefault();
                model.reply();
              }
            }}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <WorkspaceFileInput
            ref={picker}
            tabIndex={-1}
            aria-label="选择本地附件"
            onFiles={model.addFiles}
          />
          <WorkspaceAction
            type="button"
            aria-label="附加文件"
            title="仅记录文件名，不上传内容"
            onClick={() => picker.current?.click()}
            className={`${ROUND} text-(--shell-ink-icon) hover:bg-(--shell-tint)`}
          >
            <Plus className="size-4" />
          </WorkspaceAction>
          <span className="min-w-0 flex-1 truncate text-xs text-(--shell-ink-soft)" role="status">
            {model.dictating ? '模拟语音输入中…' : '本地模拟'}
          </span>
          <WorkspaceAction
            type="button"
            aria-label={model.dictating ? '停止模拟语音输入' : '模拟语音输入'}
            aria-pressed={model.dictating}
            onClick={model.simulateDictation}
            className={cn(
              ROUND,
              model.dictating
                ? 'bg-(--assistant-mark) text-(--assistant-mark-foreground)'
                : 'text-(--shell-ink) ring-1 ring-(--shell-line) hover:bg-(--shell-tint)',
            )}
          >
            <Mic className="size-4" />
          </WorkspaceAction>
          {model.busy ? (
            <WorkspaceAction
              type="button"
              aria-label="停止生成"
              onClick={model.stop}
              className={`${ROUND} bg-(--assistant-send-bg) text-(--assistant-send-foreground)`}
            >
              <Square className="size-3.5" fill="currentColor" />
            </WorkspaceAction>
          ) : (
            <WorkspaceAction
              type="submit"
              aria-label="提交问题"
              disabled={!ready}
              className={cn(
                ROUND,
                ready
                  ? 'bg-(--assistant-send-bg) text-(--assistant-send-foreground)'
                  : 'bg-(--assistant-send-disabled) text-(--assistant-send-disabled-foreground)',
              )}
            >
              <ArrowUp className="size-4" />
            </WorkspaceAction>
          )}
        </div>
      </form>
    </div>
  );
}
