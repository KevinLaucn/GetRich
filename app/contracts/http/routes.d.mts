import type { ZodType } from 'zod';

export declare const preferencesPatchBodyLimit: number;
export declare const foregroundMail: ZodType;

export interface RouteContract {
  id?: string;
  method: string;
  path: string;
  transport: string;
  auth?: string;
  query?: ZodType;
  body?: ZodType;
  bodyError?: string;
  response?: ZodType;
  bodyLimit?: number;
}

export declare const routes: Record<string, RouteContract>;
export declare function findRoute(method: string, path: string): RouteContract | undefined;
export declare function parseQuery(
  route: RouteContract,
  entries: Iterable<[string, string]>,
): { success: boolean };
export declare function knownPath(path: string): boolean;
export declare function apiFailureMatches(route: RouteContract, body: unknown): boolean;
