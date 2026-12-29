import type { ReactNode } from 'react';
import { Check, ChevronDown, CircleAlert } from 'lucide-react';
import { IntegrationBrand } from '@/components/common/IntegrationBrand';
import { workspaceFieldSurface } from '@/components/common/WorkspaceField';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import {
  AnimatedCollapsibleContent,
  Collapsible,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';

export const integrationDialogFooter =
  'workspace-card-surface shrink-0 flex-row flex-wrap items-center justify-between gap-2 px-4 py-3 sm:justify-between [&>:last-child]:ms-auto';
export const integrationInputGroup = `${workspaceFieldSurface} min-w-0 [--input:var(--shell-line)]`;
export const integrationSelectTrigger = `${workspaceFieldSurface} min-w-0 w-full [&_[data-slot=select-value]]:min-w-0`;

export function IntegrationDialogIdentity({
  id,
  name,
  badge,
  connected,
}: {
  id: string;
  name: string;
  badge?: string;
  connected?: boolean;
}) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      <IntegrationBrand id={id} compact className="size-5" />
      <span className="wrap-anywhere">配置 {name}</span>
      {badge && <Badge variant={connected ? 'success-light' : 'outline'}>{badge}</Badge>}
    </span>
  );
}

const scopeNames: Readonly<Record<string, string>> = {
  'gmail.modify': '邮件读写',
  'gmail.settings.basic': '基础设置',
  openid: '身份验证',
  'userinfo.email': '邮箱地址',
  'userinfo.profile': '账号资料',
  'contacts.readonly': '联系人只读',
  'contacts.other.readonly': '其他联系人只读',
  instagram_basic: '账号资料',
  instagram_manage_messages: '消息管理',
  pages_messaging: '主页消息',
  pages_manage_metadata: '元数据管理',
  pages_read_engagement: '互动读取',
  pages_show_list: '主页列表',
};

interface ScopeListProps {
  scopes: readonly string[];
  labels?: Readonly<Record<string, string>>;
  granted?: readonly string[] | null;
}

export function IntegrationScopeGrid({ scopes, labels = scopeNames, granted }: ScopeListProps) {
  const longest = scopes.reduce((length, key) => Math.max(length, key.length), 0);
  const width = longest > 20 ? 'long' : longest > 15 || scopes.length === 4 ? 'medium' : 'compact';
  return (
    <div className="integration-scopes" data-width={width} role="list" aria-label="权限列表">
      {scopes.map((key) => {
        const label = Object.hasOwn(labels, key) ? labels[key] : undefined;
        const allowed = granted?.includes(key);
        return (
          <Badge
            key={key}
            role="listitem"
            variant={allowed === false ? 'warning-light' : 'outline'}
            size="lg"
            className="h-auto min-h-5.5 w-full min-w-0 justify-between whitespace-normal"
          >
            {label && (
              <span className="flex shrink-0 items-center gap-1 text-xs font-normal">
                {allowed === true && <Check aria-label="已授权" />}
                {allowed === false && <CircleAlert aria-label="未授予" />}
                {label}
              </span>
            )}
            <code className="min-w-0 wrap-anywhere text-right font-mono text-xs font-normal text-muted-foreground">
              {key}
            </code>
          </Badge>
        );
      })}
    </div>
  );
}

export function IntegrationPermissions({
  defaultOpen = false,
  heading,
  children,
  ...list
}: ScopeListProps & { defaultOpen?: boolean; heading?: string; children?: ReactNode }) {
  return (
    <Collapsible defaultOpen={defaultOpen}>
      <CollapsibleTrigger
        render={<Button variant="ghost" type="button" size="xs" />}
        className="group"
      >
        <ChevronDown aria-hidden="true" className="size-3.5 group-aria-expanded:rotate-180" />
        权限明细
      </CollapsibleTrigger>
      <AnimatedCollapsibleContent>
        <div className="grid min-w-0 gap-2 pt-2">
          {heading && <small>{heading}</small>}
          <IntegrationScopeGrid {...list} />
          {children}
        </div>
      </AnimatedCollapsibleContent>
    </Collapsible>
  );
}

export { WorkspaceSecretInput as IntegrationSecretInput } from '@/components/common/WorkspaceSecretInput';
export type { WorkspaceSecretInputProps as IntegrationSecretInputProps } from '@/components/common/WorkspaceSecretInput';
