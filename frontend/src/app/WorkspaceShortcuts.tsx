import { Keyboard } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Kbd } from '@/components/ui/kbd';
import {
  ariaShortcut,
  workspaceBindings,
  workspaceShortcutColumns,
} from '@/lib/shortcuts/bindings';

interface ShortcutEntry {
  label: string;
  keys: readonly string[];
  hint?: string;
  aliases?: readonly (readonly string[])[];
}

interface ShortcutSection {
  section: string;
  entries: readonly ShortcutEntry[];
}

const keyLabels: Record<string, string> = {
  ArrowUp: '↑',
  ArrowDown: '↓',
  ContextMenu: '菜单键',
};

export interface WorkspaceShortcutsProps {
  className?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  readOnlyMail: boolean;
}

export function WorkspaceShortcuts({
  className,
  open,
  onOpenChange,
  readOnlyMail,
}: WorkspaceShortcutsProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className={className}
            title="快捷键"
            aria-label="快捷键"
            aria-keyshortcuts={ariaShortcut(workspaceBindings.help)}
          />
        }
      >
        <Keyboard className="size-4.5" aria-hidden="true" />
      </DialogTrigger>
      <DialogContent
        showCloseButton={false}
        className="max-h-[85svh] overflow-y-auto sm:max-w-xl"
        data-workspace-shortcuts=""
      >
        <DialogHeader>
          <DialogTitle>键盘快捷键</DialogTitle>
          <DialogDescription>
            Windows 版。邮件列表的单封操作需先让对应邮件行获得焦点。
            {readOnlyMail && '真实邮箱的详情快捷键，以当前邮件工具栏的提示为准。'}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-5 sm:grid-cols-2 sm:gap-6">
          {(workspaceShortcutColumns(readOnlyMail) as readonly (readonly ShortcutSection[])[]).map(
            (column) => (
              <div className="space-y-5" key={column[0].section}>
                {column.map(({ section, entries }) => (
                  <section key={section}>
                    <h3 className="mb-2 text-sm font-medium">{section}</h3>
                    <dl className="space-y-2">
                      {entries.map(({ label, keys, hint, aliases }) => (
                        <div key={label} className="flex items-center justify-between gap-2">
                          <dt className="text-sm text-muted-foreground">{label}</dt>
                          <dd className="flex shrink-0 gap-1">
                            {[hint ? [hint] : keys, ...(aliases ?? [])].map((chord, index) => (
                              <span key={chord.join('+')} className="flex items-center gap-1">
                                {index > 0 && <span className="text-muted-foreground">/</span>}
                                {chord.map((key) => (
                                  <Kbd key={key}>{keyLabels[key] ?? key}</Kbd>
                                ))}
                              </span>
                            ))}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                ))}
              </div>
            ),
          )}
        </div>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>关闭</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
