import { useEffect } from 'react';
import { composerBindings } from '@/lib/shortcuts/bindings';
import { matchShortcut } from '@/lib/shortcuts/events';
import { $generateNodesFromDOM } from '@lexical/html';
import {
  COMMAND_PRIORITY_HIGH,
  KEY_ENTER_COMMAND,
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $insertNodes,
  $nodesOfType,
  type LexicalEditor,
} from 'lexical';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { LexicalComposer, type InitialEditorStateType } from '@lexical/react/LexicalComposer';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { LinkPlugin } from '@lexical/react/LexicalLinkPlugin';
import { ListPlugin } from '@lexical/react/LexicalListPlugin';
import { CheckListPlugin } from '@lexical/react/LexicalCheckListPlugin';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { RichImageNode, RichTextMailImageSourceContext, RichTextPaste } from './RichTextPaste';
import { cleanRichHtml, safeRichLink } from './safe-rich-html';
import { richTextEditorNodes } from './rich-text-content';
import { RichTextLinkPreview } from './RichTextLinkPreview';
import { RichTextFormatting } from './RichTextFormatting';

function seedText(text: string): () => void {
  return () => {
    const paragraph = $createParagraphNode();
    text.split(/\r?\n/).forEach((line, index) => {
      if (index) paragraph.append($createLineBreakNode());
      if (line) paragraph.append($createTextNode(line));
    });
    $getRoot().append(paragraph);
  };
}

function seedHtml(html: string): (editor: LexicalEditor) => void {
  return (editor: LexicalEditor) => {
    const root = $getRoot();
    if (!html) {
      root.append($createParagraphNode());
      return;
    }
    const { clean } = cleanRichHtml(html);
    const nodes = $generateNodesFromDOM(editor, clean);
    root.select();
    if (nodes.length) {
      $insertNodes(nodes);
    } else {
      root.append($createParagraphNode());
    }
  };
}

function SubmitOnEnter({ onSubmit }: { onSubmit?: () => void }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    if (!onSubmit) return;
    return editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (
          !event ||
          matchShortcut(event, composerBindings, { allowEditable: true }) !== 'submit'
        )
          return false;
        event.preventDefault();
        onSubmit();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor, onSubmit]);
  return null;
}

function EditorEditability({ editable }: { editable: boolean }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => editor.setEditable(editable), [editor, editable]);
  return null;
}

export interface RichTextEditorChange {
  body?: string;
  editorState?: string;
  imagePending?: boolean;
}

export interface RichTextEditorSnapshot {
  serialize: () => string;
  hasInlineImages: () => boolean;
}

export interface RichTextEditorProps {
  initialText?: string;
  initialHtml?: string;
  initialState?: InitialEditorStateType;
  onChange: (change: RichTextEditorChange, snapshot?: RichTextEditorSnapshot) => void;
  deferSerialization?: boolean;
  placeholder?: string;
  formatting?: boolean;
  formatId?: string;
  bodyLabel?: string;
  onSubmit?: () => void;
  onPasteFiles?: (files: File[]) => void;
  namespace?: string;
  editable?: boolean;
  showMailImageSource?: boolean;
}

export default function RichTextEditor({
  initialText,
  initialHtml,
  initialState,
  onChange,
  deferSerialization,
  placeholder,
  formatting,
  formatId,
  bodyLabel = '邮件正文',
  onSubmit,
  onPasteFiles,
  namespace = 'getrich-editor',
  editable,
  showMailImageSource = false,
}: RichTextEditorProps) {
  return (
    <RichTextMailImageSourceContext.Provider value={showMailImageSource}>
    <LexicalComposer
      initialConfig={{
        namespace,
        nodes: richTextEditorNodes,
        theme: {
          text: {
            bold: 'mx-compose-bold',
            italic: 'mx-compose-italic',
            strikethrough: 'mx-compose-strike',
          },
          list: { checklist: 'mx-compose-checklist' },
          code: 'mx-compose-code-block',
        },
        editorState:
          initialState ||
          (initialHtml !== undefined ? seedHtml(initialHtml) : seedText(initialText ?? '')),
        onError(error) {
          throw error;
        },
      }}
    >
      {editable !== undefined && <EditorEditability editable={editable} />}
      <RichTextFormatting id={formatId} docked={formatting} />
      <div className="mx-compose-edit-surface">
        <RichTextPlugin
          contentEditable={<ContentEditable className="mx-compose-content" aria-label={bodyLabel} />}
          placeholder={<span className="mx-compose-placeholder">{placeholder}</span>}
          ErrorBoundary={LexicalErrorBoundary}
        />
      </div>
      <RichTextPaste
        onFiles={onPasteFiles}
        onPendingChange={(imagePending) => onChange({ imagePending })}
      />
      {onSubmit && <SubmitOnEnter onSubmit={onSubmit} />}
      <HistoryPlugin />
      <ListPlugin />
      <CheckListPlugin />
      <LinkPlugin validateUrl={(value) => Boolean(safeRichLink(value))} />
      <RichTextLinkPreview />
      <OnChangePlugin
        ignoreSelectionChange
        onChange={(state) => {
          const body = state.read(() => $getRoot().getTextContent());
          if (!deferSerialization) {
            onChange({ body, editorState: JSON.stringify(state.toJSON()) });
            return;
          }
          // Lexical's callback supplies the immutable state for this edit.
          // Consumers that already debounce persistence can serialize that exact
          // state at flush/send time without traversing it on every keystroke.
          let serialized: string | undefined;
          let hasImages: boolean | undefined;
          onChange({ body }, {
            serialize: () => serialized ??= JSON.stringify(state.toJSON()),
            hasInlineImages: () => hasImages ??= state.read(() => $nodesOfType(RichImageNode).length > 0),
          });
        }}
      />
    </LexicalComposer>
    </RichTextMailImageSourceContext.Provider>
  );
}
