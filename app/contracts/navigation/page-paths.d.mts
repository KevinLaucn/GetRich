export declare const signInPath = '/sign-in';
export declare const workspaceRoot = '/app';
export declare const workspacePaths: Readonly<{
  home: string;
  quotes: string;
  mail: string;
  chat: string;
  contacts: string;
  settings: string;
}>;
export declare function workspaceSettingsPath(section: string): string;
export declare function isMailThreadId(id: unknown): id is string;
export declare function mailThreadPath(id: string): string;
export declare function mailThreadIdFromPath(path: string): string | null;
export declare function mailThreadIdFromLocation(path: string, search: string): string | null;
export declare function mailDetailRedirect(path: string, search: string): string | null;
export declare function isSettingsSubpath(path: string): boolean;
export declare function workspaceRedirectPath(path: string): string | null;
export declare function isAppPagePath(path: string): boolean;
