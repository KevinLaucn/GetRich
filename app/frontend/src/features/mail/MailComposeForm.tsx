import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { lazy, Suspense, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Info, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import type { MailSendAsProfile } from '@/generated/api/types.gen';
import { WorkspaceInput, WorkspaceTextarea } from '@/components/common/WorkspaceField';
import {
  AnimatedCollapsibleContent,
  Collapsible,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { demoMailSignature } from './data/mail-fixtures';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { MailQuote } from './MailMessageBody';
import { MailFiles } from './MailMessageMeta';
import { hasMailAddress } from './mail-recipients';
import { MailRecipientCombobox } from './MailRecipientCombobox';
import { MailAccountMenu, type MailAccountMenuOption } from './MailAccountMenu';
import { MailComposeFooter } from './MailComposeFooter';
import { maxLocalAttachmentBytes, type LocalMailAttachmentEntry } from './mail-local-attachments';
import { mailSendRawFileLimit } from './mail-forward-files';
import { MailSignaturePreview } from './MailSignaturePreview';
import { isMailImageSourceEnabled } from './mail-reader-document';
import type { RichTextEditorSnapshot } from '@/components/editor/RichTextEditor';

const RichTextEditor = lazy(() => import('@/components/editor/RichTextEditor'));

export interface MailComposeDraft {
  kind: 'new' | 'reply' | 'forward';
  name: string;
  to: string;
  cc: string;
  bcc: string;
  body: string;
  editorState?: string | null;
  files: string[];
  localAttachments?: LocalMailAttachmentEntry[];
  removedForwardAttachments?: string[];
  recipientNames?: Record<string, string>;
  pendingRecipients?: { to?: string; cc?: string; bcc?: string };
  fromEmail?: string;
  signature?: string | null;
  quotedText?: string | null;
  includeOriginalQuote?: boolean;
  imagePending?: boolean;
  saving?: boolean;
  saveError?: string;
}

export interface MailComposeSenderOption extends MailAccountMenuOption {
  aliases?: string[] | null;
  signatureHtml?: string | null;
  canWrite?: boolean;
  canTrack?: boolean;
}

interface ComposeSignatureProps {
  signature: string | null;
  savedSignature?: string | null;
  address: string;
  onChange: (signature: string | null) => void;
  live: boolean;
}

function ComposeSignature({
  signature,
  savedSignature,
  address,
  onChange,
  live,
}: ComposeSignatureProps) {
  const [editing, setEditing] = useState(false);
  if (signature === null) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => {
          if (!live) {
            onChange(demoMailSignature(address));
            return;
          }
          const saved = savedSignature?.trim() || '';
          setEditing(!saved);
          onChange(saved);
        }}
      >
        添加签名
      </Button>
    );
  }
  return (
    <Collapsible defaultOpen={editing} className="mx-compose-signature">
      <div className="mx-compose-signature-heading">
        <CollapsibleTrigger className="mx-compose-signature-trigger">
          <ChevronRight className="size-3.5" aria-hidden="true" />
          签名
        </CollapsibleTrigger>
        <ActionTooltip
          label={live ? '签名会附在邮件正文末尾。' : '此签名随本地草稿保存，可展开编辑。'}
          side="bottom"
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="mx-compose-signature-tip size-5 cursor-pointer rounded-full text-muted-foreground hover:bg-card hover:text-foreground"
              aria-label="签名说明"
            >
              <Info className="size-3" aria-hidden="true" />
            </Button>
          }
        />
        <ActionTooltip
          label="移除签名"
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="cursor-pointer rounded-full text-muted-foreground hover:bg-card hover:text-foreground"
              aria-label="移除签名"
              onClick={() => {
                setEditing(false);
                onChange(null);
              }}
            >
              <X className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
            </Button>
          }
        />
      </div>
      <AnimatedCollapsibleContent>
        <div className="mx-compose-signature-editor">
          {editing ? (
            <>
              <WorkspaceTextarea
                rows={3}
                aria-label="编辑签名"
                value={signature || ''}
                onChange={(event) => onChange(event.target.value)}
              />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="cursor-pointer justify-self-start px-0 text-muted-foreground hover:bg-transparent hover:text-foreground"
                onClick={() => setEditing(false)}
              >
                完成
              </Button>
            </>
          ) : (
            <>
              <MailSignaturePreview signature={signature} />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="cursor-pointer justify-self-start px-0 text-muted-foreground hover:bg-transparent hover:text-foreground"
                onClick={() => setEditing(true)}
              >
                编辑签名
              </Button>
            </>
          )}
        </div>
      </AnimatedCollapsibleContent>
    </Collapsible>
  );
}

