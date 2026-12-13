import { useEffect } from 'react';
import { COMMAND_PRIORITY_HIGH, KEY_ENTER_COMMAND, $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { LinkPlugin } from '@lexical/react/LexicalLinkPlugin';
import { ListPlugin } from '@lexical/react/LexicalListPlugin';
import { CheckListPlugin } from '@lexical/react/LexicalCheckListPlugin';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { AutoFocusPlugin } from '@lexical/react/LexicalAutoFocusPlugin';
import { RichTextPaste } from './RichTextPaste';
import { safeRichLink } from './safe-rich-html';
import { richTextEditorNodes } from './rich-text-content';
import { RichTextLinkPreview } from './RichTextLinkPreview';
import { RichTextFormatting } from './RichTextFormatting';

function seedText(text) {
  return () => {
    const paragraph = $createParagraphNode();
    text.split(/\r?\n/).forEach((line, index) => {
      if (index) paragraph.append($createLineBreakNode());
      if (line) paragraph.append($createTextNode(line));
    });
    $getRoot().append(paragraph);
  };
}

function SubmitOnEnter({ onSubmit }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    if (!onSubmit) return;
    return editor.registerCommand(KEY_ENTER_COMMAND, (event) => {
      if (!event || event.shiftKey || event.isComposing || event.keyCode === 229) return false;
      event.preventDefault();
      onSubmit();
      return true;
    }, COMMAND_PRIORITY_HIGH);
  }, [editor, onSubmit]);
  return null;
}

function EditorEditability({ editable }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => editor.setEditable(editable), [editor, editable]);
  return null;
}

export default function RichTextEditor({
  initialText,
  initialState,
  onChange,
  placeholder,
  autoFocus,
  formatting,
  formatId,
  bodyLabel = '邮件正文',
  onSubmit,
  onPasteFiles,
  namespace = 'facai-mail',
  editable,
}) {
  return (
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
        editorState: initialState || seedText(initialText ?? ''),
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
      <RichTextPaste onFiles={onPasteFiles} onPendingChange={(imagePending) => onChange({ imagePending })} />
      {onSubmit && <SubmitOnEnter onSubmit={onSubmit} />}
      {autoFocus && <AutoFocusPlugin />}
      <HistoryPlugin />
      <ListPlugin />
      <CheckListPlugin />
      <LinkPlugin validateUrl={(value) => Boolean(safeRichLink(value))} />
      <RichTextLinkPreview />
      <OnChangePlugin
        ignoreSelectionChange
        onChange={(state) => {
          const body = state.read(() => $getRoot().getTextContent());
          onChange({ body, editorState: JSON.stringify(state.toJSON()) });
        }}
      />
    </LexicalComposer>
  );
}
