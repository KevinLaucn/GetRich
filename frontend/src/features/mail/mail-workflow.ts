import { mailWorkflowLabels } from '../../config/mail-views.ts';
import { indexMailThreads, readMailThread, type MailThreadItem } from './mail-threads.ts';
import { scheduledFolder } from './mail-schedule.ts';

const excludedFolders = new Set(['草稿', '垃圾邮件', '废纸篓', scheduledFolder]);

export interface MailWorkflowMessage extends MailThreadItem {
  labels?: string[];
}

export const isMailWorkflowView = (view: string): boolean =>
  (mailWorkflowLabels as readonly string[]).includes(view);

export const matchesMailWorkflow = (
  message: MailWorkflowMessage,
  label: string,
): boolean => !excludedFolders.has(message.folder) && (message.labels ?? []).includes(label);

export function withMailWorkflowLabels<T extends MailWorkflowMessage>(
  index: Map<string, T[]>,
  message: T,
): T {
  const members = readMailThread(index, message);
  const labels = new Set(message.labels ?? []);
  for (const label of mailWorkflowLabels) {
    if (members.some((member) => matchesMailWorkflow(member, label))) labels.add(label);
  }
  return { ...message, labels: [...labels] };
}

export function toggleMailWorkflowLabel<T extends MailWorkflowMessage>(
  rows: T[],
  id: string,
  label: string,
): T[] {
  const message = rows.find((row) => row.id === id);
  if (!message || excludedFolders.has(message.folder) || !isMailWorkflowView(label)) return rows;
  const marked = new Set(
    readMailThread(indexMailThreads(rows), message)
      .filter((member) => matchesMailWorkflow(member, label))
      .map((member) => member.id),
  );
  if (marked.size) {
    return rows.map((row) =>
      marked.has(row.id)
        ? { ...row, labels: (row.labels ?? []).filter((tag) => tag !== label) }
        : row,
    );
  }
  return rows.map((row) =>
    row.id === id ? { ...row, labels: [...(row.labels ?? []), label] } : row,
  );
}
