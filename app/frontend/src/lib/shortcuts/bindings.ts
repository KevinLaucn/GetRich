export type ShortcutKey = string;

export interface ShortcutBindingOptions {
  mod?: boolean;
  eventKey?: string;
  hint?: string;
  aliases?: readonly (readonly ShortcutKey[])[];
}

export interface ShortcutBinding extends ShortcutBindingOptions {
  label: string;
  keys: readonly ShortcutKey[];
}

export interface ShortcutGroup {
  section: string;
  entries: ShortcutBinding[];
  readOnlyEntries?: ShortcutBinding[];
  mailWriteOnly?: boolean;
}

// Windows labels are also the canonical bindings. Mod aliases allow Cmd on Mac
// where the original action supported it.
const binding = (
  label: string,
  keys: readonly ShortcutKey[],
  options: ShortcutBindingOptions = {},
): ShortcutBinding => ({ label, keys, ...options });

// Base UI owns dialog dismissal, including nesting and IME handling.
export const dialogDismissBinding = binding('关闭当前弹窗', ['Esc']);

export const workspaceBindings = {
  search: binding('全局搜索', ['Ctrl', 'K'], { mod: true }),
  help: binding('显示快捷键', ['Shift', '/'], { eventKey: '?', hint: '?' }),
};
export const mailNavigationBindings = {
  next: binding('移到下一封', ['J'], { aliases: [['ArrowDown']] }),
  previous: binding('移到上一封', ['K'], { aliases: [['ArrowUp']] }),
  open: binding('打开当前邮件', ['Enter']),
  back: binding('邮件详情返回列表', ['Esc']),
  search: binding('搜索邮件', ['Ctrl', 'F'], { mod: true }),
};
export const composerBindings = {
  submit: binding('发送 / 保存便签', ['Enter']),
  newline: binding('换行', ['Shift', 'Enter']),
};
export const mailListBindings = {
  selectAll: binding('全选当前列表', ['Ctrl', 'A'], { mod: true }),
  bulkMenu: binding('打开批量操作（选中后）', ['Ctrl', 'K'], { mod: true }),
  clear: binding('取消多选', ['Esc']),
};
export const mailRowBindings = {
  menu: binding('打开邮件行菜单', ['Shift', 'F10'], { aliases: [['ContextMenu']] }),
  unread: binding('切换已读状态', ['U']),
  star: binding('收藏 / 取消收藏', ['S']),
  copyLink: binding('复制本地预览链接', ['Ctrl', 'C']),
  popout: binding('在新窗口打开', ['Shift', 'Enter']),
  trash: binding('移到废纸篓', ['Delete']),
};
export const mailDetailBindings = {
  archive: binding('归档 / 恢复收件箱', ['E']),
  trash: binding('删除 / 恢复邮件', ['Shift', '3'], { eventKey: '#', hint: '#' }),
  snooze: binding('稍后处理', ['B']),
  mute: binding('静音 / 取消静音', ['M']),
  reply: binding('回复', ['R'], { aliases: [['A']] }),
  forward: binding('转发', ['F']),
  unread: binding('切换已读状态', ['Shift', 'U']),
  task: binding('切换本地待办', ['Shift', 'T']),
  popout: binding('在新窗口打开', ['O']),
  labels: binding('展开标签菜单', ['L']),
  star: binding('收藏 / 取消收藏', ['S']),
};
export const mailThreadBindings = {
  reply: { ...mailDetailBindings.reply, aliases: [] },
  forward: mailDetailBindings.forward,
};
// Lexical owns editor key events. These are help labels, not application listeners.
const editorBindings = [
  binding('加粗', ['Ctrl', 'B']),
  binding('斜体', ['Ctrl', 'I']),
  binding('撤销', ['Ctrl', 'Z']),
];

const ariaShortcutKeyMap: Record<string, string> = {
  Ctrl: 'Control',
  Esc: 'Escape',
};

export function shortcutHint(binding: ShortcutBinding, separator = ' + '): string {
  return binding.hint ?? binding.keys.join(separator);
}

export function ariaShortcut(binding: ShortcutBinding): string {
  return binding.keys.map((key) => ariaShortcutKeyMap[key] ?? key).join('+');
}

export const WORKSPACE_SHORTCUT_COLUMNS: ShortcutGroup[][] = [
  [
    { section: '工作台', entries: [...Object.values(workspaceBindings), dialogDismissBinding] },
    {
      section: '邮件列表',
      readOnlyEntries: [...Object.values(mailNavigationBindings), mailRowBindings.menu],
      entries: [
        ...Object.values(mailNavigationBindings),
        ...Object.values(mailListBindings),
        ...Object.values(mailRowBindings),
      ],
    },
    { section: '写邮件 · 正文', entries: editorBindings, mailWriteOnly: true },
    { section: '聊天 · 输入', entries: Object.values(composerBindings) },
  ],
  [{ section: '邮件详情', entries: Object.values(mailDetailBindings) }],
];

export function workspaceShortcutColumns(readOnlyMail?: boolean): ShortcutGroup[][] {
  if (!readOnlyMail) return WORKSPACE_SHORTCUT_COLUMNS;
  return [
    WORKSPACE_SHORTCUT_COLUMNS[0].flatMap((group) => {
      if (group.mailWriteOnly) return [];
      return [group.readOnlyEntries ? { ...group, entries: group.readOnlyEntries } : group];
    }),
  ];
}
