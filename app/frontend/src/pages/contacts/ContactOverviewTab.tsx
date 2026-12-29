import { Spinner } from '@/components/ui/spinner';
import { useState } from 'react';
import { ChevronRight, Mail, StickyNote, UsersRound } from 'lucide-react';
import { Frame, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Badge } from '@/components/reui/badge';
import { WorkspaceNavigationCount } from '@/components/common/WorkspaceNavigation';
import { Checkbox } from '@/components/ui/checkbox';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { ContactMethods } from '@/features/records/ContactMethods';
import { ContactSection } from '@/features/records/ContactSection';
import { ContactThreads } from '@/features/records/ContactThreads';
import type { CrmBackendMode } from '@/services/crm';
import { getCrmChannelMeta } from '@/features/crm/crm-channels';
import type { CrmRecord } from '@/services/crm-browser-store';
import { contactDetailPath, mailThreadPath, workspacePaths } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import { notify } from '@/components/common/notifications';
import type { CrmCommunicationItemDto, CrmTaskDto } from '@/generated/api/types.gen';

export interface ContactOverviewTabProps {
  pane: 'both' | 'profile' | 'activity';
  record: CrmRecord;
  primaryEmail?: string;
  mode: CrmBackendMode;
  canChat: boolean;
  companyContacts: CrmRecord[];
  pendingTaskCount?: number;
  recentTasks: CrmTaskDto[];
  recentCommunications: CrmCommunicationItemDto[];
  ownerLabel: string;
  onToggleTask: (task: CrmTaskDto) => void;
  onSaveNote: (nextNote: string, original: CrmRecord) => Promise<void>;
  onSwitchTab: (tab: 'overview' | 'mail' | 'files' | 'tasks' | 'newTask') => void;
}

