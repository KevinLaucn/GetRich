export const defaultWorkspaceFont = 'harmony' as const;

export const workspaceFontOptions = [
  { value: defaultWorkspaceFont, label: 'HarmonyOS Sans SC' },
  { value: 'pingfang-sc', label: 'PingFang SC' },
  { value: 'microsoft-yahei', label: 'Microsoft YaHei' },
  { value: 'noto-sans-sc', label: 'Noto Sans SC' },
  { value: 'noto-serif-sc', label: 'Noto Serif SC' },
  { value: 'lxgw-wenkai', label: 'LXGW WenKai' },
  { value: 'system', label: '跟随设备' },
] as const;

export type WorkspaceFontId = (typeof workspaceFontOptions)[number]['value'];

export interface WorkspaceFontOption {
  readonly value: WorkspaceFontId;
  readonly label: string;
}

export function normalizeWorkspaceFont(value: unknown): WorkspaceFontId {
  const matched = workspaceFontOptions.find((option) => option.value === value);
  return matched ? matched.value : defaultWorkspaceFont;
}
