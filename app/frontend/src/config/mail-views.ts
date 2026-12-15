export const defaultMailView = '邮件' as const;
export const mailWorkflowLabels = ['待回复', '跟进'] as const;
export type MailView = typeof defaultMailView | (typeof mailWorkflowLabels)[number];
export const mailViews: MailView[] = [defaultMailView, ...mailWorkflowLabels];
