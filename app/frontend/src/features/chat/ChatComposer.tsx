import { Skeleton } from '@/components/ui/skeleton';
import React, { lazy, Suspense, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ariaShortcut, composerBindings, shortcutHint } from '@/lib/shortcuts/bindings';
import { ListPlus, Send, X } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group';
import { WorkspaceTabs, WorkspaceTabPanel, WorkspaceTabList, WorkspaceTab } from '@/components/common/WorkspaceTabs';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { AttachmentGroup } from '@/components/ui/attachment';
import { ComposerTools } from '@/components/common/ComposerTools';
import { ChatAttachment } from './ChatAttachment';
import type { ChatAttachmentEntry } from './chat-attachments';

const ComposeEditor = lazy(() => import('@/components/editor/RichTextEditor'));

export type ChatComposerMode = 'reply' | 'note';

export interface ChatDraft {
  body?: string;
  replyTo?: string;
  quickReplies?: string[];
  editorState?: string;
  version?: number;
  imagePending?: boolean;
}

export interface ChatComposerProps {
  recipient: string;
  draft: ChatDraft;
  attachments: ChatAttachmentEntry[];
  onChange: (fields: Partial<ChatDraft>) => void;
  onSubmit: () => void;
  onFiles: (files: FileList | File[], options?: { pasted?: boolean }) => ChatAttachmentEntry[];
  onRemove: (id: string) => void;
  busy: boolean;
  mode: ChatComposerMode;
  onMode: (mode: ChatComposerMode) => void;
  canReply: boolean;
  plainText?: boolean;
  accept?: string;
  quote?: string;
  quickReplyLimit?: number;
}

