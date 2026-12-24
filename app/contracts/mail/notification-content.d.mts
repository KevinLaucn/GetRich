export interface MailNotificationProfileInput {
  mailNotificationPreview?: boolean;
}

export interface MailNotificationPreviewInput {
  sender?: string;
  subject?: string;
  snippet?: string;
  [key: string]: unknown;
}

export interface MailNotificationContent {
  title: string;
  subtitle: string;
  description: string;
  body: string;
}

export declare function mailNotificationContent(
  profile: MailNotificationProfileInput,
  preview?: MailNotificationPreviewInput,
): MailNotificationContent;

export interface MailPreviewBatchItem {
  accountId: string;
  messages: Array<{ timestamp?: number } & Record<string, unknown>>;
}

export declare function newestMailNotification(
  results: Array<PromiseSettledResult<MailPreviewBatchItem>>,
): ({ timestamp?: number; accountId: string } & Record<string, unknown>) | null;

export declare function recoveredMailSummaryContent(event: unknown):
  { title: string; description: string } | null;
