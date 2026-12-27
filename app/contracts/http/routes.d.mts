import type { apiOperationMetadata } from './api-operation-metadata.gen.mjs';

export type RouteContract = (typeof apiOperationMetadata)[keyof typeof apiOperationMetadata] & {
  bodyError?: string;
};
export declare const routes: Readonly<Record<string, RouteContract>>;
export declare function legacyRequestFallback(id: string, payload: unknown):
  { success: true; data: unknown } | { success: false };
export declare function legacyResponseFallback(id: string, data: unknown): boolean;
export declare function legacyFailureMatches(id: string, data: unknown): boolean;
