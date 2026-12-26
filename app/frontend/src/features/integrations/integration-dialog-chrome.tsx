import { Badge } from '@/components/reui/badge';
import { IconTile } from '@/components/reui/icon-tile';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';

export const integrationDialogFooter =
  'workspace-card-surface flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-(--color-divider) px-5 py-3';

export function IntegrationDialogIdentity({ id, name, purpose, badge }: {
  id: string;
  name: string;
  purpose?: string;
  badge?: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <IconTile variant="outline" className={undefined} render={undefined}>
        <IntegrationBrand id={id} compact />
      </IconTile>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium">{name}</span>
        {purpose && <span className="text-xs text-muted-foreground">{purpose}</span>}
      </div>
      {badge && <Badge variant="outline" size={undefined} radius={undefined} render={undefined} className="shrink-0">{badge}</Badge>}
    </div>
  );
}

export { WorkspaceSecretInput as IntegrationSecretInput } from '@/components/common/WorkspaceSecretInput';
export type { WorkspaceSecretInputProps as IntegrationSecretInputProps } from '@/components/common/WorkspaceSecretInput';
