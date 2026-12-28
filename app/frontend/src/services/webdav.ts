import {
  downloadWebDavBinary,
  requestAccountOperation,
  uploadWebDavBinary,
  type IntegrationCredentialRevealResponse,
  type WebDavActivityListResponse,
  type WebDavCredentialCreateRequest,
  type WebDavCredentialDto,
  type WebDavCredentialListResponse,
  type WebDavCredentialSecretResponse,
  type WebDavEntryDeleteRequest,
  type WebDavEntryMoveRequest,
  type WebDavEntryRenameRequest,
  type WebDavFileItemDto,
  type WebDavFileListResponse,
  type WebDavFolderCreateRequest,
  type WebDavMutationResponse,
  type WebDavSettingsResponse,
  type WebDavSettingsUpdateRequest,
} from './http-client.ts';

export {
  webdavSettingsKey,
  webdavFilesKey,
  webdavCredentialsKey,
  webdavActivityKey,
  invalidateWebDavSettings,
  invalidateWebDavWorkspace,
} from '../lib/query-client.ts';

export const webdavApi = {
  getSettings: (refresh = false, signal?: AbortSignal): Promise<WebDavSettingsResponse> =>
    requestAccountOperation('webdavSettingsGet', {
      query: refresh ? { refresh: true } : undefined,
      signal,
    }),

  updateSettings: (body: WebDavSettingsUpdateRequest): Promise<WebDavSettingsResponse> =>
    requestAccountOperation('webdavSettingsUpdate', { body }),

  listFiles: (path: string, search?: string, signal?: AbortSignal): Promise<WebDavFileListResponse> =>
    requestAccountOperation('webdavFilesList', {
      query: {
        path,
        ...(search?.trim() ? { search: search.trim() } : {}),
      },
      signal,
    }),

  createFolder: (body: WebDavFolderCreateRequest): Promise<WebDavFileItemDto> =>
    requestAccountOperation('webdavFolderCreate', { body }),

  renameEntry: (body: WebDavEntryRenameRequest): Promise<WebDavMutationResponse> =>
    requestAccountOperation('webdavEntryRename', { body }),

  moveEntry: (body: WebDavEntryMoveRequest): Promise<WebDavMutationResponse> =>
    requestAccountOperation('webdavEntryMove', { body }),

  deleteEntries: (body: WebDavEntryDeleteRequest): Promise<WebDavMutationResponse> =>
    requestAccountOperation('webdavEntryDelete', { body }),

  uploadFile: (
    directory: string,
    file: File,
    options?: {
      overwrite?: boolean;
      signal?: AbortSignal;
      onProgress?: (loaded: number, total: number) => void;
    },
  ): Promise<WebDavFileItemDto> =>
    uploadWebDavBinary<WebDavFileItemDto>(
      {
        directory,
        filename: file.name,
        overwrite: options?.overwrite ?? true,
      },
      file,
      {
        contentType: file.type || 'application/octet-stream',
        signal: options?.signal,
        onProgress: options?.onProgress,
      },
    ),

  downloadFile: (path: string, signal?: AbortSignal): Promise<Response> =>
    downloadWebDavBinary(path, signal),

  listCredentials: (signal?: AbortSignal): Promise<WebDavCredentialListResponse> =>
    requestAccountOperation('webdavCredentialsList', { signal }),

  createCredential: (body: WebDavCredentialCreateRequest): Promise<WebDavCredentialSecretResponse> =>
    requestAccountOperation('webdavCredentialCreate', { body }),

  revealCredentialPassword: (
    id: string,
    generation: number,
    accountPassword: string,
    signal: AbortSignal,
  ): Promise<IntegrationCredentialRevealResponse> =>
    requestAccountOperation('webdavCredentialRevealPassword', {
      path: { id },
      body: { generation, accountPassword },
      signal,
    }),

  resetCredentialPassword: (id: string): Promise<WebDavCredentialSecretResponse> =>
    requestAccountOperation('webdavCredentialResetPassword', { path: { id } }),

  revokeCredential: (id: string): Promise<WebDavCredentialDto> =>
    requestAccountOperation('webdavCredentialRevoke', { path: { id } }),

  listActivity: (
    options?: { limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<WebDavActivityListResponse> =>
    requestAccountOperation('webdavActivityList', {
      query: {
        ...(options?.limit ? { limit: options.limit } : {}),
        ...(options?.cursor ? { cursor: options.cursor } : {}),
      },
      signal,
    }),
};
