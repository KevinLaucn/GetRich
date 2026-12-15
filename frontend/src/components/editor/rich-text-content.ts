import { createEditor } from 'lexical';
import { CodeNode } from '@lexical/code-core';
import { $generateHtmlFromNodes } from '@lexical/html';
import { AutoLinkNode, LinkNode } from '@lexical/link';
import { ListItemNode, ListNode } from '@lexical/list';
import { HeadingNode, QuoteNode } from '@lexical/rich-text';
import { isImageData, RichImageNode } from './RichTextPaste';
import { cleanRichHtml, type RichHtmlImageSource } from './safe-rich-html';

export const richTextEditorNodes = [
  LinkNode,
  AutoLinkNode,
  ListNode,
  ListItemNode,
  HeadingNode,
  QuoteNode,
  CodeNode,
  RichImageNode,
];

export function decodeEditorHtml(
  editorState: string,
  imageSource?: RichHtmlImageSource,
): HTMLElement {
  const editor = createEditor({ nodes: richTextEditorNodes });
  const state = editor.parseEditorState(editorState);
  return state.read(
    () =>
      cleanRichHtml($generateHtmlFromNodes(editor), { imageSource, keepChecklist: true }).clean
        .body,
    { editor },
  );
}

export function localRichBody(editorState: string): HTMLElement {
  return decodeEditorHtml(editorState, (src) => (isImageData(src) ? src : null));
}

