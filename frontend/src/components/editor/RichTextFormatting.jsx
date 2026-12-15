import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { useEffect, useRef, useState } from 'react';
import {
  $createParagraphNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $setSelection,
  FORMAT_TEXT_COMMAND,
  SKIP_DOM_SELECTION_TAG,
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

const textTools = [
  ['bold', '粗体', Bold, 'Ctrl+B'],
  ['italic', '斜体', Italic, 'Ctrl+I'],
  ['strikethrough', '删除线', Strikethrough],
  ['code', '行内代码', Code],
  ['highlight', '高亮', PaintRoller],
];
const blockTools = [
  ['bullet', '项目符号列表', List, INSERT_UNORDERED_LIST_COMMAND],
  ['number', '编号列表', ListOrdered, INSERT_ORDERED_LIST_COMMAND],
  ['check', '勾选清单', ListChecks, INSERT_CHECK_LIST_COMMAND],
  ['quote', '引用', Quote, null, $createQuoteNode],
];
const blockOptions = [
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
const keepSelection = (event) => event.preventDefault();

function activeBlock(selection) {
  let node = selection.anchor.getNode();
  while (node) {
    if ($isListNode(node)) return node.getListType();
    if ($isQuoteNode(node)) return 'quote';
    if ($isHeadingNode(node)) return node.getTag();
    if ($isCodeNode(node)) return 'code-block';
    node = node.getParent();
  }
  return 'paragraph';
}

function arrowKeys(event) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
  const index = buttons.indexOf(event.target);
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

function linkInSelection(selection) {
  return selection.getNodes().some((node) => $isLinkNode(node) || $isLinkNode(node.getParent()));
}

export function RichTextFormatting({ id, docked }) {
  const [editor] = useLexicalComposerContext();
  const lastSelection = useRef(null);
  const selectedRange = useRef(null);
  const [formats, setFormats] = useState('');
  const [block, setBlock] = useState('paragraph');
  const [linked, setLinked] = useState(false);
  const [anchor, setAnchor] = useState(null);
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
    function escape(event) {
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
        const doc = root.ownerDocument;
        const win = doc.defaultView;
        let down = false;
        let timer;
        const isMenu = (target) => target instanceof Element && target.closest(menuScope);
        function refresh() {
          clearTimeout(timer);
          if (down || hold.current || selectionSuppressed.current || isMenu(doc.activeElement))
            return;
          const selection = doc.getSelection();
          if (
            !win.matchMedia('(hover: hover) and (pointer: fine)').matches ||
            !root.contains(doc.activeElement) ||
            !selection?.rangeCount ||
            selection.isCollapsed ||
            !root.contains(selection.anchorNode) ||
            !root.contains(selection.focusNode) ||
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
              !root.contains(next.anchorNode) ||
              !root.contains(next.focusNode)
            )
              return;
            const range = next.getRangeAt(0).cloneRange();
            setAnchor({
              contextElement: root,
              getBoundingClientRect: () => range.getBoundingClientRect(),
            });
          }, revealDelay);
        }
        function pointerDown(event) {
          if (isMenu(event.target)) return;
          if (root.contains(event.target)) {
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
        function focusIn(event) {
          if (!root.contains(event.target) && !isMenu(event.target)) close();
        }
        function resumeSelection(event) {
          if (event.key !== 'Escape') selectionSuppressed.current = false;
        }
        doc.addEventListener('selectionchange', refresh);
        doc.addEventListener('pointerdown', pointerDown, true);
        doc.addEventListener('pointerup', pointerUp, true);
        doc.addEventListener('pointercancel', pointerUp, true);
        doc.addEventListener('focusin', focusIn);
        root.addEventListener('keydown', resumeSelection);
        return () => {
          clearTimeout(timer);
          doc.removeEventListener('selectionchange', refresh);
          doc.removeEventListener('pointerdown', pointerDown, true);
          doc.removeEventListener('pointerup', pointerUp, true);
          doc.removeEventListener('pointercancel', pointerUp, true);
          doc.removeEventListener('focusin', focusIn);
          root.removeEventListener('keydown', resumeSelection);
        };
      }),
    [editor],
  );

  function act(fn, floating = false) {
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

  function apply([value, , , command, createNode], inline, floating) {
    act((selection) => {
      const current = activeBlock(selection);
      if (inline) editor.dispatchCommand(FORMAT_TEXT_COMMAND, value);
      else if (createNode) {
        $setBlocksType(selection, current === value ? $createParagraphNode : createNode);
      } else editor.dispatchCommand(current === value ? REMOVE_LIST_COMMAND : command, undefined);
    }, floating);
  }

  function button(tool, inline, floating = false) {
    const [value, label, Icon, shortcut] = tool;
    return (
      <ActionTooltip
        key={value}
        label={label}
        shortcut={inline ? shortcut : undefined}
        trigger={
          <WorkspaceAction
            type="button"
            className="mx-detail-action mx-thread-action mx-format-action"
            aria-label={label}
            aria-pressed={inline ? formats.split(' ').includes(value) : block === value}
            onMouseDown={keepSelection}
            onClick={() => apply(tool, inline, floating)}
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
          {textTools.slice(0, 4).map((tool) => button(tool, true))}
          <span className="mx-compose-format-divider" aria-hidden="true" />
          {blockTools.map((tool) => button(tool, false))}
        </div>
      )}
      <Popover
        open={Boolean(anchor)}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        {anchor && (
          <PopoverContent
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
                      event.isComposing ||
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
                <ItemActions className="justify-end">
                  <Button type="button" size="xs" variant="outline" onClick={dismissLink}>
                    取消
                  </Button>
                  <Button type="button" size="xs" onClick={saveLink}>
                    应用
                  </Button>
                </ItemActions>
              </div>
            ) : (
              <div
                role="toolbar"
                aria-label="选中文字格式"
                className="mx-compose-selection-toolbar"
                onKeyDown={arrowKeys}
              >
                {textTools.slice(0, 2).map((tool) => button(tool, true, true))}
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
                <DropdownMenu
                  modal={false}
                  onOpenChange={(open) => {
                    hold.current = open;
                  }}
                >
                  <DropdownMenuTrigger
                    type="button"
                    className="mx-detail-action mx-thread-action"
                    aria-label="更多文本格式"
                  >
                    <Ellipsis className="size-3.5" aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <WorkspaceMenuContent
                    data-editor-selection-menu=""
                    className="min-w-0 w-max p-1"
                    glide={false}
                    aria-label="更多文本格式"
                  >
                    <div className="mx-compose-selection-toolbar">
                      {textTools.slice(2).map((tool) => button(tool, true, true))}
                    </div>
                  </WorkspaceMenuContent>
                </DropdownMenu>
                <span className="mx-compose-format-divider" aria-hidden="true" />
                <DropdownMenu
                  modal={false}
                  onOpenChange={(open) => {
                    hold.current = open;
                  }}
                >
                  <DropdownMenuTrigger
                    type="button"
                    className="mx-compose-block-trigger"
                    aria-label={`段落格式：${type}`}
                  >
                    {type} <ChevronDown className="size-3.5" aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <WorkspaceMenuContent
                    data-editor-selection-menu=""
                    className="w-max"
                    aria-label="段落格式"
                  >
                    <DropdownMenuRadioGroup value={block}>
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
                              apply(tool, false, true);
                              close();
                            }}
                          />
                        );
                      })}
                    </DropdownMenuRadioGroup>
                  </WorkspaceMenuContent>
                </DropdownMenu>
              </div>
            )}
          </PopoverContent>
        )}
      </Popover>
    </>
  );
}
