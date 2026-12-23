import { useState } from 'react';
import { Pencil, Plus, Unlink } from 'lucide-react';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { MailConversationIndicator } from './MailConversationIndicator';
import { MailConversationThreadList } from './MailConversationThreadList';
import type { MailConversationMeta, MailConversationThreadInfo } from '@/services/http-client';

export interface MailConversationPopoverProps {
  meta: MailConversationMeta;
  activeOriginalThreadId?: string | null;
  busy?: boolean;
  onSelectOriginalThread?: (threadId: string) => void;
  onReturnToFullConversation?: () => void;
  onOpenMergeDialog?: () => void;
  onUnlinkThread?: (threadId: string) => Promise<void> | void;
  onSplitConversation?: () => Promise<void> | void;
  onRenameConversation?: (customSubject: string | null) => Promise<void> | void;
}

export function MailConversationPopover({
  meta,
  activeOriginalThreadId,
  busy = false,
  onSelectOriginalThread,
  onReturnToFullConversation,
  onOpenMergeDialog,
  onUnlinkThread,
  onSplitConversation,
  onRenameConversation,
}: MailConversationPopoverProps) {
  const [open, setOpen] = useState(false);
  const [editingSubject, setEditingSubject] = useState(false);
  const [subjectDraft, setSubjectDraft] = useState('');
  const [confirmUnlink, setConfirmUnlink] = useState<MailConversationThreadInfo | null>(null);
  const [confirmSplit, setConfirmSplit] = useState(false);

  if (!meta.isMerged && meta.pendingLinkCount <= 0) {
    return null;
  }

  const handleStartRename = () => {
    setSubjectDraft(meta.customSubject ?? '');
    setEditingSubject(true);
  };

  const handleSaveRename = async () => {
    if (!onRenameConversation) return;
    const trimmed = subjectDraft.trim();
    await onRenameConversation(trimmed.length > 0 ? trimmed : null);
    setEditingSubject(false);
  };

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <MailConversationIndicator
              providerThreadCount={meta.providerThreadCount}
              pendingLinkCount={meta.pendingLinkCount}
              isMerged={meta.isMerged}
              activeOriginalThreadId={activeOriginalThreadId}
            />
          }
        />
        <PopoverContent align="end" side="bottom" className="w-80 sm:w-96 p-3.5">
          <PopoverHeader className="gap-1">
            <div className="flex items-center justify-between gap-2">
              <PopoverTitle className="text-sm font-medium">会话归并</PopoverTitle>
              {meta.conversationId && onRenameConversation && !editingSubject && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  disabled={busy}
                  onClick={handleStartRename}
                >
                  <Pencil className="size-3" aria-hidden="true" />
                  修改内部标题
                </Button>
              )}
            </div>
            <PopoverDescription className="text-xs">
              归并和这里的标题只在搞钱办内生效，不会更改 Gmail 主题。
            </PopoverDescription>
          </PopoverHeader>

          {editingSubject && (
            <div className="flex items-center gap-1.5 pt-1">
              <Input
                value={subjectDraft}
                onChange={(e) => setSubjectDraft(e.target.value)}
                placeholder="输入内部会话标题（留空恢复默认）"
                className="h-8 text-xs"
                maxLength={1024}
                disabled={busy}
              />
              <Button
                type="button"
                size="xs"
                disabled={busy}
                onClick={() => void handleSaveRename()}
              >
                保存
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => setEditingSubject(false)}
              >
                取消
              </Button>
            </div>
          )}

          <Separator />

          <MailConversationThreadList
            threads={meta.threads}
            activeOriginalThreadId={activeOriginalThreadId}
            disabled={busy}
            onSelectOriginalThread={(threadId) => {
              onSelectOriginalThread?.(threadId);
              setOpen(false);
            }}
            onReturnToFullConversation={
              onReturnToFullConversation
                ? () => {
                    onReturnToFullConversation();
                    setOpen(false);
                  }
                : undefined
            }
            onUnlinkThread={
              onUnlinkThread && meta.conversationId
                ? (thread) => setConfirmUnlink(thread)
                : undefined
            }
          />

          <Separator />

          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>共 {meta.messageCount} 封原始邮件</span>
            <div className="flex items-center gap-1.5">
              {meta.conversationId && meta.isMerged && onSplitConversation && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground hover:text-destructive"
                  disabled={busy}
                  onClick={() => setConfirmSplit(true)}
                >
                  <Unlink className="size-3" aria-hidden="true" />
                  拆分会话
                </Button>
              )}
              {onOpenMergeDialog && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => {
                    setOpen(false);
                    onOpenMergeDialog();
                  }}
                >
                  <Plus className="size-3" aria-hidden="true" />
                  关联线程
                </Button>
              )}
            </div>
          </div>
        </PopoverContent>
      </Popover>

      <AlertDialog
        open={Boolean(confirmUnlink)}
        onOpenChange={(nextOpen: boolean) => {
          if (!nextOpen) setConfirmUnlink(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>解除线程关联</AlertDialogTitle>
            <AlertDialogDescription>
              确定将「{confirmUnlink?.subject || '（无主题）'}」从当前内部会话中解除关联吗？此操作仅调整搞钱办的内部归并关系，不会删除任何原始邮件，也不会修改邮箱服务商中的线程结构。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={() => {
                const target = confirmUnlink;
                setConfirmUnlink(null);
                if (target) {
                  void onUnlinkThread?.(target.threadId);
                }
              }}
            >
              确认解除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmSplit} onOpenChange={setConfirmSplit}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>拆分内部会话</AlertDialogTitle>
            <AlertDialogDescription>
              确定拆分布局中的所有关联线程吗？拆分后各原始线程将恢复独立展示，不会删除任何原始邮件。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={() => {
                setConfirmSplit(false);
                void onSplitConversation?.();
              }}
            >
              确认拆分
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
