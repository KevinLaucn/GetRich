import { useQuery } from '@tanstack/react-query';
import { usesLiveData } from '@/config/data-source';
import {
  appQueryClient,
  getActiveCacheScopeKey,
  getMemoryCacheScope,
  queryKeys,
} from '@/lib/query-client';
import { usesAccountApi } from '@/services/auth/account-session';
import { requestAccountOperation } from '@/services/http-client';

export type LabelEntityType =
  | 'mail_thread'
  | 'chat_conversation'
  | 'customer'
  | 'contact'
  | 'task';

export type LabelColorToken =
  | 'amber'
  | 'emerald'
  | 'indigo'
  | 'violet'
  | 'blue'
  | 'rose'
  | 'slate'
  | 'teal'
  | 'orange';

export interface WorkspaceLabel {
  id: string;
  code: string;
  name: string;
  colorToken: LabelColorToken | string;
  isPreset: boolean;
  sortOrder: number;
}

export interface WorkspaceLabelAssignment {
  entityRef: string;
  labelIds: string[];
}

export const LABEL_COLOR_OPTIONS: ReadonlyArray<{
  token: LabelColorToken;
  label: string;
  badgeVariant:
    | 'warning-light'
    | 'success-light'
    | 'primary-light'
    | 'focus-light'
    | 'info-light'
    | 'destructive-light'
    | 'secondary';
}> = [
  { token: 'amber', label: '琥珀', badgeVariant: 'warning-light' },
  { token: 'emerald', label: '翠绿', badgeVariant: 'success-light' },
  { token: 'blue', label: '湛蓝', badgeVariant: 'info-light' },
  { token: 'indigo', label: '靛青', badgeVariant: 'primary-light' },
  { token: 'violet', label: '紫罗兰', badgeVariant: 'focus-light' },
  { token: 'rose', label: '玫瑰红', badgeVariant: 'destructive-light' },
  { token: 'teal', label: '青绿', badgeVariant: 'success-light' },
  { token: 'orange', label: '橙色', badgeVariant: 'warning-light' },
  { token: 'slate', label: '石板灰', badgeVariant: 'secondary' },
];

export function resolveLabelBadgeVariant(colorToken: string) {
  return (
    LABEL_COLOR_OPTIONS.find((item) => item.token === colorToken)?.badgeVariant ?? 'outline'
  );
}

export async function invalidateWorkspaceLabelQueries(): Promise<void> {
  await appQueryClient.invalidateQueries({ queryKey: queryKeys.labels.all });
}

export async function fetchWorkspaceLabels(signal?: AbortSignal): Promise<WorkspaceLabel[]> {
  const response = await requestAccountOperation('workspaceListLabels', {
    signal,
  });
  return response.items;
}

export async function createWorkspaceLabel(input: {
  name: string;
  colorToken?: LabelColorToken | string;
}): Promise<WorkspaceLabel> {
  const created = await requestAccountOperation('workspaceCreateLabel', {
    body: { name: input.name, colorToken: input.colorToken ?? null },
  });
  await invalidateWorkspaceLabelQueries();
  return created;
}

export async function updateWorkspaceLabel(
  id: string,
  input: {
    name?: string;
    colorToken?: LabelColorToken | string;
    sortOrder?: number;
  },
): Promise<WorkspaceLabel> {
  const updated = await requestAccountOperation('workspaceUpdateLabel', {
    path: { id },
    body: {
      name: input.name ?? null,
      colorToken: input.colorToken ?? null,
      sortOrder: input.sortOrder ?? null,
    },
  });
  await invalidateWorkspaceLabelQueries();
  return updated;
}

export async function deleteWorkspaceLabel(id: string): Promise<void> {
  await requestAccountOperation('workspaceDeleteLabel', {
    path: { id },
  });
  await invalidateWorkspaceLabelQueries();
}

export async function reorderWorkspaceLabels(ids: string[]): Promise<void> {
  await requestAccountOperation('workspaceReorderLabels', {
    body: { ids },
  });
  await invalidateWorkspaceLabelQueries();
}

export async function fetchEntityLabelAssignments(
  entityType: LabelEntityType,
  entityRefs: readonly string[],
  signal?: AbortSignal,
): Promise<WorkspaceLabelAssignment[]> {
  const cleaned = entityRefs.map((r) => r.trim()).filter(Boolean);
  if (!cleaned.length) return [];
  const response = await requestAccountOperation('workspaceListLabelAssignments', {
    query: {
      entityType,
      entityRefs: cleaned.join(','),
    },
    signal,
  });
  return response.items;
}

export async function setEntityLabelAssignments(
  entityType: LabelEntityType,
  entityRef: string,
  labelIds: readonly string[],
): Promise<WorkspaceLabelAssignment> {
  const result = await requestAccountOperation('workspaceSetLabelAssignments', {
    body: {
      entityType,
      entityRef,
      labelIds: [...labelIds],
    },
  });
  await appQueryClient.invalidateQueries({
    queryKey: queryKeys.labels.entityAssignments(
      getActiveCacheScopeKey() || getMemoryCacheScope(),
      entityType,
    ),
  });
  return result;
}

export function useWorkspaceLabels(profile?: { dataSource?: string } | null) {
  const live = usesLiveData(profile as never) && usesAccountApi;
  const scope = getActiveCacheScopeKey() || getMemoryCacheScope();
  const query = useQuery({
    queryKey: queryKeys.labels.list(scope),
    queryFn: ({ signal }) => fetchWorkspaceLabels(signal),
    enabled: live,
  });

  return {
    live,
    labels: query.data ?? [],
    isLoading: live && query.isPending,
    isError: live && query.isError,
    error: query.error,
    refetch: query.refetch,
  };
}
