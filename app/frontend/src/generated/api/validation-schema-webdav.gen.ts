// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import * as z from 'zod';

export const zWebDavActivityOutcome = z.enum([
    'succeeded',
    'failed',
    'denied'
]);

export const zWebDavActivityItemDto = z.object({
    appName: z.string(),
    byteSize: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }).nullish(),
    errorSummary: z.string().nullish(),
    id: z.string(),
    method: z.string(),
    occurredAt: z.string(),
    outcome: zWebDavActivityOutcome,
    requestPath: z.string(),
    statusCode: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zWebDavActivityListResponse = z.object({
    hasMore: z.boolean(),
    items: z.array(zWebDavActivityItemDto),
    nextCursor: z.string().nullish()
});

export const zWebDavBreadcrumbDto = z.object({
    name: z.string(),
    path: z.string()
});

export const zWebDavCredentialStatus = z.enum(['active', 'revoked']);

export const zWebDavEntryKind = z.enum(['folder', 'file']);

export const zWebDavEntryMoveRequest = z.object({
    kind: zWebDavEntryKind,
    overwrite: z.boolean().nullish(),
    path: z.string(),
    targetDirectory: z.string()
});

export const zWebDavEntryRenameRequest = z.object({
    kind: zWebDavEntryKind,
    newName: z.string(),
    path: z.string()
});

export const zWebDavEntryTarget = z.object({
    kind: zWebDavEntryKind,
    path: z.string()
});

export const zWebDavEntryDeleteRequest = z.object({
    items: z.array(zWebDavEntryTarget)
});

export const zWebDavFileItemDto = z.object({
    etag: z.string().nullish(),
    kind: zWebDavEntryKind,
    mimeType: z.string().nullish(),
    modifiedAt: z.string().nullish(),
    name: z.string(),
    path: z.string(),
    sizeBytes: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zWebDavFileListResponse = z.object({
    breadcrumbs: z.array(zWebDavBreadcrumbDto),
    currentPath: z.string(),
    fileCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    folderCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    items: z.array(zWebDavFileItemDto),
    quotaBytes: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    usedBytes: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zWebDavFolderCreateRequest = z.object({
    name: z.string(),
    parentPath: z.string()
});

export const zWebDavMutationResponse = z.object({
    affected: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' })
});

export const zWebDavPermission = z.enum(['readonly', 'readwrite']);

export const zWebDavCredentialCreateRequest = z.object({
    appName: z.string(),
    createDirectory: z.boolean().nullish(),
    permission: zWebDavPermission,
    rootPath: z.string(),
    username: z.string().nullish()
});

export const zWebDavCredentialDto = z.object({
    accessUrl: z.string(),
    appName: z.string(),
    createdAt: z.string(),
    displayPath: z.string(),
    id: z.string(),
    lastUsedAt: z.string().nullish(),
    permission: zWebDavPermission,
    revokedAt: z.string().nullish(),
    rootPath: z.string(),
    status: zWebDavCredentialStatus,
    username: z.string()
});

export const zWebDavCredentialListResponse = z.object({
    items: z.array(zWebDavCredentialDto)
});

export const zWebDavCredentialSecretResponse = z.object({
    appPassword: z.string(),
    credential: zWebDavCredentialDto
});

export const zWebDavSettingsUpdateRequest = z.object({
    enabled: z.boolean(),
    revision: z.string().nullish()
});

export const zWebDavStorageState = z.enum([
    'healthy',
    'not_configured',
    'auth_failed',
    'unreachable'
]);

export const zWebDavSettingsResponse = z.object({
    activeCredentialCount: z.int().gte(0).max(2147483647, { error: 'Invalid value: Expected int32 to be <= 2147483647' }),
    available: z.boolean(),
    canManage: z.boolean(),
    checkedAt: z.string().nullish(),
    effectiveEnabled: z.boolean(),
    enabled: z.boolean(),
    lastAccessedAt: z.string().nullish(),
    lastErrorAt: z.string().nullish(),
    lastErrorSummary: z.string().nullish(),
    quotaBytes: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' }),
    r2Configured: z.boolean(),
    revision: z.string().nullish(),
    serviceUrl: z.string(),
    storageMessage: z.string().nullish(),
    storageState: zWebDavStorageState,
    usedBytes: z.coerce.bigint().gte(BigInt(0)).max(BigInt('9223372036854775807'), { error: 'Invalid value: Expected int64 to be <= 9223372036854775807' })
});

export const zWebdavActivityListResponse = zWebDavActivityListResponse;

export const zWebdavCredentialsListResponse = zWebDavCredentialListResponse;

export const zWebdavCredentialCreateBody = zWebDavCredentialCreateRequest;

export const zWebdavCredentialCreateResponse = zWebDavCredentialSecretResponse;

export const zWebdavCredentialResetPasswordResponse = zWebDavCredentialSecretResponse;

export const zWebdavCredentialRevokeResponse = zWebDavCredentialDto;

export const zWebdavFilesListResponse = zWebDavFileListResponse;

export const zWebdavEntryDeleteBody = zWebDavEntryDeleteRequest;

export const zWebdavEntryDeleteResponse = zWebDavMutationResponse;

export const zWebdavEntryMoveBody = zWebDavEntryMoveRequest;

export const zWebdavEntryMoveResponse = zWebDavMutationResponse;

export const zWebdavEntryRenameBody = zWebDavEntryRenameRequest;

export const zWebdavEntryRenameResponse = zWebDavMutationResponse;

export const zWebdavFolderCreateBody = zWebDavFolderCreateRequest;

export const zWebdavFolderCreateResponse = zWebDavFileItemDto;

export const zWebdavSettingsGetResponse = zWebDavSettingsResponse;

export const zWebdavSettingsUpdateBody = zWebDavSettingsUpdateRequest;

export const zWebdavSettingsUpdateResponse = zWebDavSettingsResponse;