export interface MailComposeFormProps {
  draft: MailComposeDraft;
  accounts: MailComposeSenderOption[];
  sender: MailComposeSenderOption;
  sendAsProfiles?: MailSendAsProfile[];
  fromEmail?: string;
  fromIdentityPending?: boolean;
  onFromEmailChange?: (email: string) => void;
  directory: Record<string, string>;
  onSenderChange: (id: string) => void;
  onChange: (patch: Partial<MailComposeDraft>, snapshot?: RichTextEditorSnapshot) => void;
  deferEditorSerialization?: boolean;
  onDeliver: (mode: 'send' | 'draft' | 'schedule', at?: number, archiveAfterSend?: boolean) => void;
  defaultSendArchive?: boolean;
  canArchiveReply?: boolean;
  live?: boolean;
  quotedPreview?: ReactNode;
  preparationStatus?: ReactNode;
  reservedForwardBytes?: number;
  readOnlyFields?: boolean;
  sendDisabled?: boolean;
  checkSendStatus?: boolean;
  draftStatus?: string;
  onDiscardDraft?: () => void;
  discardDisabled?: boolean;
}

export function MailComposeForm({
  draft,
  accounts,
  sender,
  sendAsProfiles,
  fromEmail,
  fromIdentityPending = false,
  onFromEmailChange,
  directory,
  onSenderChange,
  onChange,
  onDeliver,
  deferEditorSerialization,
  defaultSendArchive = false,
  canArchiveReply = false,
  live = false,
  quotedPreview,
  preparationStatus,
  reservedForwardBytes = 0,
  readOnlyFields = false,
  sendDisabled = false,
  checkSendStatus = false,
  draftStatus,
  onDiscardDraft,
  discardDisabled = false,
}: MailComposeFormProps) {
  const [ccOpen, setCcOpen] = useState(() => Boolean(draft.cc));
  const [bccOpen, setBccOpen] = useState(() => Boolean(draft.bcc));
  const hasCc = Boolean(draft.cc);
  useEffect(() => {
    // Reply-all recipients can arrive after this editor is already mounted.
    if (hasCc) setCcOpen(true);
  }, [hasCc]);
  const [subjectOpen, setSubjectOpen] = useState(draft.kind !== 'reply');
  const subjectId = useId();
  const formatId = useId();
  const fromStatusId = useId();
  const alternateIdentitySelected = Boolean(fromEmail && fromEmail.toLowerCase() !== sender.email.toLowerCase());
  const [formatting, setFormatting] = useState(false);
  const form = useRef<HTMLFormElement | null>(null);
  const [attachmentError, setAttachmentError] = useState('');
  const canSave = Boolean(
    draft.body.trim() || draft.files?.length || (live && draft.kind === 'forward'),
  );
  const hasPendingUpload = Boolean(
    live && draft.localAttachments?.some((att) => att.staged?.status === 'uploading'),
  );
  const hasFailedUpload = Boolean(
    live && draft.localAttachments?.some((att) => att.staged?.status === 'error'),
  );
  const canSend =
    checkSendStatus ||
    (!sendDisabled && canSave && !hasPendingUpload && !hasFailedUpload && hasMailAddress(draft.to));
  const busy = Boolean(draft.imagePending || draft.saving || hasPendingUpload);

  function deliver(mode: 'send' | 'draft' | 'schedule', at?: number, archiveAfterSend = false): void {
    if (busy || !(mode === 'draft' ? canSave : canSend)) return;
    if (!checkSendStatus && mode !== 'draft' && !form.current?.reportValidity()) return;
    onDeliver(mode, at, mode !== 'draft' && draft.kind === 'reply' && archiveAfterSend);
  }

  function pickFiles(fileList: FileList | File[]): void {
    const files = Array.from(fileList);
    const names = new Set(draft.files || []);
    const local = draft.localAttachments || [];
    const next = files.filter((file) => {
      if (names.has(file.name)) return false;
      names.add(file.name);
      return true;
    });
    const localBytes = [...local, ...next].reduce((sum, file) => sum + (file.size ?? 0), 0);
    const limit = live ? mailSendRawFileLimit : maxLocalAttachmentBytes;
    if (localBytes + (live ? reservedForwardBytes : 0) > limit) {
      setAttachmentError(
        live
          ? `附件合计超过当前发送上限（${(mailSendRawFileLimit / 1_000_000).toFixed(0)} MB），请减少附件后重试。`
          : '本地附件合计最多 10 MB，请减少附件后重试。',
      );
      return;
    }
    setAttachmentError(next.length < files.length ? '已跳过同名附件。' : '');
    onChange({
      files: [...names],
      localAttachments: [
        ...local,
        ...next.map((file) => ({
          id: `attachment-${Date.now()}-${crypto.getRandomValues(new Uint32Array(1))[0]}`,
          name: file.name,
          size: file.size,
          file,
        })),
      ],
    });
  }

  return (
    <form
      className="compose mx-compact-compose"
      ref={form}
      onSubmit={(event) => {
        event.preventDefault();
        deliver('send', undefined, defaultSendArchive);
      }}
    >
      <fieldset
        disabled={busy || readOnlyFields}
        inert={live && (Boolean(draft.saving) || readOnlyFields)}
        className="contents"
      >
        <div className="mx-compose-address-row mx-compose-sender">
          <span className="mx-compose-field-label">发件人</span>
          <div className="mx-compose-sender-body">
            <MailAccountMenu
              accounts={accounts}
              selected={sender}
              onChange={onSenderChange}
              disabled={draft.saving}
            />
            {sendAsProfiles && onFromEmailChange &&
              (sendAsProfiles.length > 1 || alternateIdentitySelected) && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  type="button"
                  className="mx-compose-pill text-xs focus-visible:outline-2 focus-visible:outline-ring"
                  aria-label={`发件身份：${fromEmail || sender.email}`}
                  aria-describedby={fromIdentityPending ? fromStatusId : undefined}
                  disabled={draft.saving || readOnlyFields}
                >
                  <span className="truncate max-w-[220px]">
                    {(() => {
                      const active = sendAsProfiles.find(
                        (p) => p.email.toLowerCase() === (fromEmail || sender.email).toLowerCase(),
                      );
                      return active?.displayName ? `${active.displayName} <${active.email}>` : (fromEmail || sender.email);
                    })()}
                  </span>
                  {fromIdentityPending
                    ? <Spinner className="size-3 shrink-0 text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />
                    : <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                </DropdownMenuTrigger>
                <WorkspaceMenuContent align="start">
                  <DropdownMenuRadioGroup
                    value={fromEmail || sender.email}
                    onValueChange={onFromEmailChange}
                  >
                    {sendAsProfiles.map((profile) => (
                      <WorkspaceMenuItem
                        key={profile.email}
                        kind="radio"
                        value={profile.email}
                      >
                        <div className="flex flex-col text-left">
                          <span className="text-xs font-medium">
                            {profile.displayName ? `${profile.displayName} <${profile.email}>` : profile.email}
                          </span>
                          {profile.isPrimary && (
                            <span className="text-[11px] text-muted-foreground">主邮箱</span>
                          )}
                        </div>
                      </WorkspaceMenuItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </WorkspaceMenuContent>
              </DropdownMenu>
            )}
            {fromIdentityPending && (
              <span id={fromStatusId} className="sr-only" role="status">正在核验发件别名身份，请稍候…</span>
            )}
            <div className="mx-compose-copy-actions">
              <WorkspaceAction
                type="button"
                aria-pressed={ccOpen}
                onClick={() => setCcOpen(!ccOpen)}
              >
                抄送
              </WorkspaceAction>
              <WorkspaceAction
                type="button"
                aria-pressed={bccOpen}
                onClick={() => setBccOpen(!bccOpen)}
              >
                密送
              </WorkspaceAction>
              <WorkspaceAction
                type="button"
                className="mx-compose-subject-toggle"
                aria-expanded={subjectOpen}
                aria-controls={subjectOpen ? subjectId : undefined}
                onClick={() => setSubjectOpen(!subjectOpen)}
              >
                主题
              </WorkspaceAction>
            </div>
          </div>
        </div>
        <MailRecipientCombobox
          directory={directory}
          label="收件人"
          value={draft.to}
          pendingValue={draft.pendingRecipients?.to}
          names={draft.recipientNames}
          onChange={(to) => onChange({ to })}
          onPendingChange={(to) => onChange({ pendingRecipients: { ...draft.pendingRecipients, to: to || undefined } })}
        />
        {ccOpen && (
          <MailRecipientCombobox
            directory={directory}
            label="抄送"
            value={draft.cc}
            pendingValue={draft.pendingRecipients?.cc}
            onChange={(cc) => onChange({ cc })}
            onPendingChange={(cc) => onChange({ pendingRecipients: { ...draft.pendingRecipients, cc: cc || undefined } })}
          />
        )}
        {bccOpen && (
          <MailRecipientCombobox
            directory={directory}
            label="密送"
            value={draft.bcc}
            pendingValue={draft.pendingRecipients?.bcc}
            onChange={(bcc) => onChange({ bcc })}
            onPendingChange={(bcc) => onChange({ pendingRecipients: { ...draft.pendingRecipients, bcc: bcc || undefined } })}
          />
        )}
        {subjectOpen && (
          <label id={subjectId} className="mx-compose-address-row mx-compose-subject">
            <span className="mx-compose-field-label">邮件主题</span>
            <WorkspaceInput
              className="mx-compose-inline-input placeholder:opacity-75"
              value={draft.name}
              onChange={(event) => onChange({ name: event.target.value })}
              placeholder="主题"
            />
          </label>
        )}
        <div className="mx-compose-edit-area">
          <Suspense
            fallback={
              <div
                className="mx-compose-edit-surface"
                role="status"
                aria-busy="true"
                aria-label="正在加载邮件编辑器"
              >
                <Skeleton
                  className="mx-compose-placeholder h-3.5 w-1/3 motion-reduce:animate-none"
                  aria-hidden="true"
                />
              </div>
            }
          >
            <RichTextEditor
              namespace="facai-mail"
              initialText={draft.body}
              initialState={draft.editorState ?? undefined}
              deferSerialization={deferEditorSerialization}
              onChange={(patch, snapshot) => {
                if (!draft.saving) onChange(patch, snapshot);
              }}
              placeholder={draft.kind === 'reply' ? '输入回复…' : '输入邮件内容…'}
              formatting={formatting}
              formatId={formatId}
              showMailImageSource={isMailImageSourceEnabled()}
            />
          </Suspense>
        </div>
        <div className="mx-compose-extras">
          <MailFiles
            files={draft.files}
            localAttachments={draft.localAttachments}
            onRemove={(name) => {
              setAttachmentError('');
              onChange({
                files: draft.files.filter((filename) => filename !== name),
                localAttachments: draft.localAttachments?.filter((file) => file.name !== name),
              });
            }}
          />
          {live && ((draft.localAttachments?.length ?? 0) > 0 || reservedForwardBytes > 0) && (
            <p className="text-[11px] text-muted-foreground mt-1">
              {(() => {
                const used = (draft.localAttachments ?? []).reduce((s, f) => s + (f.size ?? 0), 0) + reservedForwardBytes;
                const remaining = Math.max(0, mailSendRawFileLimit - used);
                const uploading = (draft.localAttachments ?? []).filter((f) => f.staged?.status === 'uploading');
                const failed = (draft.localAttachments ?? []).filter((f) => f.staged?.status === 'error');
                const statusSuffix = uploading.length > 0
                  ? ` · 正在上传 ${uploading.length} 个附件（${Math.round(uploading[0]?.staged?.progress ?? 0)}%）`
                  : failed.length > 0
                    ? ` · ${failed.length} 个附件上传失败，请移除后重试`
                    : '';
                return `附件已用 ${(used / 1_000_000).toFixed(2)} MB，剩余可用约 ${(remaining / 1_000_000).toFixed(2)} MB（上限 ${(mailSendRawFileLimit / 1_000_000).toFixed(0)} MB）${statusSuffix}`;
              })()}
            </p>
          )}
          <ComposeSignature
            signature={draft.signature ?? null}
            savedSignature={sender.signatureHtml}
            address={sender.email}
            onChange={(signature) => onChange({ signature })}
            live={live}
          />
          <MailQuote quotedText={draft.quotedText} />
          {quotedPreview}
        </div>
      </fieldset>
      {preparationStatus}
      <MailComposeFooter
        formatting={formatting}
        formatId={formatId}
        onFormatting={() => setFormatting((open) => !open)}
        canSend={canSend}
        checkSendStatus={checkSendStatus}
        defaultSendArchive={defaultSendArchive}
        onAlternateSend={canArchiveReply ? () => deliver('send', undefined, !defaultSendArchive) : undefined}
        canSave={canSave}
        busy={busy}
        error={draft.saveError || attachmentError}
        draftStatus={draftStatus}
        onDiscardDraft={onDiscardDraft}
        discardDisabled={discardDisabled}
        onDraft={!live ? () => deliver('draft') : undefined}
        onSchedule={(at) => deliver('schedule', at, defaultSendArchive)}
        onFiles={pickFiles}
        live={live}
      />
    </form>
  );
}
