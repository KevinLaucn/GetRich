import { Spinner } from '@/components/ui/spinner';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link2 } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DialogFooter } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { searchMailConversations } from '@/services/integrations/mail';
import type { MailConversationSearchItem } from '@/services/http-client';

export interface MailConversationMergeDialogProps {
  open: boolean;
  accountId: string;
  baseTargetId: string;
  baseSubject?: string | null;
  busy?: boolean;
  onClose: () => void;
  onConfirmMerge: (targetIds: string[]) => Promise<void> | void;
}

export function MailConversationMergeDialog({
  open,
  accountId,
  baseTargetId,
  baseSubject,
  busy = false,
  onClose,
  onConfirmMerge,
}: MailConversationMergeDialogProps) {
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!open) {
      setSearch('');
      setDebouncedSearch('');
      setSelectedIds([]);
    }
  }, [open]);

  const query = useQuery({
    queryKey: ['mail', accountId, 'conversationSearch', baseTargetId, debouncedSearch],
    queryFn: ({ signal }) =>
      searchMailConversations(accountId, debouncedSearch, baseTargetId, 20, signal),
    enabled: open && Boolean(accountId),
  });

  if (!open) return null;

  const items: MailConversationSearchItem[] = query.data?.items ?? [];

  const toggleTarget = (targetId: string) => {
    setSelectedIds((prev) =>
      prev.includes(targetId) ? prev.filter((id) => id !== targetId) : [...prev, targetId],
    );
  };

  const handleConfirm = async () => {
    if (!selectedIds.length) return;
    await onConfirmMerge([baseTargetId, ...selectedIds]);
    onClose();
  };

  return (
    <Modal
      title="归并邮件会话"
      close={onClose}
      width="wide"
      dismissDisabled={busy}
      footer={
        <DialogFooter>
          <Button type="button" variant="outline" radius="lg" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            radius="lg"
            disabled={busy || selectedIds.length === 0}
            onClick={() => void handleConfirm()}
          >
            {busy ? <><Spinner aria-hidden="true" />正在归并…</> : `确认归并（已选 ${selectedIds.length} 项）`}
          </Button>
        </DialogFooter>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="rounded-lg border border-border/60 bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
          将所选线程或会话归并至当前会话：
          <span className="font-medium text-foreground">{baseSubject || '（无主题）'}</span>
          。仅影响搞钱办内部展示，不修改原始邮件。
        </div>
        <WorkspaceSearch
          expanded
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索同账号下的邮件标题、发件人或摘要…"
          aria-label="搜索可归并的邮件线程"
        />
        {query.isPending ? (
          <div className="flex flex-col gap-2 py-2">
            <Skeleton className="h-12 w-full rounded-lg" />
            <Skeleton className="h-12 w-full rounded-lg" />
            <Skeleton className="h-12 w-full rounded-lg" />
          </div>
        ) : query.isError ? (
          <p className="py-4 text-center text-xs text-destructive">
            加载可归并线程失败，请稍后重试。
          </p>
        ) : items.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted-foreground">
            未找到符合条件的其他邮件线程。
          </p>
        ) : (
          <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto" aria-label="可归并线程列表">
            {items.map((item) => {
              const checked = selectedIds.includes(item.targetId);
              const contactText = item.participants
                .map((p) => p.name || p.email)
                .filter(Boolean)
                .slice(0, 3)
                .join('、');
              return (
                <li key={item.targetId}>
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/60 p-2.5 transition-colors hover:bg-muted/40">
                    <Checkbox
                      checked={checked}
                      onCheckedChange={() => toggleTarget(item.targetId)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {item.subject || '（无主题）'}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {item.messageCount} 封
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        {contactText && <span className="truncate">{contactText}</span>}
                        {item.lastActivityAt && (
                          <DateTimeText value={item.lastActivityAt * 1000} mode="compact" />
                        )}
                        {item.isMerged && (
                          <span className="inline-flex items-center gap-1 text-foreground">
                            <Link2 className="size-3" aria-hidden="true" />
                            已归并会话
                          </span>
                        )}
                      </div>
                    </div>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
