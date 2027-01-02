import { useId, useRef } from 'react';
import { Braces } from 'lucide-react';
import { WorkspaceInput, WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { RoutineTrigger } from '@/generated/api/types.gen';

export function templatePaths(trigger: RoutineTrigger, outputs: string[]) {
  const event = {
    mail: ['name', 'senderEmail', 'subject', 'text'],
    chat: ['name', 'text', 'channel', 'conversationId'],
    schedule: ['date'],
    webhook: [],
    manual: [],
  }[trigger.kind];
  return [...new Set([...outputs, ...event])];
}

// Inside JSON, preserve string interpolation and quote a standalone placeholder.
function inString(prefix: string) {
  let quoted = false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === '\\') i++;
    else if (prefix[i] === '"') quoted = !quoted;
  }
  return quoted;
}

export function TemplateField({
  label,
  paths,
  value,
  onChange,
  placeholder,
  maxLength,
  rows,
  json = false,
}: {
  label: string;
  paths: string[];
  value?: string | null;
  onChange: (value: string) => void;
  placeholder: string;
  maxLength: number;
  rows?: number;
  json?: boolean;
}) {
  const id = useId();
  const field = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const text = value ?? '';
  function insert(path: string) {
    const input = field.current;
    if (!input) return;
    const start = input.selectionStart ?? text.length;
    const end = input.selectionEnd ?? start;
    const prefix = text.slice(0, start);
    const tag = '{{' + path + '}}';
    const next = json && !inString(prefix) ? JSON.stringify(tag) : tag;
    onChange(prefix + next + text.slice(end));
    requestAnimationFrame(() => {
      if (!input.isConnected) return;
      input.focus();
      input.setSelectionRange(start + next.length, start + next.length);
    });
  }
  const shared = {
    id,
    placeholder,
    maxLength,
    required: !json,
    value: text,
    ref: (element: HTMLInputElement | HTMLTextAreaElement | null) => {
      field.current = element;
    },
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      onChange(event.target.value),
  };
  return (
    <div className="grid min-w-0 gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id}>{label}</label>
        {!!paths.length && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button type="button" size="xs" variant="ghost" aria-label={label + '插入字段'} />
              }
            >
              <Braces />
              插入字段
            </DropdownMenuTrigger>
            <WorkspaceMenuContent align="end" aria-label={label + '可用字段'}>
              {paths.map((path) => (
                <WorkspaceMenuItem
                  key={path}
                  rowId={path}
                  onClick={() => insert(path)}
                  closeOnClick
                >
                  <span className="truncate" title={path}>
                    {path}
                  </span>
                </WorkspaceMenuItem>
              ))}
            </WorkspaceMenuContent>
          </DropdownMenu>
        )}
      </div>
      {rows ? (
        <WorkspaceTextarea
          {...shared}
          rows={rows}
          spellCheck={!json}
          className={json ? 'font-mono' : undefined}
        />
      ) : (
        <WorkspaceInput {...shared} />
      )}
      {text.length > maxLength && (
        <p className="text-xs text-destructive" role="alert">
          {label}超出长度限制
        </p>
      )}
    </div>
  );
}
