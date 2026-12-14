export const defaultWorkspaceFont = 'harmony';

export const workspaceFontOptions = [
  { value: defaultWorkspaceFont, label: 'HarmonyOS Sans SC' },
  { value: 'pingfang-sc', label: 'PingFang SC' },
  { value: 'microsoft-yahei', label: 'Microsoft YaHei' },
  { value: 'noto-sans-sc', label: 'Noto Sans SC' },
  { value: 'noto-serif-sc', label: 'Noto Serif SC' },
  { value: 'lxgw-wenkai', label: 'LXGW WenKai' },
  { value: 'system', label: '跟随设备' },
];

export function normalizeWorkspaceFont(value) {
  return workspaceFontOptions.some((option) => option.value === value)
    ? value
    : defaultWorkspaceFont;
}
