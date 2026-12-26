import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Paperclip } from 'lucide-react';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { Button } from '@/components/ui/button';
import { cleanRichHtml } from './safe-rich-html';
import { wholeRichLink } from './rich-text-auto-link';
import { normalizePastedImage } from './pasted-image';
import { $generateNodesFromDOM } from '@lexical/html';
import { $createLinkNode } from '@lexical/link';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import {
  $applyNodeReplacement,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getNodeByKey,
  $getSelection,
  $isRangeSelection,
  $nodesOfType,
  $setSelection,
  COMMAND_PRIORITY_HIGH,
  DecoratorNode,
  PASTE_COMMAND,
  type DOMExportOutput,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from 'lexical';

const MAX_IMAGE_BYTES = 1024 * 1024;
const MAX_IMAGE_DATA = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 32;
const imageData = /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i;

export function isImageData(src: unknown): src is string {
  return typeof src === 'string' && src.length <= MAX_IMAGE_DATA && imageData.test(src);
}

export type SerializedRichImageNode = Spread<{ src: string }, SerializedLexicalNode>;

export const RichTextMailImageSourceContext = createContext(false);

function RichImageDecorator({ src }: { src: string }) {
  const showMailImageSource = useContext(RichTextMailImageSourceContext);
  const image = (
    <img
      className="mx-compose-pasted-image"
      src={src}
      alt="粘贴的图片"
      draggable={false}
    />
  );
  if (!showMailImageSource) return image;
  return (
    <span className="group/mail-image relative inline-block max-w-full align-bottom">
      {image}
      <span
        contentEditable={false}
        className="pointer-events-auto absolute top-1.5 right-1.5 z-10 select-none"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <ActionTooltip
          label="将以 CID 随信发送"
          side="top"
          trigger={
            <Button
              type="button"
              variant="outline"
              size="icon-xs"
              className="size-5 rounded-md bg-popover/90 text-foreground shadow-sm hover:bg-popover"
              aria-label="将以 CID 随信发送"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
            >
              <Paperclip className="size-3.5" aria-hidden="true" />
            </Button>
          }
        />
      </span>
    </span>
  );
}

export class RichImageNode extends DecoratorNode<ReactNode> {
  __src: string;

  static getType(): string {
    // Stored Lexical drafts depend on this type, regardless of the editor host.
    return 'mail-image';
  }
  static clone(node: RichImageNode): RichImageNode {
    return new RichImageNode(node.__src, node.__key);
  }
  static importJSON({ src }: SerializedRichImageNode): RichImageNode {
    return createImage(src);
  }
  constructor(src: string, key?: NodeKey) {
    super(key);
    this.__src = isImageData(src) ? src : '';
  }
  exportJSON(): SerializedRichImageNode {
    return { ...super.exportJSON(), src: this.__src };
  }
  exportDOM(): DOMExportOutput {
    if (!this.__src) return { element: null };
    const element = document.createElement('img');
    element.setAttribute('src', this.__src);
    return { element };
  }
  createDOM(): HTMLElement {
    return document.createElement('span');
  }
  updateDOM(): boolean {
    return false;
  }
  isInline(): boolean {
    return true;
  }
  getTextContent(): string {
    return this.__src ? '[图片]' : '';
  }
  getDataSize(): number {
    return this.__src.length;
  }
  decorate(): ReactNode {
    return this.__src ? <RichImageDecorator src={this.__src} /> : null;
  }
}

function createImage(src: string): RichImageNode {
  return $applyNodeReplacement(new RichImageNode(src));
}

function readImage(file: Blob): Promise<string | ArrayBuffer | null> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export interface RichTextPasteProps {
  onPendingChange?: (pending: boolean) => void;
  onFiles?: (files: File[]) => void;
}

export function RichTextPaste({ onPendingChange, onFiles }: RichTextPasteProps) {
  const [editor] = useLexicalComposerContext();
  const [message, setMessage] = useState('');
  const callback = useRef(onPendingChange);
  callback.current = onPendingChange;
  const fileCallback = useRef(onFiles);
  fileCallback.current = onFiles;
  useEffect(() => {
    let active = true;
    let busy = false;
    const lifetime = new AbortController();
    const unregister = editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        // Lexical's paste command may be delivered as ClipboardEvent, beforeinput
        // InputEvent, or a keyboard event. Any supplied transfer goes through the
        // same sanitizer/file checks; a data-free event is left to Lexical.
        const data = 'clipboardData' in event
          ? event.clipboardData
          : 'dataTransfer' in event
            ? event.dataTransfer
            : null;
        const selection = $getSelection();
        if (!data || !$isRangeSelection(selection)) return false;
        const html = data.getData('text/html');
        const plain = data.getData('text/plain');
        const files = Array.from(data.files || []);
        if (!html && !plain && !files.length) return false;
        event.preventDefault();
        setMessage('');
        const href = wholeRichLink(plain);
        if (html) {
          const { clean, omittedImage } = cleanRichHtml(html);
          const nodes = $generateNodesFromDOM(editor, clean);
          if (nodes.length) selection.insertNodes(nodes);
          else if (plain && !omittedImage) selection.insertRawText(plain);
          if (omittedImage && !files.length) setMessage('网页外链图片未插入，请复制图片本身。');
        } else if (href) {
          const label = selection.isCollapsed() ? plain.trim() : selection.getTextContent();
          selection.insertNodes([$createLinkNode(href).append($createTextNode(label))]);
        } else if (plain) {
          selection.insertRawText(plain);
        }
        if (!files.length) return true;
        if (fileCallback.current) {
          fileCallback.current(files);
          return true;
        }
        if (busy) {
          setMessage('上一张图片还在处理，请稍后再粘贴。');
          return true;
        }
        const used = $nodesOfType(RichImageNode).reduce((sum, node) => sum + node.getDataSize(), 0);
        if (files.length > 40 || files.reduce((sum, file) => sum + file.size, 0) > 16 * 1024 * 1024) {
          setMessage('粘贴的原始图片过大，请减少图片数量。');
          return true;
        }
        const insertAt = $getSelection()?.clone();
        busy = true;
        callback.current?.(true);
        void (async () => {
          // Normalize one file at a time so TIFF conversion cannot fan out into
          // several large concurrent pixel buffers. Budget the encoded output.
          const images = [];
          let added = 0;
          for (const file of files) {
            const blob = await normalizePastedImage(file, lifetime.signal);
            added += Math.ceil(blob.size / 3) * 4 + 32;
            if (used + added > MAX_IMAGE_DATA) throw new Error('image_size_limit');
            images.push(await readImage(blob));
          }
          return images;
        })()
          .then((images) => {
            if (!active) return;
            if (!images.every(isImageData)) {
              setMessage('图片无法读取，请重新复制后再试。');
              return;
            }
            editor.update(
              () => {
                const current = $getSelection();
                if (!$isRangeSelection(current) && $isRangeSelection(insertAt)) {
                  const anchor = $getNodeByKey(insertAt.anchor.key);
                  const focus = $getNodeByKey(insertAt.focus.key);
                  if (anchor?.isAttached() && focus?.isAttached()) $setSelection(insertAt);
                }
                const target = $getSelection();
                if ($isRangeSelection(target)) target.insertNodes(images.map(createImage));
                else $getRoot().append($createParagraphNode().append(...images.map(createImage)));
              },
              { discrete: true },
            );
          })
          .catch((error: unknown) => {
            if (!active) return;
            if (error instanceof Error && error.message === 'unsupported_image') {
              setMessage('请粘贴 PNG、JPEG、GIF、WebP 或可转换的单页 TIFF 图片。');
            } else if (error instanceof Error && error.message === 'image_size_limit') {
              setMessage('本地草稿内的图片合计最多约 1 MB，请减少图片后再粘贴。');
            } else {
              setMessage('图片无法读取，请重新复制后再试。');
            }
          })
          .finally(() => {
            if (!active) return;
            busy = false;
            callback.current?.(false);
          });
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    return () => {
      active = false;
      lifetime.abort();
      unregister();
    };
  }, [editor]);
  return message ? (
    <p className="mx-compose-paste-status" role="status">
      {message}
    </p>
  ) : null;
}
