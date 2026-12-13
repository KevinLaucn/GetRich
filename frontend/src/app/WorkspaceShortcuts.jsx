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
import { WORKSPACE_SHORTCUT_COLUMNS } from '@/config/shortcuts';

export function WorkspaceShortcuts({ className }) {
  return (
    <Dialog>
      <DialogTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className={className}
            title="快捷键"
            aria-label="快捷键"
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
            Windows 版。邮件列表的单封操作需先让该邮件行获得焦点。
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-5 sm:grid-cols-2 sm:gap-6">
          {WORKSPACE_SHORTCUT_COLUMNS.map((column) => (
            <div className="space-y-5" key={column[0].section}>
              {column.map(({ section, entries }) => (
                <section key={section}>
                  <h3 className="mb-2 text-sm font-medium">{section}</h3>
                  <dl className="space-y-2">
                    {entries.map(({ label, keys }) => (
                      <div key={label} className="flex items-center justify-between gap-2">
                        <dt className="text-sm text-muted-foreground">{label}</dt>
                        <dd className="flex shrink-0 gap-1">
                          {keys.map((key) => (
                            <Kbd key={key}>{key}</Kbd>
                          ))}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ))}
            </div>
          ))}
        </div>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>关闭</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
