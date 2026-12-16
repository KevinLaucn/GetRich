import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import {
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import {
  $createParagraphNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $setSelection,
  FORMAT_TEXT_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  type ElementNode,
  type LexicalCommand,
  type RangeSelection,
  type TextFormatType,
} from 'lexical';
import { $createCodeNode, $isCodeNode } from '@lexical/code-core';
import { $isLinkNode, TOGGLE_LINK_COMMAND } from '@lexical/link';
import {
  $isListNode,
  INSERT_CHECK_LIST_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  REMOVE_LIST_COMMAND,
} from '@lexical/list';
import {
  $createHeadingNode,
  $createQuoteNode,
  $isHeadingNode,
  $isQuoteNode,
} from '@lexical/rich-text';
import { $setBlocksType } from '@lexical/selection';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import {
  Bold,
  ChevronDown,
  Code,
  Ellipsis,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  PaintRoller,
  Quote,
  SquareCode,
  Strikethrough,
  Type,
  Unlink,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ItemActions } from '@/components/ui/item';
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent } from '@/components/ui/popover';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { wholeRichLink } from './rich-text-auto-link';

const TypedButton = Button as ComponentType<
  ComponentPropsWithoutRef<'button'> & { variant?: string; size?: string }
>;
const TypedItemActions = ItemActions as ComponentType<ComponentPropsWithoutRef<'div'>>;
const TypedDropdownMenu = DropdownMenu as ComponentType<{
  modal?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}>;
const TypedDropdownMenuRadioGroup = DropdownMenuRadioGroup as ComponentType<{
  value?: string;
  children?: ReactNode;
}>;
const TypedDropdownMenuTrigger = DropdownMenuTrigger as ComponentType<
  ComponentPropsWithoutRef<'button'>
>;
const TypedPopover = Popover as ComponentType<{
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}>;
const TypedPopoverContent = PopoverContent as ComponentType<
  ComponentPropsWithoutRef<'div'> & {
    anchor?: SelectionAnchor | null;
    align?: 'start' | 'center' | 'end';
    initialFocus?: boolean;
    finalFocus?: boolean;
    'data-editor-selection-menu'?: string;
  }
>;

type FormatIcon = ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
type InlineTool = readonly [TextFormatType, string, FormatIcon, string?];
type BlockTool = readonly [
  string,
  string,
  FormatIcon,
  LexicalCommand<void> | null,
  (() => ElementNode)?,
];

interface SelectionAnchor {
  contextElement: Element;
  getBoundingClientRect: () => DOMRect;
}

const textTools: readonly InlineTool[] = [
  ['bold', '粗体', Bold, 'Ctrl+B'],
  ['italic', '斜体', Italic, 'Ctrl+I'],
  ['strikethrough', '删除线', Strikethrough],
  ['code', '行内代码', Code],
  ['highlight', '高亮', PaintRoller],
];
const blockTools: readonly BlockTool[] = [
  ['bullet', '项目符号列表', List, INSERT_UNORDERED_LIST_COMMAND],
  ['number', '编号列表', ListOrdered, INSERT_ORDERED_LIST_COMMAND],
  ['check', '勾选清单', ListChecks, INSERT_CHECK_LIST_COMMAND],
  ['quote', '引用', Quote, null, $createQuoteNode],
];
const blockOptions: readonly BlockTool[] = [
  ['paragraph', '正文', Type, null, $createParagraphNode],
  ['h1', '一级标题', Heading1, null, () => $createHeadingNode('h1')],
  ['h2', '二级标题', Heading2, null, () => $createHeadingNode('h2')],
  ['h3', '三级标题', Heading3, null, () => $createHeadingNode('h3')],
  ...blockTools.slice(0, 3),
  ['code-block', '代码块', SquareCode, null, $createCodeNode],
  blockTools[3],
];
const revealDelay = 100;
const menuScope = '[data-editor-selection-menu]';
const keepSelection = (event: ReactMouseEvent<HTMLElement>) => event.preventDefault();

function activeBlock(selection: RangeSelection): string {
  let node = selection.anchor.getNode() as ReturnType<RangeSelection['anchor']['getNode']> | null;
  while (node) {
    if ($isListNode(node)) return node.getListType();
    if ($isQuoteNode(node)) return 'quote';
    if ($isHeadingNode(node)) return node.getTag();
    if ($isCodeNode(node)) return 'code-block';
    node = node.getParent();
  }
  return 'paragraph';
}