export function ChatComposer({
  recipient,
  draft,
  attachments,
  onChange,
  onSubmit,
  onFiles,
  onRemove,
  busy,
  mode,
  onMode,
  canReply,
  plainText = false,
  accept, quote, quickReplyLimit = 0,
}: ChatComposerProps) {
  const formatId = useId();
  const [choices, setChoices] = useState<string>();
  const labels = (choices ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  const invalidChoices = labels.length > quickReplyLimit || new Set(labels).size !== labels.length ||
    labels.some((label) => Array.from(label).length > 20 || /\p{Cc}/u.test(label));
  const editor = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (draft.replyTo) editor.current?.focus();
  }, [draft.replyTo]);
  const [formatting, setFormatting] = useState(false);
  const [pasteReveal, setPasteReveal] = useState<string[]>([]);
  const attachmentTray = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const tray = attachmentTray.current;
    if (pasteReveal.length && tray) tray.scrollLeft = tray.scrollWidth;
  }, [pasteReveal]);
  const note = mode === 'note';
  const placeholder = note ? '写私人便签…' : '回复 ' + recipient + '…';
  const canSend = !busy && !draft.imagePending && (draft.body?.trim() || attachments.length);

  function pasteFiles(files: FileList | File[]) {
    const entries = onFiles(files, { pasted: true });
    if (entries.length) setPasteReveal(entries.map(({ id }) => id));
  }

  function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (canSend && (canReply || note)) onSubmit();
  }

  if (plainText) {
    return (
      <form className="cx-plain-form" onSubmit={submit}>
        <InputGroup className="cx-composer cx-composer-plain">
          {quote && <InputGroupAddon align="block-start">
            <span className="flex-1 truncate">引用 · {quote}</span>
            <Button type="button" size="icon-xs" variant="ghost" aria-label="取消引用" disabled={busy}
              onClick={() => onChange({ replyTo: undefined })}><X aria-hidden="true" /></Button>
          </InputGroupAddon>}
          <InputGroupTextarea ref={editor} aria-label="输入回复" placeholder={placeholder} maxLength={4000}
            value={draft.body ?? ''} disabled={busy}
            onPaste={(event: React.ClipboardEvent<HTMLTextAreaElement>) => {
              if (!accept || !event.clipboardData.files.length) return;
              event.preventDefault();
              pasteFiles(event.clipboardData.files);
            }}
            onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => onChange({ body: event.target.value })}
          />
          <InputGroupAddon align="block-end" className="cx-composer-actions justify-end">
            {(quickReplyLimit > 0 || !!draft.quickReplies?.length) && (
              <ActionTooltip label="快捷回复选项" trigger={
                <Button type="button" size="sm" variant="ghost" aria-label="快捷回复选项"
                  disabled={busy || !!attachments.length} onClick={() => setChoices(draft.quickReplies?.join('\n') ?? '')}>
                  <ListPlus aria-hidden="true" />{draft.quickReplies?.length || null}
                </Button>
              } />
            )}
            {accept && <ComposerTools busy={busy || !!attachments.length} accept={accept} multiple={false}
              onFiles={onFiles} pickerLabel="选择聊天附件" />}
            {attachments.map((entry) => (
              <ChatAttachment key={entry.id} entry={entry} disabled={busy} onRemove={onRemove} />
            ))}
            <Button type="submit" size="sm" aria-label="发送回复" disabled={!canSend || !canReply}>
              <Send aria-hidden="true" /> 发送
            </Button>
          </InputGroupAddon>
        </InputGroup>
        {choices !== undefined && (
          <Modal title="快捷回复选项" close={() => setChoices(undefined)} footer={
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setChoices('')}>清空</Button>
              <Button type="button" disabled={invalidChoices || busy} onClick={() => {
                onChange({ quickReplies: labels.length ? labels : undefined });
                setChoices(undefined);
              }}>应用</Button>
            </DialogFooter>
          }>
            <p className="mb-2 text-sm text-muted-foreground">
              选项随文字一起发送，供客户点选。每行一个，最多 {quickReplyLimit} 个，每项最多 20 个字符，不能重复。
            </p>
            <WorkspaceTextarea aria-label="快捷回复内容" rows={5} value={choices} aria-invalid={invalidChoices}
              onChange={(event) => setChoices(event.target.value)} />
            {invalidChoices && <p role="alert" className="text-sm text-destructive">请检查选项数量、长度和重复内容。</p>}
          </Modal>
        )}
      </form>
    );
  }

  return (
    <form className="cx-composer" data-mode={mode} onSubmit={submit}>
      <WorkspaceTabs
        value={mode}
        onValueChange={(value: string) => {
          setPasteReveal([]);
          onMode(value as ChatComposerMode);
        }}
        className="cx-compose-tabs"
      >
        <WorkspaceTabList density="compact" aria-label="回复方式" className="cx-compose-mode-list">
          <WorkspaceTab value="reply" disabled={!canReply || busy}>回复</WorkspaceTab>
          <WorkspaceTab value="note" disabled={busy}>私人便签</WorkspaceTab>
        </WorkspaceTabList>
        <WorkspaceTabPanel value={mode} className="cx-compose-editor">
          <Suspense fallback={
            <div className="mx-compose-edit-surface" role="status" aria-busy="true" aria-label="正在加载聊天编辑器">
              <Skeleton className="mx-compose-placeholder h-3.5 w-1/3 motion-reduce:animate-none" aria-hidden="true" />
            </div>
          }>
            <ComposeEditor
              key={mode + ':' + (draft.version ?? 0)}
              namespace="facai-chat"
              editable={!busy}
              initialText={draft.body}
              initialState={draft.editorState}
              onChange={onChange}
              onSubmit={() => submit()}
              onPasteFiles={pasteFiles}
              formatId={formatId}
              formatting={formatting}
              bodyLabel={note ? '输入私人便签' : '输入回复'}
              placeholder={placeholder}
            />
          </Suspense>
        </WorkspaceTabPanel>
      </WorkspaceTabs>
      {!!attachments.length && (
        <AttachmentGroup ref={attachmentTray} className="px-2" aria-label="待发附件">
          {attachments.map((entry) => (
            <ChatAttachment
              key={entry.id}
              entry={entry}
              disabled={busy}
              onRemove={onRemove}
              className={pasteReveal.includes(entry.id) ? 'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:duration-(--motion-divider-fade-duration) motion-safe:ease-(--motion-glide-ease)' : undefined}
            />
          ))}
        </AttachmentGroup>
      )}
      <div className="cx-composer-actions">
        <div className="flex min-w-0 shrink-0 items-center gap-1">
          <ActionTooltip label={note ? '仅内部可见' : '发送回复'} disabled={!canSend} trigger={
            <Button type="submit" className="rounded-full" disabled={!canSend} aria-label={note ? '保存私人便签' : '发送回复'} aria-keyshortcuts={canSend ? ariaShortcut(composerBindings.submit) : undefined}>
              <Send aria-hidden="true" /> {note ? '保存便签' : '发送'}
            </Button>
          } />
          <ComposerTools
            busy={busy}
            onFiles={onFiles}
            formatting={formatting}
            formatId={formatId}
            onFormatting={() => setFormatting(!formatting)}
            attachmentLabel="添加文件或图片"
            pickerLabel="选择聊天附件"
            formattingLabel="富文本工具"
          />
        </div>
        <small className="min-w-0 truncate">{note ? '仅内部可见 · ' : ''}{shortcutHint(composerBindings.submit)} {note ? '保存' : '发送'} · {shortcutHint(composerBindings.newline)} 换行</small>
      </div>
    </form>
  );
}
