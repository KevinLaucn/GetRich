// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';

export const zWebDavActivityOutcome = z.enum([
    'succeeded',
    'failed',
    'denied'
]);

export const zWebDavActivityItemDto = z.strictObject({
    appName: z.string(),
    byteSize: z.int().gte(0).nullish(),
    errorSummary: z.string().nullish(),
    id: z.string(),
    method: z.string(),
    occurredAt: z.string(),
    outcome: zWebDavActivityOutcome,
    requestPath: z.string(),
    statusCode: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zWebDavActivityListResponse = z.strictObject({
    hasMore: z.boolean(),
    items: z.array(zWebDavActivityItemDto),
    nextCursor: z.string().nullish()
});

export const zWebDavBreadcrumbDto = z.strictObject({
    name: z.string(),
    path: z.string()
});

export const zWebDavCredentialStatus = z.enum(['active', 'revoked']);

export const zWebDavEntryKind = z.enum(['folder', 'file']);

export const zWebDavEntryMoveRequest = z.strictObject({
    kind: zWebDavEntryKind,
    overwrite: z.boolean().nullish(),
    path: z.string(),
    targetDirectory: z.string()
});

export const zWebDavEntryRenameRequest = z.strictObject({
    kind: zWebDavEntryKind,
    newName: z.string(),
    path: z.string()
});

export const zWebDavEntryTarget = z.strictObject({
    kind: zWebDavEntryKind,
    path: z.string()
});

export const zWebDavEntryDeleteRequest = z.strictObject({
    items: z.array(zWebDavEntryTarget)
});

export const zWebDavFileItemDto = z.strictObject({
    etag: z.string().nullish(),
    kind: zWebDavEntryKind,
    mimeType: z.string().nullish(),
    modifiedAt: z.string().nullish(),
    name: z.string(),
    path: z.string(),
    sizeBytes: z.int().gte(0)
});

export const zWebDavFileListResponse = z.strictObject({
    breadcrumbs: z.array(zWebDavBreadcrumbDto),
    currentPath: z.string(),
    fileCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    folderCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    items: z.array(zWebDavFileItemDto),
    quotaBytes: z.int().gte(0),
    usedBytes: z.int().gte(0)
});

export const zWebDavFolderCreateRequest = z.strictObject({
    name: z.string(),
    parentPath: z.string()
});

export const zWebDavMutationResponse = z.strictObject({
    affected: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zWebDavPermission = z.enum(['readonly', 'readwrite']);

export const zWebDavCredentialCreateRequest = z.strictObject({
    appName: z.string(),
    createDirectory: z.boolean().nullish(),
    permission: zWebDavPermission,
    rootPath: z.string(),
    username: z.string().nullish()
});

export const zWebDavCredentialDto = z.strictObject({
    accessUrl: z.string(),
    appName: z.string(),
    createdAt: z.string(),
    displayPath: z.string(),
    generation: z.int().gte(1).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    id: z.string(),
    lastUsedAt: z.string().nullish(),
    passwordAvailable: z.boolean(),
    permission: zWebDavPermission,
    revokedAt: z.string().nullish(),
    rootPath: z.string(),
    status: zWebDavCredentialStatus,
    username: z.string()
});

export const zWebDavCredentialListResponse = z.strictObject({
    items: z.array(zWebDavCredentialDto)
});

export const zWebDavCredentialSecretResponse = z.strictObject({
    appPassword: z.string(),
    credential: zWebDavCredentialDto
});

export const zWebDavSettingsUpdateRequest = z.strictObject({
    enabled: z.boolean(),
    revision: z.string().nullish()
});

export const zWebDavStorageState = z.enum([
    'healthy',
    'not_configured',
    'auth_failed',
    'unreachable'
]);

export const zWebDavSettingsResponse = z.strictObject({
    activeCredentialCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    available: z.boolean(),
    canManage: z.boolean(),
    checkedAt: z.string().nullish(),
    effectiveEnabled: z.boolean(),
    enabled: z.boolean(),
    lastAccessedAt: z.string().nullish(),
    lastErrorAt: z.string().nullish(),
    lastErrorSummary: z.string().nullish(),
    quotaBytes: z.int().gte(0),
    r2Configured: z.boolean(),
    revision: z.string().nullish(),
    serviceUrl: z.string(),
    storageMessage: z.string().nullish(),
    storageState: zWebDavStorageState,
    usedBytes: z.int().gte(0)
});

export const zWebDavCredentialRevealRequestWritable = z.strictObject({
    accountPassword: z.string().max(128).nullish(),
    generation: z.int().gte(1).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zWebdavActivityListQuery = z.object({
    limit: z.int().optional(),
    cursor: z.string().optional()
});

export const zWebdavCredentialCreateBody = zWebDavCredentialCreateRequest;

export const zWebdavCredentialResetPasswordPath = z.object({
    id: z.string()
});

export const zWebdavCredentialRevealPasswordBody = zWebDavCredentialRevealRequestWritable;

export const zWebdavCredentialRevealPasswordPath = z.object({
    id: z.string()
});

export const zWebdavCredentialRevokePath = z.object({
    id: z.string()
});

export const zWebdavFilesListQuery = z.object({
    path: z.string().optional(),
    search: z.string().optional()
});

export const zWebdavEntryDeleteBody = zWebDavEntryDeleteRequest;

export const zWebdavDownloadQuery = z.object({
    path: z.string()
});

export const zWebdavEntryMoveBody = zWebDavEntryMoveRequest;

export const zWebdavEntryRenameBody = zWebDavEntryRenameRequest;

export const zWebdavUploadQuery = z.object({
    directory: z.string().optional(),
    filename: z.string(),
    overwrite: z.boolean().optional()
});

export const zWebdavFolderCreateBody = zWebDavFolderCreateRequest;

export const zWebdavSettingsGetQuery = z.object({
    refresh: z.boolean().optional()
});

export const zWebdavSettingsUpdateBody = zWebDavSettingsUpdateRequest;
