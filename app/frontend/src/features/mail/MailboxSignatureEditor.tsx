import { Spinner } from '@/components/ui/spinner';
import { Skeleton } from '@/components/ui/skeleton';
import { Suspense, lazy, useCallback, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Modal } from '@/components/common/Modal';
import { WorkspaceTextarea } from '@/components/common/WorkspaceField';
import { decodeEditorHtml } from '@/components/editor/rich-text-content';
import { Badge } from '@/components/reui/badge';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { setMailboxSignature } from '@/services/integrations/mail';
import { MailSignaturePreview } from './MailSignaturePreview';
import {
  maxMailboxSignatureBytes,
  serializeMailSignature,
  signatureEditorValue,
} from './mail-signature';

const RichTextEditor = lazy(() => import('@/components/editor/RichTextEditor'));

export interface MailboxDialogIdentityAccount {
  id: string;
  email: string;
  providerLabel?: string;
  media?: ReactNode;
  signatureHtml?: string | null;
}

export function MailboxDialogIdentity({
  account,
  sample,
  statusBadge,
}: {
  account: MailboxDialogIdentityAccount;
  sample?: boolean;
  statusBadge?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        {account.media && (
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-card">
            {account.media}
          </span>
        )}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium">{account.email}</span>
            {sample && <Badge variant="secondary">示例</Badge>}
          </div>
          {account.providerLabel && (
            <small className="block truncate text-xs text-muted-foreground">
              {account.providerLabel}
            </small>
          )}
        </div>
      </div>
      {statusBadge}
    </div>
  );
}

function unwrapBareSpans(body: HTMLElement): HTMLElement {
  for (const span of Array.from(body.querySelectorAll('span'))) {
    if (span.attributes.length === 0) span.replaceWith(...span.childNodes);
  }
  return body;
}

export interface MailboxSignatureEditorProps {
  account: MailboxDialogIdentityAccount;
  sample?: boolean;
  close: () => void;
  onSaved: (accountId: string, signatureHtml: string) => void;
  saveSignature?: (accountId: string, html: string) => Promise<{ signatureHtml: string }>;
}

