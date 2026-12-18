import { useState } from 'react';
import { ContactAvatar } from '@/components/common/ChatAvatar';
import { QuickTaskDialog, type QuickTaskDraft } from '@/components/common/QuickTaskDialog';
import { createTaskWithFeedback } from '@/services/tasks';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Sheet,
  SheetContent,
  SheetClose,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetFooter,
} from '@/components/ui/sheet';
import { Badge } from '@/components/reui/badge';
import { XIcon, PencilIcon, SquareCheckBig } from 'lucide-react';
import type { CrmRecord } from './crm-browser-store';

export type ContactDetailFact = [string, string | number | null | undefined];

export interface ContactDetailSheetProps {
  contact?: CrmRecord | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEdit: (contact: CrmRecord) => void;
  facts?: ContactDetailFact[];
}

export function ContactDetailSheet({
  contact,
  open,
  onOpenChange,
  onEdit,
  facts = [],
}: ContactDetailSheetProps) {
  const [taskDraft, setTaskDraft] = useState<QuickTaskDraft | null>(null);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showCloseButton={false}
        tabIndex={-1}
        className="inset-y-4 right-4 left-auto h-[calc(100svh-2rem)] w-[min(26rem,calc(100vw-2rem))] max-w-none gap-0 overflow-hidden p-0 outline-none"
      >
        {contact && (
          <>
            <SheetHeader className="shrink-0 gap-3 border-b px-4 pt-4 pb-3">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <ContactAvatar
                    identity={contact.id}
                    displayName={contact.name}
                    email={contact.contact}
                    size="lg"
                    className="shrink-0"
                  />
                  <div className="min-w-0">
                    <SheetTitle className="truncate text-sm">{contact.name}</SheetTitle>
                    <SheetDescription className="truncate text-xs">
                      {contact.company || contact.contact || '客户资料'}
                    </SheetDescription>
                  </div>
                </div>
                <SheetClose
                  render={<Button variant="ghost" size="icon-sm" aria-label="关闭客户详情" />}
                >
                  <XIcon aria-hidden="true" />
                </SheetClose>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">{contact.status}</Badge>
                {contact.level && <Badge variant="outline">{contact.level}</Badge>}
              </div>
            </SheetHeader>
            <div className="min-h-0 flex-1">
              <ScrollArea className="h-full">
                <div className="flex flex-col gap-4 p-4">
                  <dl className="flex flex-col gap-3">
                    {facts.map(([label, value]) => (
                      <div key={label} className="flex items-start justify-between gap-4 text-sm">
                        <dt className="min-w-0 text-muted-foreground">{label}</dt>
                        <dd className="min-w-0 text-right break-words">{value ?? '—'}</dd>
                      </div>
                    ))}
                  </dl>
                  <section className="flex flex-col gap-2">
                    <h3 className="text-sm font-medium">备注</h3>
                    <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                      {contact.note || '暂无备注'}
                    </p>
                  </section>
                </div>
              </ScrollArea>
            </div>
            <SheetFooter className="shrink-0 border-t px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => onEdit(contact)}>
                  <PencilIcon aria-hidden="true" />
                  编辑资料
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    setTaskDraft({
                      title: `跟进客户：${contact.name}`,
                      originType: 'customer',
                      customerLabel: contact.name,
                      links: [
                        {
                          entityType: 'customer',
                          entityRef: contact.id,
                          sourceAccountRef: contact.crmSource || 'browser',
                          label: contact.name,
                          subtitle:
                            (typeof contact.company === 'string' && contact.company) ||
                            (typeof contact.email === 'string' && contact.email) ||
                            undefined,
                        },
                      ],
                    })
                  }
                >
                  <SquareCheckBig aria-hidden="true" />
                  添加待办
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {contact.crmSource === 'browser' ? '客户资料仅保存在当前浏览器' : '示例客户'}
              </p>
            </SheetFooter>
          </>
        )}
      </SheetContent>
      <QuickTaskDialog
        open={Boolean(taskDraft)}
        onOpenChange={(open) => {
          if (!open) setTaskDraft(null);
        }}
        draft={taskDraft}
        onSubmit={async (payload) => {
          await createTaskWithFeedback(payload);
        }}
      />
    </Sheet>
  );
}
