import { useRef, useState, type ReactNode } from 'react';
import { CalendarClock, Pencil, RefreshCw, Send, X } from 'lucide-react';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { DateGroupHeader, DateTimeText } from '@/components/common/datetime';
import { Modal } from '@/components/common/Modal';
import { ScheduleSendDialog } from '@/components/common/ScheduleSendDialog';
import { WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { WorkspaceSplitMain } from '@/components/common/WorkspaceSplit';
import { EmptyTrayIllustration } from '@/components/list';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { parseDateTime, useDateTimeState } from '@/lib/datetime';
import type { ScheduledMailItem } from '@/services/mail-scheduled';
import { MailListRow } from './MailListRow';
import { MailLoading, MailState, folderEmptyCopy } from './live-mail-workspace-shared';
import type { useScheduledMail } from './useScheduledMail';

const actions = {
  reschedule: { label: '修改发送时间', icon: CalendarClock },
  edit: { label: '取消并编辑', icon: Pencil },
  cancel: { label: '取消定时发送', icon: X },
  sendNow: { label: '立即发送', icon: Send },
};
export type ScheduleAction = keyof typeof actions;
const choices = Object.keys(actions) as ScheduleAction[];
type Selection = { item: ScheduledMailItem; action?: ScheduleAction };

export function ScheduledMailList({ mailbox, state, query, heading, toolbar, change }: {
  mailbox: string;
  state: ReturnType<typeof useScheduledMail>;
  query: string;
  heading: ReactNode;
  toolbar: ReactNode;
  change: (item: ScheduledMailItem, action: ScheduleAction, at?: string) => Promise<void>;
}) {
  const { prefs } = useDateTimeState();
  const [selection, setSelection] = useState<Selection>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const { folder, byKey } = state;
  if (!folder) return null;
  const editable = (item: ScheduledMailItem) => byKey.get(item.requestKey)?.accountId === mailbox;
  const search = query.trim().toLowerCase();
  const groups = new Map<string, ScheduledMailItem[]>();
  for (const item of folder.data ?? []) {
    if (search && ![item.subject, ...item.to].some(value => value.toLowerCase().includes(search))) continue;
    const key = parseDateTime(item.scheduledAt, prefs)?.dateKey ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  function select(next?: Selection) {
    if (submitting.current) return;
    setError('');
    setSelection(next);
  }
  const item = selection?.item;
  const action = selection?.action;
  async function apply(at?: number) {
    if (!item || !action || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await change(item, action, at === undefined ? undefined : new Date(at).toISOString());
      setSelection(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作未确认，请刷新后查看。');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  const refresh = () => { void folder.refetch(); state.refresh(); };
  return (
    <WorkspaceSplitMain className="mx-main" aria-label="定时发送">
      <header className="mx-toolbar workspace-split-toolbar">
        <div className="mx-heading">
          {heading}
          <h1>定时发送</h1>
          <div className="mx-toolbar-sync">
            <ActionTooltip label="刷新定时邮件" trigger={
              <Button type="button" variant="ghost" size="icon-sm" aria-label="刷新定时邮件"
                disabled={folder.isFetching} onClick={refresh}>
                {folder.isFetching ? <Spinner aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              </Button>
            } />
          </div>
          <div className="mx-toolbar-actions">{toolbar}</div>
        </div>
      </header>
      <div className="mx-scroll workspace-split-scroll workspace-row-list mx-message-list workspace-pane-inset">
        {folder.isPending && !folder.isPaused && <MailLoading fillList grouped />}
        {(folder.isError || folder.isPaused) && (
          <MailState title={folder.data ? '刷新失败，以下为上次查询结果' : '暂时无法读取定时邮件'}
            action={<Button type="button" variant="outline" onClick={refresh}>重试</Button>} />
        )}
        {folder.isSuccess && !folder.isPaused && !groups.size && (
          <MailState centered isSearchResult={Boolean(search)} media={<EmptyTrayIllustration />}
            {...(search ? { title: '没有匹配的定时邮件' } : folderEmptyCopy.定时发送)} />
        )}
        {[...groups].map(([key, rows], index) => (
          <div className="mx-group" data-mail-following-group={index > 0 || undefined} key={key}>
            <DateGroupHeader value={key} />
            <div className="mx-group-rows">
              {rows.map(row => {
                const recipient = row.to.join('、') || '未显示收件人';
                return (
                  <MailListRow key={row.jobId} readOnly unread={false} count={1}
                    message={{ id: row.jobId, name: row.subject || '（无主题）', from: '我 → ' + recipient, folder: '定时发送' }}
                    direction={{ kind: 'outgoing', counterpart: recipient }} scheduledAt={row.scheduledAt}
                    hasAttachments={row.fileCount > 0} onOpen={() => select({ item: row })} onAction={() => {}}
                    contextActions={choices.map(choice => (
                      <WorkspaceMenuItem key={choice} {...actions[choice]} rowId={choice}
                        disabled={choice === 'edit' && !editable(row)}
                        onClick={() => select({ item: row, action: choice })} />
                    ))}
                  />
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {item && (action === 'reschedule' ? (
        <ScheduleSendDialog open onOpenChange={open => { if (!open) select(); }}
          title="修改发送时间" confirmLabel="保存" busy={busy} error={error}
          initialAt={Date.parse(item.scheduledAt)} onSchedule={at => void apply(at)} />
      ) : (
        <Modal title={action ? actions[action].label : '定时发送'} close={() => select()}
          dismissDisabled={busy} footer={
            <DialogFooter className="flex-wrap">
              {action ? <>
                <Button type="button" variant="outline" disabled={busy} onClick={() => select({ item })}>返回</Button>
                <Button type="button" disabled={busy} onClick={() => void apply()}>
                  {busy && <Spinner aria-hidden="true" />}确认{actions[action].label}
                </Button>
              </> : choices.map(choice => (
                <Button type="button" variant={choice === 'sendNow' ? 'default' : 'outline'}
                  key={choice} disabled={choice === 'edit' && !editable(item)}
                  onClick={() => select({ item, action: choice })}>{actions[choice].label}</Button>
              ))}
            </DialogFooter>
          }>
          <div className="grid gap-2 text-sm wrap-anywhere">
            <p className="font-medium">{item.subject || '（无主题）'}</p>
            <p>收件人 · {item.to.join('、') || '未显示收件人'}</p>
            {item.fileCount > 0 && <p>附件 · {item.fileCount} 个</p>}
            <p>发送时间 · <DateTimeText value={item.scheduledAt} mode="detail" /></p>
            {action === 'sendNow' ? <p>确认后将立即提交发送，原预约不再执行。</p>
              : action === 'edit' ? <p>确认后取消原预约并打开本机草稿。修改后需要重新安排发送。</p>
              : !editable(item) ? <p className="text-muted-foreground">原稿仅保存在预约设备上，请回到原设备编辑。</p>
              : action === 'cancel' && <p>取消后邮件将恢复为本机草稿。</p>}
            {error && <p role="alert" className="text-destructive">{error}</p>}
          </div>
        </Modal>
      ))}
    </WorkspaceSplitMain>
  );
}
