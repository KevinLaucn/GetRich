import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Skeleton } from '@/components/ui/skeleton';

export interface SettingsGroupProps {
  id: string;
  title: string;
  description?: string;
  icon?: LucideIcon;
  children: ReactNode;
}

export function SettingsGroup({ id, title, description, icon: Icon, children }: SettingsGroupProps) {
  return (
    <section aria-labelledby={id} className="@container">
      <Frame spacing="default">
        <FrameHeader>
          <FrameTitle className="flex items-center gap-2">
            {Icon && <Icon className="size-4 text-muted-foreground" aria-hidden="true" />}
            <h2 id={id}>{title}</h2>
          </FrameTitle>
          {description && <small className="text-muted-foreground">{description}</small>}
        </FrameHeader>
        <FramePanel fit className="px-0! py-0!">
          <dl className="divide-y divide-border">{children}</dl>
        </FramePanel>
      </Frame>
    </section>
  );
}

export interface SettingsRowProps {
  title: ReactNode;
  description?: ReactNode;
  labelFor?: string;
  children?: ReactNode;
  loading?: boolean;
}

export function SettingsRow({
  title,
  description,
  labelFor,
  children,
  loading = false,
}: SettingsRowProps) {
  return (
    <div className="grid min-w-0 items-center gap-x-4 gap-y-2 px-(--frame-panel-header-px) py-(--frame-panel-py) @sm:grid-cols-[minmax(0,1fr)_fit-content(56%)]">
      <dt className="min-w-0 flex-1">
        {labelFor ? <label htmlFor={labelFor}>{title}</label> : title}
        {description && <small className="block text-muted-foreground">{description}</small>}
      </dt>
      <dd className="min-w-0 max-w-full @sm:justify-self-end" aria-busy={loading || undefined}>
        {loading ? (
          <div className="relative">
            <div className="invisible" inert>
              {children}
            </div>
            <Skeleton
              className="absolute inset-0 rounded-full motion-reduce:animate-none"
              aria-hidden="true"
            />
          </div>
        ) : (
          children
        )}
      </dd>
    </div>
  );
}