export function ContactOverviewTab({
  pane,
  record,
  primaryEmail,
  mode,
  canChat,
  companyContacts,
  recentTasks,
  pendingTaskCount = recentTasks.length,
  recentCommunications,
  ownerLabel,
  onToggleTask,
  onSaveNote,
  onSwitchTab,
}: ContactOverviewTabProps) {
  const [editingNote, setEditingNote] = useState<CrmRecord | null>(null);
  const [noteExpanded, setNoteExpanded] = useState(false);
  const [noteDraft, setNoteDraft] = useState(record.note ?? '');
  const [savingNote, setSavingNote] = useState(false);
  const [commFilter, setCommFilter] = useState<string>('all');

  const isContact = record.type === 'contact';
  const channelProfile = isContact && record.isChannelProfile === true;
  const live = mode === 'live';
  const readOnly = !live && mode !== 'example';
  const hasDetails =
    !channelProfile ||
    Boolean(
      record.company ||
      record.regionLabel ||
      record.lastContactAt ||
      record.lastContact ||
      record.createdAt ||
      record.updatedAt,
    );
  const companyId = record.companyId;
  const commChannels = Array.from(new Set(recentCommunications.map((c) => c.channel)));
  const activeChannel = commChannels.includes(commFilter) ? commFilter : 'all';
  const visibleComms = recentCommunications.filter(
    (c) => activeChannel === 'all' || c.channel === activeChannel,
  );

  async function commitNote() {
    if (!editingNote || savingNote) return;
    setSavingNote(true);
    try {
      await onSaveNote(noteDraft.trim(), editingNote);
      setEditingNote(null);
    } catch (error) {
      const changed =
        (error as { status?: number } | null)?.status === 409 ||
        (error instanceof Error && error.message === 'contact_changed');
      notify.error({
        title: changed ? '备注已在其他窗口更新，请保留草稿后重新编辑' : '保存备注失败，请重试',
      });
    } finally {
      setSavingNote(false);
    }
  }

  function openChat(id?: string) {
    navigateTo(
      id ? workspacePaths.chat + '?conversation=' + encodeURIComponent(id) : workspacePaths.chat,
    );
  }

  return (
    <div
      className={
        pane === 'both'
          ? 'grid min-w-0 grid-cols-[minmax(18rem,1fr)_minmax(0,1.9fr)] gap-4'
          : 'min-w-0'
      }
    >
      <section
        className={pane === 'activity' ? 'hidden' : 'flex min-w-0 flex-col gap-4'}
        aria-label={isContact ? '联系人资料' : '公司资料'}
      >
        {isContact && (
          <ContactMethods
            detailed
            record={record}
            live={live}
            canChat={canChat}
            readOnly={readOnly}
          />
        )}
        {hasDetails && (
          <ContactSection title={isContact ? '客户资料' : '公司资料'} detailed>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-4 gap-y-3 text-(length:--font-size-ui) wrap-anywhere">
              {!isContact && (
                <>
                  <dt className="text-muted-foreground">联系方式</dt>
                  <dd>{record.contact || '未填写'}</dd>
                </>
              )}
              {isContact && record.company && (
                <>
                  <dt className="text-muted-foreground">所属公司</dt>
                  <dd>
                    {companyId ? (
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto max-w-full justify-start p-0 text-left whitespace-normal"
                        onClick={() =>
                          navigateTo(contactDetailPath(companyId, 'overview', 'company'))
                        }
                      >
                        {record.company}
                        <ChevronRight className="size-3.5" aria-hidden="true" />
                      </Button>
                    ) : (
                      record.company
                    )}
                  </dd>
                </>
              )}
              {record.regionLabel && (
                <>
                  <dt className="text-muted-foreground">地区</dt>
                  <dd>{record.regionLabel}</dd>
                </>
              )}
              {!channelProfile && (
                <>
                  <dt className="text-muted-foreground">客户状态</dt>
                  <dd>
                    {record.status ? (
                      <Badge
                        size="sm"
                        variant="secondary"
                        className="max-w-full"
                        title={record.status}
                      >
                        <span className="truncate">{record.status}</span>
                      </Badge>
                    ) : (
                      '未设置'
                    )}
                  </dd>
                  <dt className="text-muted-foreground">客户来源</dt>
                  <dd>{record.channel || '未设置'}</dd>
                  <dt className="text-muted-foreground">负责人</dt>
                  <dd className="flex min-w-0 items-center gap-1.5">
                    {record.owner && (
                      <ContactAvatar identity={record.owner} displayName={ownerLabel} size="sm" />
                    )}
                    <span className="min-w-0">{ownerLabel}</span>
                  </dd>
                </>
              )}
              {channelProfile && (record.lastContactAt || record.lastContact) && (
                <>
                  <dt className="text-muted-foreground">上次沟通</dt>
                  <dd>
                    <DateTimeText
                      value={record.lastContactAt || record.lastContact}
                      mode="detail"
                    />
                  </dd>
                </>
              )}
              {record.createdAt && (
                <>
                  <dt className="text-muted-foreground">创建时间</dt>
                  <dd>
                    <DateTimeText value={record.createdAt} mode="date" fallback="—" />
                  </dd>
                </>
              )}
              {record.updatedAt && (
                <>
                  <dt className="text-muted-foreground">更新时间</dt>
                  <dd>
                    <DateTimeText value={record.updatedAt} mode="date" fallback="—" />
                  </dd>
                </>
              )}
              {!channelProfile && (
                <>
                  <dt className="text-muted-foreground">客户编号</dt>
                  <dd className="font-mono text-xs">{record.externalRef || record.id}</dd>
                </>
              )}
            </dl>
          </ContactSection>
        )}
        <Frame spacing="sm">
          <FrameHeader className="min-h-(--size-workspace-toolbar-compact) justify-center py-1">
            <FrameTitle>备注</FrameTitle>
          </FrameHeader>
          <FramePanel>
            <div className="min-w-0">
              {editingNote ? (
                <div className="flex flex-col gap-2">
                  <WorkspaceTextarea
                    aria-label={isContact ? '联系人备注' : '公司备注'}
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    placeholder="填写备注…"
                    rows={3}
                    maxLength={2000}
                    disabled={savingNote}
                  />
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={savingNote}
                      onClick={() => {
                        setNoteDraft(record.note ?? '');
                        setEditingNote(null);
                      }}
                    >
                      取消
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={savingNote}
                      onClick={() => void commitNote()}
                    >
                      {savingNote ? (
                        <>
                          <Spinner aria-hidden="true" />
                          保存中…
                        </>
                      ) : (
                        '保存备注'
                      )}
                    </Button>
                  </div>
                </div>
              ) : record.note?.trim() ? (
                <div className="flex items-start gap-2 text-(length:--font-size-ui)">
                  <StickyNote className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <WorkspaceAction
                    aria-expanded={noteExpanded}
                    className={`min-w-0 flex-1 justify-start text-left wrap-anywhere ${
                      noteExpanded ? 'whitespace-pre-wrap' : 'line-clamp-2'
                    }`}
                    onClick={() => setNoteExpanded((prev) => !prev)}
                  >
                    {record.note}
                  </WorkspaceAction>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setNoteDraft(record.note ?? '');
                      setEditingNote(record);
                    }}
                  >
                    编辑
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground"
                  onClick={() => {
                    setNoteDraft('');
                    setEditingNote(record);
                  }}
                >
                  <StickyNote className="size-3.5" />
                  添加备注
                </Button>
              )}
            </div>
          </FramePanel>
        </Frame>
      </section>

      <div className={pane === 'profile' ? 'hidden' : 'flex min-w-0 flex-col gap-4'}>
        <Frame spacing="sm">
          <FrameHeader className="min-h-(--size-workspace-toolbar-compact) flex-row items-center justify-between gap-2 py-1">
            <FrameTitle className="flex items-center gap-1.5">
              待办任务
              {pendingTaskCount > 0 && (
                <WorkspaceNavigationCount>{pendingTaskCount}</WorkspaceNavigationCount>
              )}
            </FrameTitle>
            <Button type="button" variant="ghost" size="sm" onClick={() => onSwitchTab('tasks')}>
              全部任务
            </Button>
          </FrameHeader>
          <FramePanel className="flex flex-col gap-2">
            {recentTasks.length === 0 ? (
              <div className="flex items-center justify-between text-sm text-muted-foreground">
                <span>暂无待办任务</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onSwitchTab('newTask')}
                >
                  新建任务
                </Button>
              </div>
            ) : (
              recentTasks.map((task) => (
                <div key={task.id} className="flex min-w-0 items-center justify-between gap-3">
                  <label className="flex min-w-0 flex-1 items-center gap-2.5">
                    <Checkbox
                      checked={Boolean(task.completedAt)}
                      onCheckedChange={() => onToggleTask(task)}
                    />
                    <span
                      className={`truncate text-sm ${
                        task.completedAt ? 'line-through text-muted-foreground' : ''
                      }`}
                    >
                      {task.title}
                    </span>
                  </label>
                  {task.dueAt && (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      <DateTimeText value={task.dueAt} mode="compact" />
                    </span>
                  )}
                </div>
              ))
            )}
          </FramePanel>
        </Frame>

        {isContact && !readOnly && (
          <ContactThreads
            detailed
            email={primaryEmail ?? ''}
            contactId={record.id}
            identities={record.identities}
            live={live}
            canChat={canChat}
          />
        )}
        {!isContact && (
          <Frame spacing="sm">
            <FrameHeader className="min-h-(--size-workspace-toolbar-compact) flex-row flex-wrap items-center justify-between gap-2 py-1">
              <FrameTitle>最近沟通</FrameTitle>
              {commChannels.length > 1 && (
                <SegmentedControl
                  label="筛选沟通渠道"
                  className="max-w-full"
                  items={[
                    { value: 'all', label: '全部' },
                    ...commChannels.map((ch) => ({ value: ch, label: getCrmChannelMeta(ch).name })),
                  ]}
                  active={activeChannel}
                  select={setCommFilter}
                />
              )}
            </FrameHeader>
            <FramePanel className="flex flex-col gap-2">
              {visibleComms.length === 0 ? (
                <p className="text-sm text-muted-foreground">暂无沟通记录</p>
              ) : (
                visibleComms.map((item) => {
                  const meta = getCrmChannelMeta(item.channel);
                  const Icon = meta.icon;
                  return (
                    <WorkspaceAction
                      key={item.id}
                      className="flex w-full items-start justify-between gap-3 rounded-lg border border-border/60 px-3 py-2 text-left"
                      onClick={() => {
                        if (item.targetType === 'mail_thread') {
                          navigateTo(mailThreadPath(item.targetId));
                        } else {
                          openChat(
                            item.targetType === 'chat_conversation' ? item.targetId : undefined,
                          );
                        }
                      }}
                    >
                      <div className="flex min-w-0 items-start gap-2.5">
                        <Icon
                          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {meta.name}
                            </span>
                            <span className="truncate text-sm font-medium">
                              {item.subjectOrTitle}
                            </span>
                          </div>
                          {item.snippet && (
                            <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                              {item.snippet}
                            </p>
                          )}
                        </div>
                      </div>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        <DateTimeText value={item.occurredAt} mode="compact" />
                      </span>
                    </WorkspaceAction>
                  );
                })
              )}
            </FramePanel>
            {commChannels.includes('email') && (
              <FrameFooter className="justify-end">
                <Button type="button" variant="ghost" size="sm" onClick={() => onSwitchTab('mail')}>
                  <Mail className="size-3.5" />
                  查看全部往来邮件
                </Button>
              </FrameFooter>
            )}
          </Frame>
        )}

        {companyContacts.length > 0 && (
          <Frame spacing="sm">
            <FrameHeader>
              <FrameTitle>
                <span className="inline-flex items-center gap-1.5">
                  <UsersRound className="size-4" aria-hidden="true" />
                  {record.type === 'company' ? '公司联系人' : '同公司联系人'}
                </span>
              </FrameTitle>
            </FrameHeader>
            <FramePanel className="flex flex-col gap-2">
              {companyContacts.map((peer) => (
                <WorkspaceAction
                  key={peer.id}
                  className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-2 text-left"
                  onClick={() => navigateTo(contactDetailPath(peer.id, 'overview', 'contact'))}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <ContactAvatar
                      identity={peer.id}
                      displayName={peer.name}
                      email={peer.contact}
                      size="sm"
                    />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{peer.name}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {peer.contact || '未填写联系方式'}
                      </p>
                    </div>
                  </div>
                  <ChevronRight
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </WorkspaceAction>
              ))}
            </FramePanel>
          </Frame>
        )}
      </div>
    </div>
  );
}
