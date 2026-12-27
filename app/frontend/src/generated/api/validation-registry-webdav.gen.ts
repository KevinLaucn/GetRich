// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import { zWebdavActivityListResponse, zWebdavCredentialCreateBody, zWebdavCredentialCreateResponse, zWebdavCredentialResetPasswordResponse, zWebdavCredentialRevokeResponse, zWebdavCredentialsListResponse, zWebdavEntryDeleteBody, zWebdavEntryDeleteResponse, zWebdavEntryMoveBody, zWebdavEntryMoveResponse, zWebdavEntryRenameBody, zWebdavEntryRenameResponse, zWebdavFilesListResponse, zWebdavFolderCreateBody, zWebdavFolderCreateResponse, zWebdavSettingsGetResponse, zWebdavSettingsUpdateBody, zWebdavSettingsUpdateResponse } from './validation-schema-webdav.gen.ts';

export default {
  "webdavActivityList": { response: zWebdavActivityListResponse },
  "webdavCredentialCreate": { response: zWebdavCredentialCreateResponse, body: zWebdavCredentialCreateBody },
  "webdavCredentialResetPassword": { response: zWebdavCredentialResetPasswordResponse },
  "webdavCredentialRevoke": { response: zWebdavCredentialRevokeResponse },
  "webdavCredentialsList": { response: zWebdavCredentialsListResponse },
  "webdavEntryDelete": { response: zWebdavEntryDeleteResponse, body: zWebdavEntryDeleteBody },
  "webdavEntryMove": { response: zWebdavEntryMoveResponse, body: zWebdavEntryMoveBody },
  "webdavEntryRename": { response: zWebdavEntryRenameResponse, body: zWebdavEntryRenameBody },
  "webdavFilesList": { response: zWebdavFilesListResponse },
  "webdavFolderCreate": { response: zWebdavFolderCreateResponse, body: zWebdavFolderCreateBody },
  "webdavSettingsGet": { response: zWebdavSettingsGetResponse },
  "webdavSettingsUpdate": { response: zWebdavSettingsUpdateResponse, body: zWebdavSettingsUpdateBody },
};
