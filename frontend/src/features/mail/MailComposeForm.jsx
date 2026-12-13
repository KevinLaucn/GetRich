import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { createElement, lazy, Suspense, useId, useMemo, useRef, useState } from 'react';
import { ChevronRight, Info, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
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
import { MailAccountMenu } from './MailAccountMenu';
import { MailComposeFooter } from './MailComposeFooter';
import { maxLocalAttachmentBytes } from './mail-local-attachments';
import { cleanRichHtml } from '@/components/editor/safe-rich-html';

const RichTextEditor = lazy(() => import('@/components/editor/RichTextEditor'));

function SignaturePreview({ signature }) {
  const content = useMemo(() => {
    if (!signature) return '（未填写签名）';
    if (!/<\/?[a-z][^>]*>/i.test(signature)) return signature;
    function render(node, key) {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent;
      if (node.nodeType !== Node.ELEMENT_NODE) return null;
      const tag = node.tagName.toLowerCase();
      if (tag === 'br') return <br key={key} />;
      const props =
        tag === 'a'
          ? { key, href: node.getAttribute('href'), target: '_blank', rel: 'noopener noreferrer' }
          : { key };
      return createElement(tag, props, Array.from(node.childNodes, render));
    }
    const { clean } = cleanRichHtml(signature);
    return Array.from(clean.body.childNodes, render);
  }, [signature]);
  return <div className="mx-compose-signature-preview">{content}</div>;
}

function ComposeSignature({ signature, address, onChange }) {
  const [editing, setEditing] = useState(false);
  if (signature === null) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => onChange(demoMailSignature(address))}
      >
        添加签名
      </Button>
    );
  }
  return (
    <Collapsible className="mx-compose-signature">
      <div className="mx-compose-signature-heading">
        <CollapsibleTrigger className="mx-compose-signature-trigger">
          <ChevronRight className="size-3.5" aria-hidden="true" />
          签名
        </CollapsibleTrigger>
        <ActionTooltip
          label="此签名随本地草稿保存，可展开编辑。"
          side="bottom"
          trigger={
            <WorkspaceAction
              type="button"
              className="mx-detail-action mx-thread-action mx-compose-signature-tip"
              aria-label="签名说明"
            >
              <Info className="size-3" aria-hidden="true" />
            </WorkspaceAction>
          }
        />
        <ActionTooltip
          label="移除签名"
          trigger={
            <WorkspaceAction
              type="button"
              className="mx-detail-action mx-thread-action"
              aria-label="移除签名"
              onClick={() => {
                setEditing(false);
                onChange(null);
              }}
            >
              <X className="size-3.5" aria-hidden="true" />
            </WorkspaceAction>
          }
        />
      </div>
      <AnimatedCollapsibleContent>
        <div className="mx-compose-signature-editor">
          {editing ? (
            <>
              <WorkspaceTextarea
                rows="3"
                aria-label="编辑签名"
                autoFocus
                value={signature || ''}
                onChange={(event) => onChange(event.target.value)}
              />
              <Button type="button" variant="ghost" size="xs" onClick={() => setEditing(false)}>
                完成
              </Button>
            </>
          ) : (
            <>
              <SignaturePreview signature={signature} />
              <Button type="button" variant="ghost" size="xs" onClick={() => setEditing(true)}>
                编辑签名
              </Button>
            </>
          )}
        </div>
      </AnimatedCollapsibleContent>
    </Collapsible>
  );
}

export function MailComposeForm({
  draft,
  accounts,
  sender,
  directory,
  onSenderChange,
  onChange,
  onDeliver,
}) {
  const [ccOpen, setCcOpen] = useState(() => Boolean(draft.cc));
  const [bccOpen, setBccOpen] = useState(() => Boolean(draft.bcc));
  const [subjectOpen, setSubjectOpen] = useState(draft.kind !== 'reply');
  const subjectId = useId();
  const formatId = useId();
  const [formatting, setFormatting] = useState(false);
  const form = useRef(null);
  const [attachmentError, setAttachmentError] = useState('');
  const canSave = Boolean(draft.body.trim() || draft.files?.length);
  const canSend = canSave && hasMailAddress(draft.to);
  const busy = draft.imagePending || draft.saving;
  function deliver(mode, at) {
    if (busy || !(mode === 'draft' ? canSave : canSend) || !form.current?.reportValidity()) return;
    onDeliver(mode, at);
  }
  function pickFiles(files) {
    const names = new Set(draft.files || []);
    const local = draft.localAttachments || [];
    const next = files.filter((file) => {
      if (names.has(file.name)) return false;
      names.add(file.name);
      return true;
    });
    const total = [...local, ...next].reduce((sum, file) => sum + file.size, 0);
    if (total > maxLocalAttachmentBytes) {
      setAttachmentError('本地附件合计最多 10 MB，请减少附件后重试。');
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
        deliver('send');
      }}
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
          <div className="mx-compose-copy-actions">
            <WorkspaceAction type="button" aria-pressed={ccOpen} onClick={() => setCcOpen(!ccOpen)}>
              抄送
            </WorkspaceAction>
            <WorkspaceAction type="button" aria-pressed={bccOpen} onClick={() => setBccOpen(!bccOpen)}>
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
        names={draft.recipientNames}
        onChange={(to) => onChange({ to })}
      />
      {ccOpen && (
        <MailRecipientCombobox
          directory={directory}
          label="抄送"
          value={draft.cc}
          onChange={(cc) => onChange({ cc })}
        />
      )}
      {bccOpen && (
        <MailRecipientCombobox
          directory={directory}
          label="密送"
          value={draft.bcc}
          onChange={(bcc) => onChange({ bcc })}
        />
      )}
      {subjectOpen && (
        <label id={subjectId} className="mx-compose-address-row mx-compose-subject">
          <span className="mx-compose-field-label">主题</span>
          <WorkspaceInput
            className="mx-compose-inline-input placeholder:opacity-75"
            value={draft.name}
            onChange={(event) => onChange({ name: event.target.value })}
            placeholder="主题"
            autoFocus={draft.kind === 'reply'}
          />
        </label>
      )}
      <div className="mx-compose-edit-area">
        <Suspense
          fallback={
            <p className="mx-compose-placeholder" role="status">
              正在打开编辑器…
            </p>
          }
        >
          <RichTextEditor
            initialText={draft.body}
            initialState={draft.editorState}
            onChange={onChange}
            placeholder={draft.kind === 'reply' ? '输入回复…' : '输入邮件内容…'}
            autoFocus={draft.kind === 'reply'}
            formatting={formatting}
            formatId={formatId}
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
        <ComposeSignature
          signature={draft.signature ?? null}
          address={sender.email}
          onChange={(signature) => onChange({ signature })}
        />
        <MailQuote quotedText={draft.quotedText} />
      </div>
      <MailComposeFooter
        formatting={formatting}
        formatId={formatId}
        onFormatting={() => setFormatting((open) => !open)}
        canSend={canSend}
        canSave={canSave}
        busy={busy}
        error={draft.saveError || attachmentError}
        onDraft={() => deliver('draft')}
        onSchedule={(at) => deliver('schedule', at)}
        onFiles={pickFiles}
      />
    </form>
  );
}