function arrowKeys(event: ReactKeyboardEvent<HTMLDivElement>) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
  const index = event.target instanceof HTMLButtonElement ? buttons.indexOf(event.target) : -1;
  if (index < 0) return;
  event.preventDefault();
  const offset = event.key === 'ArrowLeft' ? -1 : 1;
  buttons[
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (index + offset + buttons.length) % buttons.length
  ]?.focus();
}

function linkInSelection(selection: RangeSelection): boolean {
  return selection.getNodes().some((node) => $isLinkNode(node) || $isLinkNode(node.getParent()));
}

export interface RichTextFormattingProps {
  id?: string;
  docked?: boolean;
}

export function RichTextFormatting({ id, docked }: RichTextFormattingProps) {
  const [editor] = useLexicalComposerContext();
  const lastSelection = useRef<RangeSelection | null>(null);
  const selectedRange = useRef<RangeSelection | null>(null);
  const [formats, setFormats] = useState('');
  const [block, setBlock] = useState('paragraph');
  const [linked, setLinked] = useState(false);
  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null);
  const [linkEntry, setLinkEntry] = useState(false);
  const [url, setUrl] = useState('');
  const [linkError, setLinkError] = useState(false);
  const hold = useRef(false);
  const selectionSuppressed = useRef(false);

  function close() {
    hold.current = false;
    setLinkEntry(false);
    setAnchor(null);
  }

  useEffect(() => {
    function sync() {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return;
      lastSelection.current = selection.clone();
      if (!selection.isCollapsed()) selectedRange.current = selection.clone();
      setFormats(
        textTools
          .map(([value]) => value)
          .filter((value) => selection.hasFormat(value))
          .join(' '),
      );
      setBlock(activeBlock(selection));
      setLinked(linkInSelection(selection));
    }
    editor.getEditorState().read(sync);
    return editor.registerUpdateListener(({ editorState }) => editorState.read(sync));
  }, [editor]);

  useEffect(() => {
    const win = editor.getRootElement()?.ownerDocument.defaultView;
    if (!anchor || !win) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      selectionSuppressed.current = true;
      close();
    }
    win.addEventListener('keydown', escape, true);
    return () => win.removeEventListener('keydown', escape, true);
  }, [anchor, editor]);

  useEffect(
    () =>
      editor.registerRootListener((root) => {
        if (!root) return;
        const rootEl = root;
        const doc = rootEl.ownerDocument;
        const win = doc.defaultView;
        if (!win) return;
        let down = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const isMenu = (target: EventTarget | null) =>
          target instanceof Element && target.closest(menuScope);
        function refresh() {
          clearTimeout(timer);
          if (down || hold.current || selectionSuppressed.current || isMenu(doc.activeElement))
            return;
          const selection = doc.getSelection();
          if (
            !win?.matchMedia('(hover: hover) and (pointer: fine)').matches ||
            !rootEl.contains(doc.activeElement) ||
            !selection?.rangeCount ||
            selection.isCollapsed ||
            !rootEl.contains(selection.anchorNode) ||
            !rootEl.contains(selection.focusNode) ||
            !selection.toString().trim()
          ) {
            setAnchor(null);
            return;
          }
          timer = setTimeout(() => {
            const next = doc.getSelection();
            if (
              !next?.rangeCount ||
              next.isCollapsed ||
              hold.current ||
              !rootEl.contains(next.anchorNode) ||
              !rootEl.contains(next.focusNode)
            )
              return;
            const range = next.getRangeAt(0).cloneRange();
            setAnchor({
              contextElement: rootEl,
              getBoundingClientRect: () => range.getBoundingClientRect(),
            });
          }, revealDelay);
        }
        function pointerDown(event: PointerEvent) {
          if (isMenu(event.target)) return;
          if (event.target instanceof Node && rootEl.contains(event.target)) {
            selectionSuppressed.current = false;
            down = true;
            clearTimeout(timer);
            setAnchor(null);
          } else close();
        }
        function pointerUp() {
          if (!down) return;
          down = false;
          refresh();
        }
        function focusIn(event: FocusEvent) {
          if (
            !(event.target instanceof Node && rootEl.contains(event.target)) &&
            !isMenu(event.target)
          )
            close();
        }
        function resumeSelection(event: KeyboardEvent) {
          if (event.key !== 'Escape') selectionSuppressed.current = false;
        }
        doc.addEventListener('selectionchange', refresh);
        doc.addEventListener('pointerdown', pointerDown, true);
        doc.addEventListener('pointerup', pointerUp, true);
        doc.addEventListener('pointercancel', pointerUp, true);
        doc.addEventListener('focusin', focusIn);
        rootEl.addEventListener('keydown', resumeSelection);
        return () => {
          clearTimeout(timer);
          doc.removeEventListener('selectionchange', refresh);
          doc.removeEventListener('pointerdown', pointerDown, true);
          doc.removeEventListener('pointerup', pointerUp, true);
          doc.removeEventListener('pointercancel', pointerUp, true);
          doc.removeEventListener('focusin', focusIn);
          rootEl.removeEventListener('keydown', resumeSelection);
        };
      }),
    [editor],
  );

  function act(fn: (selection: RangeSelection) => void, floating = false) {
    const root = editor.getRootElement();
    const keepDOMSelection = root?.contains(root.ownerDocument.activeElement);
    editor.update(
      () => {
        if (floating && selectedRange.current) $setSelection(selectedRange.current.clone());
        else if (!$isRangeSelection($getSelection())) {
          if (lastSelection.current) $setSelection(lastSelection.current.clone());
          else $getRoot().selectEnd();
        }
        const selection = $getSelection();
        if ($isRangeSelection(selection)) fn(selection);
      },
      keepDOMSelection ? undefined : { tag: SKIP_DOM_SELECTION_TAG },
    );
  }

  function applyInline(value: TextFormatType, floating = false) {
    act(() => {
      editor.dispatchCommand(FORMAT_TEXT_COMMAND, value);
    }, floating);
  }

  function applyBlock(
    [value, , , command, createNode]: BlockTool,
    floating = false,
  ) {
    act((selection) => {
      const current = activeBlock(selection);
      if (createNode) {
        $setBlocksType(selection, () => (current === value ? $createParagraphNode() : createNode()));
      } else if (command) {
        editor.dispatchCommand(current === value ? REMOVE_LIST_COMMAND : command, undefined);
      }
    }, floating);
  }

  function renderInlineButton(tool: InlineTool, floating = false) {
    const [value, label, Icon, shortcut] = tool;
    return (
      <ActionTooltip
        key={value}
        label={label}
        shortcut={shortcut}
        trigger={
          <WorkspaceAction
            type="button"
            className="mx-detail-action mx-thread-action mx-format-action"
            aria-label={label}
            aria-pressed={formats.split(' ').includes(value)}
            onMouseDown={keepSelection}
            onClick={() => applyInline(value, floating)}
          >
            <Icon className="size-3.5" aria-hidden="true" />
          </WorkspaceAction>
        }
      />
    );
  }

  function renderBlockButton(tool: BlockTool) {
    const [value, label, Icon] = tool;
    return (
      <ActionTooltip
        key={value}
        label={label}
        trigger={
          <WorkspaceAction
            type="button"
            className="mx-detail-action mx-thread-action mx-format-action"
            aria-label={label}
            aria-pressed={block === value}
            onMouseDown={keepSelection}
            onClick={() => applyBlock(tool)}
          >
            <Icon className="size-3.5" aria-hidden="true" />
          </WorkspaceAction>
        }
      />
    );
  }

  function toggleLink() {
    if (linked) {
      act(() => editor.dispatchCommand(TOGGLE_LINK_COMMAND, null), true);
      return;
    }
    hold.current = true;
    setUrl('');
    setLinkError(false);
    setLinkEntry(true);
  }

  function dismissLink() {
    // Applying or cancelling keeps the editor selection; don't reopen its toolbar
    // until the user selects again or interacts with the editor.
    selectionSuppressed.current = true;
    close();
  }

  function saveLink() {
    const href = wholeRichLink(url);
    if (!href) {
      setLinkError(true);
      return;
    }
    act(() => editor.dispatchCommand(TOGGLE_LINK_COMMAND, href), true);
    dismissLink();
  }

  const type = blockOptions.find(([value]) => value === block)?.[1] || '正文';

  return (
    <>
      {docked && (
        <div
          id={id}
          role="toolbar"
          aria-label="文本格式"
          className="mx-compose-formatting"
          onKeyDown={arrowKeys}
        >
          {textTools.slice(0, 4).map((tool) => renderInlineButton(tool))}
          <span className="mx-compose-format-divider" aria-hidden="true" />
          {blockTools.map((tool) => renderBlockButton(tool))}
        </div>
      )}
      <TypedPopover
        open={Boolean(anchor)}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        {anchor && (
          <TypedPopoverContent
            anchor={anchor}
            align="start"
            initialFocus={false}
            finalFocus={false}
            data-editor-selection-menu=""
            className={linkEntry ? 'w-72' : 'w-fit p-1'}
          >
            {linkEntry ? (
              <div className="grid gap-2" aria-label="插入链接">
                <WorkspaceInput
                  leadingIcon={Link2}
                  appearance="surface"
                  value={url}
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="链接地址"
                  aria-invalid={linkError || undefined}
                  placeholder="输入网址或邮箱"
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setLinkError(false);
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key !== 'Enter' ||
                      ('isComposing' in event && Boolean(event.isComposing)) ||
                      event.nativeEvent.isComposing ||
                      event.nativeEvent.keyCode === 229
                    )
                      return;
                    event.preventDefault();
                    saveLink();
                  }}
                />
                {linkError && (
                  <span role="alert" className="text-xs text-destructive">
                    请输入有效的网址或邮箱。
                  </span>
                )}
                <TypedItemActions className="justify-end">
                  <TypedButton type="button" size="xs" variant="outline" onClick={dismissLink}>
                    取消
                  </TypedButton>
                  <TypedButton type="button" size="xs" onClick={saveLink}>
                    应用
                  </TypedButton>
                </TypedItemActions>
              </div>
            ) : (
              <div
                role="toolbar"
                aria-label="选中文字格式"
                className="mx-compose-selection-toolbar"
                onKeyDown={arrowKeys}
              >
                {textTools.slice(0, 2).map((tool) => renderInlineButton(tool, true))}
                <ActionTooltip
                  label={linked ? '移除链接' : '添加链接'}
                  trigger={
                    <WorkspaceAction
                      type="button"
                      aria-label={linked ? '移除链接' : '添加链接'}
                      className="mx-detail-action mx-thread-action"
                      onMouseDown={keepSelection}
                      onClick={toggleLink}
                    >
                      {linked ? (
                        <Unlink className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Link2 className="size-3.5" aria-hidden="true" />
                      )}
                    </WorkspaceAction>
                  }
                />
                <TypedDropdownMenu
                  modal={false}
                  onOpenChange={(open) => {
                    hold.current = open;
                  }}
                >
                  <TypedDropdownMenuTrigger
                    type="button"
                    className="mx-detail-action mx-thread-action"
                    aria-label="更多文本格式"
                  >
                    <Ellipsis className="size-3.5" aria-hidden="true" />
                  </TypedDropdownMenuTrigger>
                  <WorkspaceMenuContent
                    data-editor-selection-menu=""
                    className="min-w-0 w-max p-1"
                    styledRows={false}
                    aria-label="更多文本格式"
                  >
                    <div className="mx-compose-selection-toolbar">
                      {textTools.slice(2).map((tool) => renderInlineButton(tool, true))}
                    </div>
                  </WorkspaceMenuContent>
                </TypedDropdownMenu>
                <span className="mx-compose-format-divider" aria-hidden="true" />
                <TypedDropdownMenu
                  modal={false}
                  onOpenChange={(open) => {
                    hold.current = open;
                  }}
                >
                  <TypedDropdownMenuTrigger
                    type="button"
                    className="mx-compose-block-trigger"
                    aria-label={`段落格式：${type}`}
                  >
                    {type} <ChevronDown className="size-3.5" aria-hidden="true" />
                  </TypedDropdownMenuTrigger>
                  <WorkspaceMenuContent
                    data-editor-selection-menu=""
                    className="w-max"
                    aria-label="段落格式"
                  >
                    <TypedDropdownMenuRadioGroup value={block}>
                      {blockOptions.map((tool) => {
                        const [value, title, Icon] = tool;
                        return (
                          <WorkspaceMenuItem
                            key={value}
                            value={value}
                            rowId={value}
                            kind="radio"
                            label={title}
                            icon={Icon}
                            closeOnClick
                            onClick={() => {
                              applyBlock(tool, true);
                              close();
                            }}
                          />
                        );
                      })}
                    </TypedDropdownMenuRadioGroup>
                  </WorkspaceMenuContent>
                </TypedDropdownMenu>
              </div>
            )}
          </TypedPopoverContent>
        )}
      </TypedPopover>
    </>
  );
}