export function MailboxSignatureEditor({
  account,
  sample = false,
  close,
  onSaved,
  saveSignature = setMailboxSignature,
}: MailboxSignatureEditorProps) {
  const saved = account.signatureHtml ?? '';
  const [initialValue] = useState(() => {
    try {
      return signatureEditorValue(saved);
    } catch {
      return '';
    }
  });
  const [value, setValue] = useState(initialValue);
  const [mode, setMode] = useState<'visual' | 'html'>('visual');
  const [editorSeed, setEditorSeed] = useState(() => {
    try {
      return serializeMailSignature(initialValue);
    } catch {
      return '';
    }
  });
  const [editorVersion, setEditorVersion] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  const preview = useMemo(() => {
    try {
      return serializeMailSignature(value);
    } catch {
      return null;
    }
  }, [value]);

  const invalid =
    preview === null || new TextEncoder().encode(preview ?? '').length > maxMailboxSignatureBytes;
  const unchanged = value === initialValue || preview === saved;

  const handleRichChange = useCallback((next?: { editorState?: string | null }) => {
    if (!next?.editorState) return;
    try {
      const body = unwrapBareSpans(decodeEditorHtml(next.editorState));
      setValue((body.textContent ?? '').trim() ? body.innerHTML : '');
      setError('');
    } catch {
      setError('签名内容格式有误，请简化后重试。');
    }
  }, []);

  const switchMode = (nextMode: 'visual' | 'html'): void => {
    if (nextMode === mode) return;
    if (nextMode === 'visual') {
      setEditorSeed(preview ?? '');
      setEditorVersion((v) => v + 1);
    } else if (preview !== null) {
      try {
        setValue(signatureEditorValue(preview));
      } catch {
        // Keep current raw draft so the user can fix malformed markup.
      }
    }
    setMode(nextMode);
  };

  const save = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (pending || invalid || unchanged || preview === null) return;
    setPending(true);
    setError('');
    try {
      const { signatureHtml } = await saveSignature(account.id, preview);
      onSaved(account.id, signatureHtml);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : '暂时无法保存签名。');
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      title="邮件签名"
      close={() => {
        if (!pending) close();
      }}
      width="wide"
      bodyLayout="flush"
      dismissDisabled={pending}
    >
      <form onSubmit={save} className="grid min-w-0 gap-4 p-5 text-sm">
        <MailboxDialogIdentity
          account={account}
          sample={sample}
          statusBadge={
            <Badge variant={sample ? 'secondary' : 'success-light'} radius="full">
              {sample ? '示例' : '已授权'}
            </Badge>
          }
        />

        <Frame spacing="sm">
          <FrameHeader>
            <div className="flex items-center justify-between gap-2">
              <FrameTitle>签名内容</FrameTitle>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant={mode === 'visual' ? 'secondary' : 'ghost'}
                  className="cursor-pointer"
                  disabled={pending}
                  onClick={() => switchMode('visual')}
                >
                  可视化编辑
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={mode === 'html' ? 'secondary' : 'ghost'}
                  className="cursor-pointer"
                  disabled={pending}
                  onClick={() => switchMode('html')}
                >
                  HTML 源码
                </Button>
              </div>
            </div>
          </FrameHeader>
          <FramePanel fit className="px-0! py-0!">
            {mode === 'visual' ? (
              <div className="mx-signature-editor min-w-0">
                <Suspense
                  fallback={
                    <div role="status" aria-busy="true" aria-label="正在加载签名编辑器">
                      <div className="mx-compose-formatting">
                        <Skeleton className="h-6 w-1/3 motion-reduce:animate-none" aria-hidden="true" />
                      </div>
                      <div className="mx-compose-edit-surface px-5 pt-3">
                        <Skeleton className="h-3.5 w-1/3 motion-reduce:animate-none" aria-hidden="true" />
                      </div>
                    </div>
                  }
                >
                  <RichTextEditor
                    key={editorVersion}
                    initialHtml={editorSeed}
                    onChange={handleRichChange}
                    placeholder=""
                    formatting
                    formatId="mailbox-signature-format"
                    bodyLabel="邮件签名"
                    namespace="facai-signature"
                    editable={!pending}
                  />
                </Suspense>
              </div>
            ) : (
              <WorkspaceTextarea
                plain
                rows={4}
                aria-label="邮件签名 HTML 源码"
                aria-invalid={invalid || undefined}
                value={value}
                disabled={pending}
                onChange={(event) => {
                  setValue(event.target.value);
                  setError('');
                }}
                placeholder="输入纯文本或基础 HTML 签名代码"
                className="min-h-28 w-full resize-y bg-transparent px-5 py-3 font-mono text-xs text-foreground outline-none disabled:opacity-50"
              />
            )}
            <p className="border-t border-border px-5 py-2.5 text-xs text-muted-foreground">
              支持可视化排版与基础 HTML 格式，自动过滤脚本与外链图片；留空保存则清除签名。
            </p>
          </FramePanel>
        </Frame>

        <Frame spacing="sm">
          <FrameHeader>
            <FrameTitle>签名预览</FrameTitle>
          </FrameHeader>
          <FramePanel fit className="px-0! py-0!">
            <div aria-label="签名预览" className="px-5 py-3.5">
              <MailSignaturePreview signature={preview} />
            </div>
          </FramePanel>
        </Frame>

        {(error || invalid) && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error || '签名内容过长或格式有误，请简化后保存。'}
          </p>
        )}

        <DialogFooter className="mx-0 mb-0 rounded-none border-t border-border bg-transparent px-0 pt-3 pb-0">
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={close}>
            取消
          </Button>
          <Button
            type="submit"
            size="sm"
            className="cursor-pointer"
            disabled={pending || invalid || unchanged}
          >
            {pending ? <><Spinner aria-hidden="true" />正在保存…</> : '保存签名'}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
