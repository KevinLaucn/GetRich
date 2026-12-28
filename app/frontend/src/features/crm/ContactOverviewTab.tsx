import { Spinner } from '@/components/ui/spinner';
import { useState } from 'react';
import {
  ChevronRight,
  ContactRound,
  Copy,
  ExternalLink,
  Mail,
  Building2,
  Settings2,
  StickyNote,
  UsersRound,
} from 'lucide-react';
import {
  Frame,
  FrameFooter,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { Badge } from '@/components/reui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { getCrmChannelMeta } from './crm-channels';
import type { CrmRecord } from './crm-browser-store';
import { contactDetailPath, mailThreadPath, workspacePaths } from '@/config/page-paths';
import { navigateTo } from '@/lib/browser-navigation';
import { notify } from '@/components/common/notifications';
import type {
  CrmCommunicationItemDto,
  CrmTaskDto,
} from '@/generated/api/types.gen';

export interface ContactOverviewTabProps {
  record: CrmRecord;
  companyContacts: CrmRecord[];
  recentTasks: CrmTaskDto[];
  recentCommunications: CrmCommunicationItemDto[];
  ownerLabel: string;
  onToggleTask: (task: CrmTaskDto) => void;
  onSaveNote: (nextNote: string) => Promise<void>;
  onOpenIdentityManager: () => void;
  onSwitchTab: (tab: 'overview' | 'mail' | 'files' | 'tasks') => void;
}

export function ContactOverviewTab({
  record,
  companyContacts,
  recentTasks,
  recentCommunications,
  ownerLabel,
  onToggleTask,
  onSaveNote,
  onOpenIdentityManager,
  onSwitchTab,
}: ContactOverviewTabProps) {
  const [editingNote, setEditingNote] = useState(false);
  const [noteExpanded, setNoteExpanded] = useState(false);
  const [noteDraft, setNoteDraft] = useState(record.note ?? '');
  const [savingNote, setSavingNote] = useState(false);
  const [commFilter, setCommFilter] = useState<string>('all');

  const identities = (record.identities ?? []).filter((identity) => identity.linkSource !== 'derived');
  const primaryContact =
    identities.find((identity) => identity.isPrimary)?.externalValue || record.contact ||
    identities[0]?.externalValue;
  const isContact = record.type === 'contact';
  const companyId = record.companyId;
  const commChannels = Array.from(new Set(recentCommunications.map((c) => c.channel)));
  const activeChannel = commChannels.includes(commFilter) ? commFilter : 'all';
  const visibleComms = recentCommunications.filter(
    (c) => activeChannel === 'all' || c.channel === activeChannel,
  );

  async function commitNote() {
    setSavingNote(true);
    try {
      await onSaveNote(noteDraft.trim());
      setEditingNote(false);
    } catch {
      notify.error({ title: '保存备注失败，请重试' });
    } finally {
      setSavingNote(false);
    }
  }

  async function copyValue(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      notify.success({ title: '已复制联系方式' });
    } catch {
      notify.error({ title: '复制失败' });
    }
  }

  function openChat(id?: string) {
    navigateTo(id ? workspacePaths.chat + '?conversation=' + encodeURIComponent(id) : workspacePaths.chat);
  }

  function openChannelTarget(channel: string, externalValue: string) {
    if (channel === 'email') {
      navigateTo(`${workspacePaths.mail}?to=${encodeURIComponent(externalValue)}`);
    } else {
      const unique = identities.filter((item) => item.channel === channel).length === 1;
      const chat = unique && recentCommunications.find((item) =>
        item.channel === channel && item.targetType === 'chat_conversation');
      openChat(chat ? chat.targetId : undefined);
    }
  }

  return (
    <div className="grid min-w-0 grid-cols-1 gap-4 @2xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <section className="flex min-w-0 flex-col gap-4" aria-label={isContact ? '联系人资料' : '公司资料'}>
        <Frame spacing="sm" stacked>
          <FrameHeader>
            <FrameTitle className="flex items-center gap-2">
              {isContact ? (
                <ContactRound className="size-4" aria-hidden="true" />
              ) : (
                <Building2 className="size-4" aria-hidden="true" />
              )}
              {isContact ? '联系人资料' : '公司资料'}
            </FrameTitle>
          </FrameHeader>
          <FramePanel>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-4 gap-y-3 text-(length:--font-size-ui) wrap-anywhere">
              <dt className="text-muted-foreground">联系方式</dt>
              <dd>{primaryContact || '未填写'}</dd>
              {record.contact && record.contact !== primaryContact && (
                <>
                  <dt className="text-muted-foreground">其他联系</dt>
                  <dd>{record.contact}</dd>
                </>
              )}
              {isContact && (
                <>
                  <dt className="text-muted-foreground">所属公司</dt>
                  <dd>
                    {companyId && record.company ? (
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto max-w-full justify-start p-0 text-left whitespace-normal"
                        onClick={() => navigateTo(contactDetailPath(companyId, 'overview', 'company'))}
                      >
                        {record.company}
                        <ChevronRight className="size-3.5" aria-hidden="true" />
                      </Button>
                    ) : (record.company || '未关联')}
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">地区</dt>
              <dd>{record.regionLabel || '未填写'}</dd>
              <dt className="text-muted-foreground">客户状态</dt>
              <dd>{record.status || '未设置'}</dd>
              <dt className="text-muted-foreground">客户来源</dt>
              <dd>{record.channel || '未设置'}</dd>
              <dt className="text-muted-foreground">负责人</dt>
              <dd>{ownerLabel}</dd>
              <dt className="text-muted-foreground">上次沟通</dt>
              <dd>
                {record.lastContactAt || record.lastContact ? (
                  <DateTimeText
                    value={record.lastContactAt || record.lastContact}
                    mode="detail"
                    fallback="—"
                  />
                ) : (
                  '—'
                )}
              </dd>
              {record.createdAt && (
                <>
                  <dt className="text-muted-foreground">创建时间</dt>
                  <dd><DateTimeText value={record.createdAt} mode="date" fallback="—" /></dd>
                </>
              )}
              {record.updatedAt && (
                <>
                  <dt className="text-muted-foreground">更新时间</dt>
                  <dd><DateTimeText value={record.updatedAt} mode="date" fallback="—" /></dd>
                </>
              )}
              <dt className="text-muted-foreground">客户编号</dt>
              <dd className="font-mono text-xs">{record.externalRef || record.id}</dd>
            </dl>
          </FramePanel>
          <FramePanel>
            <div className="min-w-0">
              {editingNote ? (
                <div className="flex flex-col gap-2">
                  <WorkspaceTextarea
                    aria-label="客户备注"
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    placeholder="填写客户备注…"
                    rows={3}
                    maxLength={2000}
                  />
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setNoteDraft(record.note ?? '');
                        setEditingNote(false);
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
                      {savingNote ? <><Spinner aria-hidden="true" />保存中…</> : '保存备注'}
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
                      setEditingNote(true);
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
                    setEditingNote(true);
                  }}
                >
                  <StickyNote className="size-3.5" />
                  添加备注
                </Button>
              )}
            </div>
          </FramePanel>
        </Frame>

        {isContact && (
          <Frame spacing="sm">
            <FrameHeader className="flex-row items-center justify-between gap-2">
              <FrameTitle>渠道账号</FrameTitle>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onOpenIdentityManager}
              >
                <Settings2 className="size-3.5" />
                管理
              </Button>
            </FrameHeader>
            <FramePanel className="flex flex-col divide-y divide-(--color-divider)">
              {identities.length === 0 ? (
                <p className="text-sm text-muted-foreground">暂未关联渠道账号</p>
              ) : (
                identities.map((ident) => {
                  const meta = getCrmChannelMeta(ident.channel);
                  const Icon = meta.icon;
                  return (
                    <div
                      key={ident.id}
                      className="flex items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs text-muted-foreground">{meta.name}</span>
                            {ident.isPrimary && (
                              <Badge variant="primary-light" size="sm">
                                主联系
                              </Badge>
                            )}
                          </div>
                          <p className="text-sm font-medium wrap-anywhere">
                            {ident.identityScope && ident.displayName ? ident.displayName : ident.externalValue}
                          </p>
                          {!ident.identityScope && ident.displayName && ident.displayName !== ident.externalValue && ident.displayName !== record.name && (
                            <p className="text-xs text-muted-foreground wrap-anywhere">{ident.displayName}</p>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <ActionTooltip
                          label="复制"
                          trigger={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`复制 ${ident.externalValue}`}
                              onClick={() => copyValue(ident.externalValue)}
                            >
                              <Copy className="size-3.5" />
                            </Button>
                          }
                        />
                        <ActionTooltip
                          label={ident.channel === 'email' ? '前往写信' : '前往聊天'}
                          trigger={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`打开 ${meta.name}`}
                              onClick={() => openChannelTarget(ident.channel, ident.externalValue)}
                            >
                              <ExternalLink className="size-3.5" />
                            </Button>
                          }
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </FramePanel>
          </Frame>
        )}
      </section>

      <div className="flex flex-col gap-4 min-w-0">
        <Frame spacing="sm">
          <FrameHeader className="flex-row items-center justify-between gap-2">
            <FrameTitle>待办任务</FrameTitle>
            <Button type="button" variant="ghost" size="sm" onClick={() => onSwitchTab('tasks')}>
              全部任务
            </Button>
          </FrameHeader>
          <FramePanel className="flex flex-col gap-2">
            {recentTasks.length === 0 ? (
              <div className="flex items-center justify-between text-sm text-muted-foreground">
                <span>暂无待办任务</span>
                <Button type="button" variant="outline" size="sm" onClick={() => onSwitchTab('tasks')}>
                  新建任务
                </Button>
              </div>
            ) : (
              recentTasks.map((task) => (
                <div
                  key={task.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2"
                >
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

        <Frame spacing="sm">
          <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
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
                        openChat(item.targetType === 'chat_conversation' ? item.targetId : undefined);
                      }
                    }}
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="shrink-0 text-xs text-muted-foreground">{meta.name}</span>
                          <span className="truncate text-sm font-medium">{item.subjectOrTitle}</span>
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
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                </WorkspaceAction>
              ))}
            </FramePanel>
          </Frame>
        )}
      </div>
    </div>
  );
}
