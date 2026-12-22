// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import { zCrmAddIdentityBody, zCrmAddIdentityResponse, zCrmBulkPatchBody, zCrmBulkPatchResponse2, zCrmCreateClassificationBody, zCrmCreateClassificationResponse, zCrmCreateRecordBody, zCrmCreateRecordResponse, zCrmCreateTaskBody, zCrmCreateTaskResponse, zCrmDeleteClassificationResponse, zCrmDeleteFileResponse, zCrmDeleteRecordResponse, zCrmDeleteTaskResponse, zCrmGetDetailResponse, zCrmGetSnapshotResponse, zCrmImportSnapshotBody, zCrmImportSnapshotResponse2, zCrmListContactMailResponse, zCrmListFilesResponse, zCrmListTasksResponse, zCrmLookupIdentityResponse, zCrmPatchRecordBody, zCrmPatchRecordResponse, zCrmPatchTaskBody, zCrmPatchTaskResponse, zCrmRemoveIdentityResponse, zCrmReorderClassificationsBody, zCrmReorderClassificationsResponse, zCrmSearchRecordsResponse, zCrmSetPrimaryIdentityResponse, zCrmUpdateClassificationBody, zCrmUpdateClassificationResponse, zCrmUploadFileBody, zCrmUploadFileResponse } from './validation-schema-crm.gen.ts';

export default {
  "crmAddIdentity": { response: zCrmAddIdentityResponse, body: zCrmAddIdentityBody },
  "crmBulkPatch": { response: zCrmBulkPatchResponse2, body: zCrmBulkPatchBody },
  "crmCreateClassification": { response: zCrmCreateClassificationResponse, body: zCrmCreateClassificationBody },
  "crmCreateRecord": { response: zCrmCreateRecordResponse, body: zCrmCreateRecordBody },
  "crmCreateTask": { response: zCrmCreateTaskResponse, body: zCrmCreateTaskBody },
  "crmDeleteClassification": { response: zCrmDeleteClassificationResponse },
  "crmDeleteFile": { response: zCrmDeleteFileResponse },
  "crmDeleteRecord": { response: zCrmDeleteRecordResponse },
  "crmDeleteTask": { response: zCrmDeleteTaskResponse },
  "crmGetDetail": { response: zCrmGetDetailResponse },
  "crmGetSnapshot": { response: zCrmGetSnapshotResponse },
  "crmImportSnapshot": { response: zCrmImportSnapshotResponse2, body: zCrmImportSnapshotBody },
  "crmListContactMail": { response: zCrmListContactMailResponse },
  "crmListFiles": { response: zCrmListFilesResponse },
  "crmListTasks": { response: zCrmListTasksResponse },
  "crmLookupIdentity": { response: zCrmLookupIdentityResponse },
  "crmPatchRecord": { response: zCrmPatchRecordResponse, body: zCrmPatchRecordBody },
  "crmPatchTask": { response: zCrmPatchTaskResponse, body: zCrmPatchTaskBody },
  "crmRemoveIdentity": { response: zCrmRemoveIdentityResponse },
  "crmReorderClassifications": { response: zCrmReorderClassificationsResponse, body: zCrmReorderClassificationsBody },
  "crmSearchRecords": { response: zCrmSearchRecordsResponse },
  "crmSetPrimaryIdentity": { response: zCrmSetPrimaryIdentityResponse },
  "crmUpdateClassification": { response: zCrmUpdateClassificationResponse, body: zCrmUpdateClassificationBody },
  "crmUploadFile": { response: zCrmUploadFileResponse, body: zCrmUploadFileBody },
};
