// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.
export const apiOperationMetadata = {
  "accountLogin": {
    "method": "POST",
    "path": "/api/account/login",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "accountLogout": {
    "method": "POST",
    "path": "/api/account/logout",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "accountSession": {
    "method": "GET",
    "path": "/api/account/session",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "agentMessagesList": {
    "method": "GET",
    "path": "/api/account/agent/sessions/{sessionId}/messages",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "cursor": "string",
      "limit": "integer"
    },
    "pathTypes": {
      "sessionId": "string"
    }
  },
  "agentModelsList": {
    "method": "GET",
    "path": "/api/account/agent/models",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "providerId": "string"
    }
  },
  "agentPreferencesRead": {
    "method": "GET",
    "path": "/api/account/agent/preferences",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "agentPreferencesUpdate": {
    "method": "PATCH",
    "path": "/api/account/agent/preferences",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "agentProvidersList": {
    "method": "GET",
    "path": "/api/account/agent/providers",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "agentRunsCancel": {
    "method": "POST",
    "path": "/api/account/agent/runs/{runId}/cancel",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "runId": "string"
    }
  },
  "agentRunsStream": {
    "method": "POST",
    "path": "/api/account/agent/runs",
    "transport": "sse",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "agentSessionsCreate": {
    "method": "POST",
    "path": "/api/account/agent/sessions",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "agentSessionsDelete": {
    "method": "DELETE",
    "path": "/api/account/agent/sessions/{sessionId}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "sessionId": "string"
    }
  },
  "agentSessionsGet": {
    "method": "GET",
    "path": "/api/account/agent/sessions/{sessionId}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "sessionId": "string"
    }
  },
  "agentSessionsList": {
    "method": "GET",
    "path": "/api/account/agent/sessions",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "cursor": "string",
      "limit": "integer"
    }
  },
  "agentUsageRead": {
    "method": "GET",
    "path": "/api/account/agent/usage",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "amazonAdsConfigGet": {
    "method": "GET",
    "path": "/api/account/integrations/amazon-ads",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "amazonAdsConfigUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/amazon-ads",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "amazonAdsDisconnect": {
    "method": "POST",
    "path": "/api/account/integrations/amazon-ads/disconnect",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "amazonAdsOAuthStart": {
    "method": "POST",
    "path": "/api/account/integrations/amazon-ads/oauth/start",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "amazonAdsVerifyProfiles": {
    "method": "POST",
    "path": "/api/account/integrations/amazon-ads/verify",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "amazonSpApiConfigGet": {
    "method": "GET",
    "path": "/api/account/integrations/amazon-sp-api",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "amazonSpApiConfigTest": {
    "method": "POST",
    "path": "/api/account/integrations/amazon-sp-api/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "amazonSpApiConfigUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/amazon-sp-api",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "authorizeGmail": {
    "method": "POST",
    "path": "/api/integrations/gmail/authorize",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "chatDownload": {
    "method": "GET",
    "path": "/api/account/chat/attachments/download",
    "transport": "binary",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "connectionId": "string",
      "authGeneration": "string",
      "configurationRevision": "string",
      "id": "string"
    }
  },
  "chatUpload": {
    "method": "POST",
    "path": "/api/account/chat/attachments/upload",
    "transport": "upload",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/octet-stream"
    ],
    "queryTypes": {
      "connectionId": "string",
      "authGeneration": "string",
      "configurationRevision": "string",
      "externalThreadKey": "string",
      "filename": "string"
    }
  },
  "codexLoginCancel": {
    "method": "POST",
    "path": "/api/account/integrations/codex/login/cancel",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "codexLoginStart": {
    "method": "POST",
    "path": "/api/account/integrations/codex/login",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "codexLogout": {
    "method": "POST",
    "path": "/api/account/integrations/codex/logout",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "codexModels": {
    "method": "GET",
    "path": "/api/account/integrations/codex/models",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "codexStatus": {
    "method": "GET",
    "path": "/api/account/integrations/codex/status",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "codexTest": {
    "method": "POST",
    "path": "/api/account/integrations/codex/test",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "codexUsage": {
    "method": "GET",
    "path": "/api/account/integrations/codex/usage",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "configureMetaFacebookWebhook": {
    "method": "POST",
    "path": "/api/account/integrations/meta/facebook/webhook",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "createWhatsappTemplate": {
    "method": "POST",
    "path": "/api/account/integrations/meta/whatsapp/templates",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmAddIdentity": {
    "method": "POST",
    "path": "/api/account/crm/contacts/{id}/identities",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "id": "string"
    }
  },
  "crmBulkPatch": {
    "method": "POST",
    "path": "/api/account/crm/records/bulk",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmCreateClassification": {
    "method": "POST",
    "path": "/api/account/crm/classifications",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmCreateRecord": {
    "method": "POST",
    "path": "/api/account/crm/records",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmCreateTask": {
    "method": "POST",
    "path": "/api/account/crm/tasks",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmDeleteClassification": {
    "method": "DELETE",
    "path": "/api/account/crm/classifications/{kind}/{id}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "kind": "string",
      "id": "string"
    }
  },
  "crmDeleteFile": {
    "method": "DELETE",
    "path": "/api/account/crm/files/{id}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "id": "string"
    }
  },
  "crmDeleteRecord": {
    "method": "DELETE",
    "path": "/api/account/crm/records/{kind}/{id}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "kind": "string",
      "id": "string"
    }
  },
  "crmDeleteTask": {
    "method": "DELETE",
    "path": "/api/account/crm/tasks/{id}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "id": "string"
    }
  },
  "crmDownloadFile": {
    "method": "GET",
    "path": "/api/account/crm/files/{id}/content",
    "transport": "binary",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "id": "string"
    }
  },
  "crmGetDetail": {
    "method": "GET",
    "path": "/api/account/crm/records/{kind}/{id}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "kind": "string",
      "id": "string"
    }
  },
  "crmGetSnapshot": {
    "method": "GET",
    "path": "/api/account/crm/snapshot",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "crmImportSnapshot": {
    "method": "POST",
    "path": "/api/account/crm/import",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmLinkIdentities": {
    "method": "POST",
    "path": "/api/account/crm/identities/link",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmListAddressMail": {
    "method": "GET",
    "path": "/api/account/crm/mail/threads",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "email": "string",
      "threadId": "string",
      "cursor": "string",
      "limit": "integer"
    }
  },
  "crmListContactMail": {
    "method": "GET",
    "path": "/api/account/crm/records/{kind}/{id}/mail",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "accountId": "string",
      "search": "string",
      "cursor": "string",
      "limit": "integer"
    },
    "pathTypes": {
      "kind": "string",
      "id": "string"
    }
  },
  "crmListFiles": {
    "method": "GET",
    "path": "/api/account/crm/records/{kind}/{id}/files",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "search": "string",
      "channel": "string",
      "fileType": "string"
    },
    "pathTypes": {
      "kind": "string",
      "id": "string"
    }
  },
  "crmListTasks": {
    "method": "GET",
    "path": "/api/account/crm/tasks",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "contactId": "string",
      "companyId": "string",
      "status": "string",
      "cursor": "string",
      "limit": "integer"
    }
  },
  "crmLookupIdentity": {
    "method": "GET",
    "path": "/api/account/crm/identities/lookup",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "channel": "string",
      "value": "string",
      "identityScope": "string",
      "integrationAccountId": "string"
    }
  },
  "crmMailParticipants": {
    "method": "GET",
    "path": "/api/account/crm/mail/participants",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "q": "string",
      "cursor": "string",
      "limit": "integer"
    }
  },
  "crmPatchRecord": {
    "method": "PATCH",
    "path": "/api/account/crm/records/{kind}/{id}",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "kind": "string",
      "id": "string"
    }
  },
  "crmPatchTask": {
    "method": "PATCH",
    "path": "/api/account/crm/tasks/{id}",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "id": "string"
    }
  },
  "crmRemoveIdentity": {
    "method": "DELETE",
    "path": "/api/account/crm/contacts/{id}/identities/{identityId}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "id": "string",
      "identityId": "string"
    }
  },
  "crmReorderClassifications": {
    "method": "POST",
    "path": "/api/account/crm/classifications/reorder",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmResolveIdentities": {
    "method": "POST",
    "path": "/api/account/crm/identities/resolve",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmSaveSources": {
    "method": "PUT",
    "path": "/api/account/crm/sources",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "crmSearchRecords": {
    "method": "GET",
    "path": "/api/account/crm/search",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "q": "string"
    }
  },
  "crmSetPrimaryIdentity": {
    "method": "POST",
    "path": "/api/account/crm/contacts/{id}/identities/{identityId}/primary",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "id": "string",
      "identityId": "string"
    }
  },
  "crmUpdateClassification": {
    "method": "PATCH",
    "path": "/api/account/crm/classifications/{kind}/{id}",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "kind": "string",
      "id": "string"
    }
  },
  "crmUploadFile": {
    "method": "POST",
    "path": "/api/account/crm/files",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "desktopSessionRefresh": {
    "method": "POST",
    "path": "/api/account/desktop/refresh",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "discardMailDraft": {
    "method": "POST",
    "path": "/api/mail/drafts/discard",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "etsyConfigGet": {
    "method": "GET",
    "path": "/api/account/integrations/etsy",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "etsyConfigUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/etsy",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "etsyDisconnect": {
    "method": "POST",
    "path": "/api/account/integrations/etsy/disconnect",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "etsyOAuthStart": {
    "method": "POST",
    "path": "/api/account/integrations/etsy/oauth/start",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "etsyVerifyShops": {
    "method": "POST",
    "path": "/api/account/integrations/etsy/verify",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "fedexConfigGet": {
    "method": "GET",
    "path": "/api/account/integrations/fedex",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "fedexConfigTest": {
    "method": "POST",
    "path": "/api/account/integrations/fedex/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "fedexConfigUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/fedex",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "frankfurterRead": {
    "method": "GET",
    "path": "/api/account/integrations/frankfurter",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "frankfurterTest": {
    "method": "POST",
    "path": "/api/account/integrations/frankfurter/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "frankfurterUpdate": {
    "method": "PATCH",
    "path": "/api/account/integrations/frankfurter",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "getConnectionCapabilities": {
    "method": "GET",
    "path": "/api/account/chat/connections/{connection_id}/capabilities",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "connection_id": "string"
    }
  },
  "getConnections": {
    "method": "GET",
    "path": "/api/account/chat/connections",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "getGmailIntegration": {
    "method": "GET",
    "path": "/api/integrations/gmail",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "getMailDraft": {
    "method": "GET",
    "path": "/api/mail/drafts/detail",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "id": "string"
    }
  },
  "getMetaFacebookConfig": {
    "method": "GET",
    "path": "/api/account/integrations/meta/facebook/configuration",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "getMetaFacebookWebhook": {
    "method": "GET",
    "path": "/api/account/integrations/meta/facebook/webhook",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "getMetaInstagramConfig": {
    "method": "GET",
    "path": "/api/account/integrations/meta/instagram/configuration",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "getMetaThreadsConfig": {
    "method": "GET",
    "path": "/api/account/integrations/meta/threads/configuration",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "getMetaWhatsappConfig": {
    "method": "GET",
    "path": "/api/account/integrations/meta/whatsapp/configuration",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "getWebsiteMessages": {
    "method": "GET",
    "path": "/api/public/website-chat/messages",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "cursor": "string",
      "limit": "integer"
    }
  },
  "googleTranslateConfigGet": {
    "method": "GET",
    "path": "/api/account/integrations/google-translate",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "googleTranslateConfigTest": {
    "method": "POST",
    "path": "/api/account/integrations/google-translate/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "googleTranslateConfigUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/google-translate",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "googleTranslateTexts": {
    "method": "POST",
    "path": "/api/account/integrations/google-translate/translate",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "integrationCredentialReveal": {
    "method": "POST",
    "path": "/api/account/integrations/credentials/reveal",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "integrationLifecycleList": {
    "method": "GET",
    "path": "/api/account/integrations/lifecycle",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "integrationSetEnabled": {
    "method": "PATCH",
    "path": "/api/account/integrations/{provider}/enabled",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "provider": "string"
    }
  },
  "listMailDrafts": {
    "method": "GET",
    "path": "/api/mail/drafts",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "cursor": "string",
      "retryDraftId": "string"
    }
  },
  "listWhatsappTemplates": {
    "method": "POST",
    "path": "/api/account/integrations/meta/whatsapp/templates/list",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "mailAccounts": {
    "method": "GET",
    "path": "/api/mail/accounts",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "mailAliases": {
    "method": "GET",
    "path": "/api/mail/aliases",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailArchive": {
    "method": "POST",
    "path": "/api/mail/archive",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailAttachment": {
    "method": "GET",
    "path": "/api/mail/attachment",
    "transport": "binary",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "thread": "string",
      "message": "string",
      "attachment": "string",
      "preview": "string",
      "maxBytes": "integer"
    }
  },
  "mailConnectionCheck": {
    "method": "GET",
    "path": "/api/mail/connection-check",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailConnectionDetails": {
    "method": "GET",
    "path": "/api/mail/connection-details",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailConnectionTest": {
    "method": "GET",
    "path": "/api/mail/connection-test",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailContactPicture": {
    "method": "GET",
    "path": "/api/mail/contact-picture",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "email": "string"
    }
  },
  "mailConversationMerge": {
    "method": "POST",
    "path": "/api/mail/conversations/merge",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "mailConversationMeta": {
    "method": "GET",
    "path": "/api/mail/conversation",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "target": "string"
    }
  },
  "mailConversationRename": {
    "method": "PATCH",
    "path": "/api/mail/conversations/subject",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "mailConversationSearch": {
    "method": "GET",
    "path": "/api/mail/conversations/search",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "q": "string",
      "exclude": "string",
      "limit": "integer"
    }
  },
  "mailConversationSplit": {
    "method": "POST",
    "path": "/api/mail/conversations/split",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "mailConversationUnlink": {
    "method": "POST",
    "path": "/api/mail/conversations/unlink",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "mailDesktopSync": {
    "method": "GET",
    "path": "/api/mail/desktop-sync",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "sinceAt": "string",
      "updatedAfter": "string",
      "cursorTs": "string",
      "cursorId": "string",
      "limit": "integer"
    }
  },
  "mailDisconnect": {
    "method": "POST",
    "path": "/api/mail/disconnect",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailDraftAttachmentDelete": {
    "method": "DELETE",
    "path": "/api/mail/drafts/attachments",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "draftLocalId": "string",
      "attachmentId": "string",
      "clientUploadKey": "string",
      "prepareKey": "string",
      "finishPreparation": "boolean"
    }
  },
  "mailDraftAttachmentList": {
    "method": "GET",
    "path": "/api/mail/drafts/attachments",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "draftLocalId": "string"
    }
  },
  "mailDraftAttachmentStageFromMessage": {
    "method": "POST",
    "path": "/api/mail/drafts/attachments/from-message",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "mailDraftAttachmentUpload": {
    "method": "POST",
    "path": "/api/mail/drafts/attachments",
    "transport": "upload",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/octet-stream"
    ],
    "queryTypes": {
      "account": "string",
      "draftLocalId": "string",
      "filename": "string",
      "contentType": "string",
      "contentId": "string",
      "sha256": "string",
      "clientUploadKey": "string"
    }
  },
  "mailHealthSummary": {
    "method": "GET",
    "path": "/api/mail/health-summary",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "mailInbox": {
    "method": "GET",
    "path": "/api/mail/inbox",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "cursor": "string",
      "view": "string",
      "search": "string"
    }
  },
  "mailInlineImage": {
    "method": "GET",
    "path": "/api/mail/inline-image",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "thread": "string",
      "message": "string",
      "cid": "string",
      "purpose": "string"
    }
  },
  "mailMessage": {
    "method": "GET",
    "path": "/api/mail/message",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "thread": "string",
      "message": "string",
      "purpose": "string"
    }
  },
  "mailMutationStatus": {
    "method": "GET",
    "path": "/api/mail/mutation-status",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "jobId": "string"
    }
  },
  "mailNotificationPreview": {
    "method": "GET",
    "path": "/api/mail/notification-preview",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailRawMessage": {
    "method": "GET",
    "path": "/api/mail/raw-message",
    "transport": "binary",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "thread": "string",
      "message": "string"
    }
  },
  "mailResync": {
    "method": "POST",
    "path": "/api/mail/resync",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailScheduledChange": {
    "method": "POST",
    "path": "/api/mail/scheduled",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailScheduledList": {
    "method": "GET",
    "path": "/api/mail/scheduled",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "cursor": "string"
    }
  },
  "mailSend": {
    "method": "POST",
    "path": "/api/mail/send",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailSendCancel": {
    "method": "POST",
    "path": "/api/mail/send/{jobId}/cancel",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "jobId": "string"
    }
  },
  "mailSenderDefaults": {
    "method": "POST",
    "path": "/api/mail/sender-defaults",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailSenderName": {
    "method": "POST",
    "path": "/api/mail/sender-name",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailSendHistory": {
    "method": "GET",
    "path": "/api/mail/send-history",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "includeThreadRefs": "boolean"
    }
  },
  "mailSendRelease": {
    "method": "POST",
    "path": "/api/mail/send/{jobId}/release",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "jobId": "string"
    }
  },
  "mailSendStatus": {
    "method": "GET",
    "path": "/api/mail/send/{jobId}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "jobId": "string"
    }
  },
  "mailSidebarCounts": {
    "method": "GET",
    "path": "/api/mail/sidebar-counts",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailSignature": {
    "method": "POST",
    "path": "/api/mail/signature",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailSpam": {
    "method": "POST",
    "path": "/api/mail/spam",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string",
      "async": "boolean"
    }
  },
  "mailStar": {
    "method": "POST",
    "path": "/api/mail/star",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string",
      "async": "boolean"
    }
  },
  "mailSync": {
    "method": "GET",
    "path": "/api/mail/sync-status",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailSyncBatch": {
    "method": "GET",
    "path": "/api/mail/sync-status-batch",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "accounts": "string"
    }
  },
  "mailSyncRetry": {
    "method": "POST",
    "path": "/api/mail/sync-retry",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailThread": {
    "method": "GET",
    "path": "/api/mail/thread",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "thread": "string",
      "cursor": "string",
      "cache": "string",
      "scope": "string"
    }
  },
  "mailThreadRoute": {
    "method": "GET",
    "path": "/api/mail/thread-route",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "thread": "string"
    }
  },
  "mailTotalCount": {
    "method": "GET",
    "path": "/api/mail/total-count",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailTracking": {
    "method": "GET",
    "path": "/api/mail/tracking",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "refs": "string"
    }
  },
  "mailTranslationMessageGet": {
    "method": "GET",
    "path": "/api/account/mail-translation/message",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "accountId": "string",
      "threadId": "string",
      "messageId": "string"
    }
  },
  "mailTranslationMessageRun": {
    "method": "POST",
    "path": "/api/account/mail-translation/message",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "mailTranslationPreferencesGet": {
    "method": "GET",
    "path": "/api/account/mail-translation/preferences",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "mailTranslationPreferencesUpdate": {
    "method": "PUT",
    "path": "/api/account/mail-translation/preferences",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "mailTrash": {
    "method": "POST",
    "path": "/api/mail/trash",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string",
      "async": "boolean"
    }
  },
  "mailUnread": {
    "method": "POST",
    "path": "/api/mail/unread",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string",
      "async": "boolean"
    }
  },
  "mailUnreadCount": {
    "method": "GET",
    "path": "/api/mail/unread-count",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "mailWebhookStatus": {
    "method": "GET",
    "path": "/api/mail/webhook-status",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string"
    }
  },
  "medusaConfigGet": {
    "method": "GET",
    "path": "/api/account/integrations/medusa",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "medusaConfigTest": {
    "method": "POST",
    "path": "/api/account/integrations/medusa/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "medusaConfigUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/medusa",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "notificationClaim": {
    "method": "POST",
    "path": "/api/account/notifications/claim",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "notificationWait": {
    "method": "POST",
    "path": "/api/account/notifications/wait",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postConnectionChanges": {
    "method": "POST",
    "path": "/api/account/chat/connections/changes",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postConnectionConversations": {
    "method": "POST",
    "path": "/api/account/chat/connections/conversations",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postConnectionMarkRead": {
    "method": "POST",
    "path": "/api/account/chat/connections/mark-read",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postConnectionMessages": {
    "method": "POST",
    "path": "/api/account/chat/connections/messages",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postConnectionParticipant": {
    "method": "POST",
    "path": "/api/account/chat/connections/participant",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postConnectionResolveSendIntent": {
    "method": "POST",
    "path": "/api/account/chat/connections/send-intent/resolve",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postConnectionSend": {
    "method": "POST",
    "path": "/api/account/chat/connections/send",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postConnectionSendIntent": {
    "method": "POST",
    "path": "/api/account/chat/connections/send-intent",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postConnectionStar": {
    "method": "POST",
    "path": "/api/account/chat/connections/star",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postNativeWebsiteMarkRead": {
    "method": "POST",
    "path": "/api/account/chat/connections/native-website/mark-read",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postWebsiteHeartbeat": {
    "method": "POST",
    "path": "/api/public/website-chat/heartbeat",
    "transport": "empty",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postWebsiteMarkRead": {
    "method": "POST",
    "path": "/api/public/website-chat/mark-read",
    "transport": "empty",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postWebsiteMessage": {
    "method": "POST",
    "path": "/api/public/website-chat/messages",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "postWebsiteSession": {
    "method": "POST",
    "path": "/api/public/website-chat/session",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "preferencesRead": {
    "method": "GET",
    "path": "/api/account/mail-preferences",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "preferencesUpdate": {
    "method": "PATCH",
    "path": "/api/account/mail-preferences",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "pushAck": {
    "method": "POST",
    "path": "/api/account/mail-push/foreground/ack",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "pushDelete": {
    "method": "DELETE",
    "path": "/api/account/mail-push",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "pushForeground": {
    "method": "GET",
    "path": "/api/account/mail-push/foreground",
    "transport": "sse",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "signalsOnly": "boolean"
    }
  },
  "pushStatus": {
    "method": "GET",
    "path": "/api/account/mail-push",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "pushSubscribe": {
    "method": "POST",
    "path": "/api/account/mail-push",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "pushTest": {
    "method": "POST",
    "path": "/api/account/mail-push/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "putGmailIntegration": {
    "method": "PUT",
    "path": "/api/integrations/gmail",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "putMetaFacebookConfig": {
    "method": "PUT",
    "path": "/api/account/integrations/meta/facebook/configuration",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "putMetaInstagramConfig": {
    "method": "PUT",
    "path": "/api/account/integrations/meta/instagram/configuration",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "putMetaThreadsConfig": {
    "method": "PUT",
    "path": "/api/account/integrations/meta/threads/configuration",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "putMetaWhatsappConfig": {
    "method": "PUT",
    "path": "/api/account/integrations/meta/whatsapp/configuration",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "putNativeWebsiteConnection": {
    "method": "PUT",
    "path": "/api/account/chat/connections/native-website",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "readMailDraftVersion": {
    "method": "GET",
    "path": "/api/mail/drafts/version",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "account": "string",
      "id": "string"
    }
  },
  "reconcileWhatsappTemplate": {
    "method": "POST",
    "path": "/api/account/integrations/meta/whatsapp/templates/reconcile",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "refreshMetaThreads": {
    "method": "POST",
    "path": "/api/account/integrations/meta/threads/refresh",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "routinesHistory": {
    "method": "GET",
    "path": "/api/account/routines/history",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "ruleId": "string",
      "taskId": "string",
      "before": "string"
    }
  },
  "routinesList": {
    "method": "GET",
    "path": "/api/account/routines",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "routinesPreview": {
    "method": "POST",
    "path": "/api/account/routines/preview",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "routinesRetry": {
    "method": "POST",
    "path": "/api/account/routines/{runId}/retry",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "runId": "string"
    }
  },
  "routinesRotateKey": {
    "method": "POST",
    "path": "/api/account/routines/{id}/rotate-key",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "id": "string"
    }
  },
  "routinesRun": {
    "method": "POST",
    "path": "/api/account/routines/{id}/run",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "id": "string"
    }
  },
  "routinesSave": {
    "method": "POST",
    "path": "/api/account/routines",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "routinesToggle": {
    "method": "POST",
    "path": "/api/account/routines/{id}/toggle",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "id": "string"
    }
  },
  "saveMailDraft": {
    "method": "POST",
    "path": "/api/mail/drafts/save",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "queryTypes": {
      "account": "string"
    }
  },
  "sendWhatsappTemplate": {
    "method": "POST",
    "path": "/api/account/integrations/meta/whatsapp/templates/send",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "shippingQuoteRates": {
    "method": "POST",
    "path": "/api/account/integrations/shipping/rates",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "shippingToolQuoteRates": {
    "method": "POST",
    "path": "/api/account/tools/shipping-rates",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "socialInboxChannelUpdate": {
    "method": "PATCH",
    "path": "/api/account/chat/inbox/configuration/channel",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "socialInboxConfigurationRead": {
    "method": "GET",
    "path": "/api/account/chat/inbox/configuration",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "socialInboxConfigurationUpdate": {
    "method": "PUT",
    "path": "/api/account/chat/inbox/configuration",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "socialInboxMessagesRead": {
    "method": "POST",
    "path": "/api/account/chat/inbox/messages",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "socialInboxPageRead": {
    "method": "POST",
    "path": "/api/account/chat/inbox/page",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "socialInboxRead": {
    "method": "GET",
    "path": "/api/account/chat/inbox",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "socialInboxReply": {
    "method": "POST",
    "path": "/api/account/chat/inbox/reply",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "socialInboxWebhookStatusRead": {
    "method": "GET",
    "path": "/api/account/chat/inbox/webhook-status",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "startMetaFacebookOauth": {
    "method": "GET",
    "path": "/api/account/integrations/meta/facebook/oauth/start",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "startMetaInstagramOauth": {
    "method": "GET",
    "path": "/api/account/integrations/meta/instagram/oauth/start",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "startMetaThreadsOauth": {
    "method": "GET",
    "path": "/api/account/integrations/meta/threads/oauth/start",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "systemCapabilities": {
    "method": "GET",
    "path": "/api/system/capabilities",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "tasksAddLink": {
    "method": "POST",
    "path": "/api/account/tasks/{taskId}/links",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "taskId": "string"
    }
  },
  "tasksAddNote": {
    "method": "POST",
    "path": "/api/account/tasks/{taskId}/notes",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "taskId": "string"
    }
  },
  "tasksBatchLookupLinks": {
    "method": "POST",
    "path": "/api/account/tasks/links/lookup",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "tasksCreate": {
    "method": "POST",
    "path": "/api/account/tasks",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "tasksDeleteReminder": {
    "method": "DELETE",
    "path": "/api/account/tasks/{taskId}/reminder",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "taskId": "string"
    }
  },
  "tasksGet": {
    "method": "GET",
    "path": "/api/account/tasks/{taskId}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "taskId": "string"
    }
  },
  "tasksList": {
    "method": "GET",
    "path": "/api/account/tasks",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "search": "string",
      "status": "string",
      "openOnly": "boolean",
      "dueToday": "boolean",
      "overdue": "boolean",
      "assignee": "string",
      "priority": "string",
      "originType": "string",
      "customerRef": "string",
      "mailThreadRef": "string",
      "chatConversationRef": "string",
      "cursor": "string",
      "limit": "integer",
      "tzOffsetMinutes": "integer"
    }
  },
  "tasksListActivities": {
    "method": "GET",
    "path": "/api/account/tasks/{taskId}/activities",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "cursor": "string",
      "limit": "integer"
    },
    "pathTypes": {
      "taskId": "string"
    }
  },
  "tasksRemoveLink": {
    "method": "DELETE",
    "path": "/api/account/tasks/{taskId}/links/{linkId}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "taskId": "string",
      "linkId": "string"
    }
  },
  "tasksSummary": {
    "method": "GET",
    "path": "/api/account/tasks/summary",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "tzOffsetMinutes": "integer"
    }
  },
  "tasksUpdate": {
    "method": "PATCH",
    "path": "/api/account/tasks/{taskId}",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "taskId": "string"
    }
  },
  "tasksUpdateStatus": {
    "method": "PATCH",
    "path": "/api/account/tasks/{taskId}/status",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "taskId": "string"
    }
  },
  "tasksUpsertReminder": {
    "method": "PUT",
    "path": "/api/account/tasks/{taskId}/reminder",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "taskId": "string"
    }
  },
  "testGmailIntegration": {
    "method": "POST",
    "path": "/api/integrations/gmail/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "toolsSettingsGet": {
    "method": "GET",
    "path": "/api/account/tools/settings",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "toolsSettingsUpdate": {
    "method": "PATCH",
    "path": "/api/account/tools/settings",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "translationTextRun": {
    "method": "POST",
    "path": "/api/account/translation/text",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "upsConfigGet": {
    "method": "GET",
    "path": "/api/account/integrations/ups",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "upsConfigTest": {
    "method": "POST",
    "path": "/api/account/integrations/ups/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "upsConfigUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/ups",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "vaultwardenConfigGet": {
    "method": "GET",
    "path": "/api/account/integrations/vaultwarden",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "vaultwardenConfigTest": {
    "method": "POST",
    "path": "/api/account/integrations/vaultwarden/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "vaultwardenConfigUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/vaultwarden",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "vaultwardenPinUpdate": {
    "method": "POST",
    "path": "/api/account/integrations/vaultwarden/pin",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "vaultwardenUnlock": {
    "method": "POST",
    "path": "/api/account/integrations/vaultwarden/unlock",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "verifyMetaWhatsappConfig": {
    "method": "POST",
    "path": "/api/account/integrations/meta/whatsapp/verify",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "webdavActivityList": {
    "method": "GET",
    "path": "/api/account/webdav/activity",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "limit": "integer",
      "cursor": "string"
    }
  },
  "webdavCredentialCreate": {
    "method": "POST",
    "path": "/api/account/webdav/credentials",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "webdavCredentialResetPassword": {
    "method": "POST",
    "path": "/api/account/webdav/credentials/{id}/reset-password",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "id": "string"
    }
  },
  "webdavCredentialRevealPassword": {
    "method": "POST",
    "path": "/api/account/webdav/credentials/{id}/reveal-password",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "id": "string"
    }
  },
  "webdavCredentialRevoke": {
    "method": "POST",
    "path": "/api/account/webdav/credentials/{id}/revoke",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "id": "string"
    }
  },
  "webdavCredentialsList": {
    "method": "GET",
    "path": "/api/account/webdav/credentials",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "webdavDownload": {
    "method": "GET",
    "path": "/api/account/webdav/files/download",
    "transport": "binary",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "path": "string"
    }
  },
  "webdavEntryDelete": {
    "method": "POST",
    "path": "/api/account/webdav/files/delete",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "webdavEntryMove": {
    "method": "POST",
    "path": "/api/account/webdav/files/move",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "webdavEntryRename": {
    "method": "POST",
    "path": "/api/account/webdav/files/rename",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "webdavFilesList": {
    "method": "GET",
    "path": "/api/account/webdav/files",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "path": "string",
      "search": "string"
    }
  },
  "webdavFolderCreate": {
    "method": "POST",
    "path": "/api/account/webdav/folders",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "webdavSettingsGet": {
    "method": "GET",
    "path": "/api/account/webdav/settings",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "refresh": "boolean"
    }
  },
  "webdavSettingsUpdate": {
    "method": "PATCH",
    "path": "/api/account/webdav/settings",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "webdavUpload": {
    "method": "POST",
    "path": "/api/account/webdav/files/upload",
    "transport": "upload",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/octet-stream"
    ],
    "queryTypes": {
      "directory": "string",
      "filename": "string",
      "overwrite": "boolean"
    }
  },
  "websiteChatDownload": {
    "method": "GET",
    "path": "/api/public/website-chat/attachments",
    "transport": "binary",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "id": "string"
    }
  },
  "websiteChatUpload": {
    "method": "POST",
    "path": "/api/public/website-chat/attachments",
    "transport": "upload",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/octet-stream"
    ],
    "queryTypes": {
      "filename": "string"
    }
  },
  "wechatBotBindCancel": {
    "method": "POST",
    "path": "/api/account/integrations/wechat-bot/bind/cancel",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "wechatBotBindPoll": {
    "method": "POST",
    "path": "/api/account/integrations/wechat-bot/bind/poll",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "wechatBotBindStart": {
    "method": "POST",
    "path": "/api/account/integrations/wechat-bot/bind",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "wechatBotManage": {
    "method": "POST",
    "path": "/api/account/integrations/wechat-bot/manage",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "wechatBotStatus": {
    "method": "GET",
    "path": "/api/account/integrations/wechat-bot",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "workspaceCreateLabel": {
    "method": "POST",
    "path": "/api/account/labels",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "workspaceDeleteLabel": {
    "method": "DELETE",
    "path": "/api/account/labels/{id}",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "pathTypes": {
      "id": "string"
    }
  },
  "workspaceListLabelAssignments": {
    "method": "GET",
    "path": "/api/account/labels/assignments",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": [],
    "queryTypes": {
      "entityType": "string",
      "entityRefs": "string"
    }
  },
  "workspaceListLabels": {
    "method": "GET",
    "path": "/api/account/labels",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "workspaceReorderLabels": {
    "method": "POST",
    "path": "/api/account/labels/reorder",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "workspaceSetLabelAssignments": {
    "method": "PUT",
    "path": "/api/account/labels/assignments",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "workspaceUpdateLabel": {
    "method": "PATCH",
    "path": "/api/account/labels/{id}",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ],
    "pathTypes": {
      "id": "string"
    }
  },
  "yuntuConfigGet": {
    "method": "GET",
    "path": "/api/account/integrations/yuntu",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "yuntuConfigTest": {
    "method": "POST",
    "path": "/api/account/integrations/yuntu/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "yuntuConfigUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/yuntu",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "zernioConfigurationRead": {
    "method": "GET",
    "path": "/api/account/integrations/zernio/configuration",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  },
  "zernioConfigurationTest": {
    "method": "POST",
    "path": "/api/account/integrations/zernio/test",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "zernioConfigurationUpdate": {
    "method": "PUT",
    "path": "/api/account/integrations/zernio/configuration",
    "transport": "json",
    "bodyRequired": true,
    "bodyContentTypes": [
      "application/json"
    ]
  },
  "zernioStatus": {
    "method": "GET",
    "path": "/api/account/integrations/zernio/status",
    "transport": "json",
    "bodyRequired": false,
    "bodyContentTypes": []
  }
};
