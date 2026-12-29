export declare const signInPath = '/sign-in';
export declare const publicDocumentPaths: Readonly<{
  privacy: '/privacy';
  terms: '/terms';
  dataDeletion: '/data-deletion';
}>;
export declare const workspaceRoot = '/app';
export declare const workspacePaths: Readonly<{
  home: string;
  mail: string;
  chat: string;
  contacts: string;
  tasks: string;
  tools: string;
  settings: string;
}>;
export declare const toolPaths: Readonly<{
  shippingRates: string;
  webdav: string;
  vault: string;
}>;
export declare function isToolPath(path: string): boolean;
export declare function taskDetailPath(taskId: string): string;
export declare function taskIdFromLocation(path: string, search: string): string | null;
export declare function workspaceSettingsPath(section: string): string;
export declare function isCrmRecordId(id: unknown): id is string;
export declare const contactDetailTabs: readonly ['overview', 'mail', 'files', 'tasks'];
export declare function normalizeContactDetailTab(
  tab: unknown,
): 'overview' | 'mail' | 'files' | 'tasks';
export declare function contactDetailPath(
  id: string,
  tab?: 'overview' | 'mail' | 'files' | 'tasks',
  kind?: 'contact' | 'company',
): string;
export declare function contactDetailFromPath(
  path: string,
): { kind: 'contact' | 'company'; id: string } | null;
export declare function isMailThreadId(id: unknown): id is string;
export declare function mailThreadPath(id: string): string;
export declare function mailThreadIdFromPath(path: string): string | null;
export declare function mailThreadIdFromLocation(path: string, search: string): string | null;
export declare function mailDetailRedirect(path: string, search: string): string | null;
export declare function isSettingsSubpath(path: string): boolean;
export declare function workspaceRedirectPath(path: string): string | null;
export declare function isAppPagePath(path: string): boolean;
