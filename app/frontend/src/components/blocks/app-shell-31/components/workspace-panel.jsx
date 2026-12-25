import { WorkspaceContent } from './workspace-content';

// A single shared sheet for the current page. Business view switches belong
// in their existing page navigation, not in the workspace frame.
export function WorkspacePanel({ children, assistant, contentKey }) {
  return (
    <div
      data-workspace-panel=""
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-[calc(var(--radius)+12px)] border border-(--color-workspace-outline) bg-(--shell-sheet)"
    >
      <div data-workspace-main="" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          key={contentKey}
          data-workspace-content=""
          className="scrollbar relative flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
        >
          {children ?? <WorkspaceContent />}
        </div>
      </div>
      {assistant}
    </div>
  );
}
