// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
import { zTasksAddLinkBody, zTasksAddLinkResponse, zTasksAddNoteBody, zTasksAddNoteResponse, zTasksBatchLookupLinksBody, zTasksBatchLookupLinksResponse, zTasksCreateBody, zTasksCreateResponse, zTasksDeleteReminderResponse, zTasksGetResponse, zTasksListActivitiesResponse, zTasksListResponse, zTasksRemoveLinkResponse, zTasksSummaryResponse, zTasksUpdateBody, zTasksUpdateResponse, zTasksUpdateStatusBody, zTasksUpdateStatusResponse, zTasksUpsertReminderBody, zTasksUpsertReminderResponse } from './validation-schema-tasks.gen.ts';

export default {
  "tasksAddLink": { response: zTasksAddLinkResponse, body: zTasksAddLinkBody },
  "tasksAddNote": { response: zTasksAddNoteResponse, body: zTasksAddNoteBody },
  "tasksBatchLookupLinks": { response: zTasksBatchLookupLinksResponse, body: zTasksBatchLookupLinksBody },
  "tasksCreate": { response: zTasksCreateResponse, body: zTasksCreateBody },
  "tasksDeleteReminder": { response: zTasksDeleteReminderResponse },
  "tasksGet": { response: zTasksGetResponse },
  "tasksList": { response: zTasksListResponse },
  "tasksListActivities": { response: zTasksListActivitiesResponse },
  "tasksRemoveLink": { response: zTasksRemoveLinkResponse },
  "tasksSummary": { response: zTasksSummaryResponse },
  "tasksUpdate": { response: zTasksUpdateResponse, body: zTasksUpdateBody },
  "tasksUpdateStatus": { response: zTasksUpdateStatusResponse, body: zTasksUpdateStatusBody },
  "tasksUpsertReminder": { response: zTasksUpsertReminderResponse, body: zTasksUpsertReminderBody },
};
