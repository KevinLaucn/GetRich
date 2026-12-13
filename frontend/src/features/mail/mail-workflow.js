import { mailWorkflowLabels } from '../../config/mail-views.js';
import { indexMailThreads, readMailThread } from './mail-threads.js';
import { scheduledFolder } from './mail-schedule.js';

const excludedFolders = new Set(['草稿', '垃圾邮件', '废纸篓', scheduledFolder]);
export const isMailWorkflowView = (view) => mailWorkflowLabels.includes(view);
export const matchesMailWorkflow = (message, label) =>
  !excludedFolders.has(message.folder) && (message.labels ?? []).includes(label);

export function withMailWorkflowLabels(index, message) {
  const members = readMailThread(index, message);
  const labels = new Set(message.labels);
  for (const label of mailWorkflowLabels) {
    if (members.some((member) => matchesMailWorkflow(member, label))) labels.add(label);
  }
  return { ...message, labels: [...labels] };
}

// Keep existing message-label storage, but treat these two workflow tags as a
// thread marker: remove from all eligible members; add to the selected one.
export function toggleMailWorkflowLabel(rows, id, label) {
  const message = rows.find((row) => row.id === id);
  if (!message || excludedFolders.has(message.folder) || !isMailWorkflowView(label)) return rows;
  const marked = new Set(
    readMailThread(indexMailThreads(rows), message)
      .filter((member) => matchesMailWorkflow(member, label))
      .map((member) => member.id),
  );
  if (marked.size) {
    return rows.map((row) =>
      marked.has(row.id) ? { ...row, labels: row.labels.filter((tag) => tag !== label) } : row,
    );
  }
  return rows.map((row) =>
    row.id === id ? { ...row, labels: [...(row.labels ?? []), label] } : row,
  );
}
