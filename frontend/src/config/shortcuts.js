export const GLOBAL_SEARCH_KEY = 'k';

const detail = [
  { key: 'e', action: 'archive', label: '归档 / 恢复收件箱', keys: ['E'] },
  { key: '#', action: 'trash', label: '删除 / 恢复邮件', keys: ['Shift', '3'] },
  { key: 'b', action: 'snooze', label: '稍后处理', keys: ['B'] },
  { key: 'm', action: 'mute', label: '静音 / 取消静音', keys: ['M'] },
  { key: 'r', action: 'reply', label: '回复', keys: ['R'] },
  { key: 'f', action: 'forward', label: '转发', keys: ['F'] },
  { key: 'U', action: 'unread', label: '切换已读状态', keys: ['Shift', 'U'] },
  { key: 'T', action: 'task', label: '切换本地待办', keys: ['Shift', 'T'] },
  { key: 'o', action: 'popout', label: '在新窗口打开', keys: ['O'] },
  { key: 'l', action: 'labels', label: '展开标签菜单', keys: ['L'] },
  { key: 's', action: 'star', label: '收藏 / 取消收藏', keys: ['S'] },
];

export const MAIL_DETAIL_SHORTCUTS = Object.fromEntries([
  ...detail.map(({ key, action }) => [key, action]),
  ['a', 'reply'],
]);

export const WORKSPACE_SHORTCUT_COLUMNS = [
  [
    {
      section: '工作台',
      entries: [{ label: '全局搜索', keys: ['Ctrl', GLOBAL_SEARCH_KEY.toUpperCase()] }],
    },
    {
      section: '邮件列表',
      entries: [
        { label: '全选当前列表', keys: ['Ctrl', 'A'] },
        { label: '打开批量操作（选中后）', keys: ['Ctrl', 'K'] },
        { label: '取消多选', keys: ['Esc'] },
        { label: '打开邮件行菜单', keys: ['Shift', 'F10'] },
        { label: '切换已读状态', keys: ['U'] },
        { label: '收藏 / 取消收藏', keys: ['S'] },
        { label: '复制本地预览链接', keys: ['Ctrl', 'C'] },
        { label: '在新窗口打开', keys: ['Shift', 'Enter'] },
        { label: '移到废纸篓', keys: ['Delete'] },
      ],
    },
    {
      section: '写邮件 · 正文',
      entries: [
        { label: '加粗', keys: ['Ctrl', 'B'] },
        { label: '斜体', keys: ['Ctrl', 'I'] },
        { label: '撤销', keys: ['Ctrl', 'Z'] },
      ],
    },
  ],
  [{ section: '邮件详情', entries: detail }],
];
