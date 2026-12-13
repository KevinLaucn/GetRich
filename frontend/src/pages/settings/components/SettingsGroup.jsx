import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';

export function SettingsGroup({ id, title, description, icon: Icon, children }) {
  return (
    <section aria-labelledby={id}>
      <Frame spacing="sm">
        <FrameHeader>
          <FrameTitle className="flex items-center gap-2">
            {Icon && <Icon className="size-4 text-muted-foreground" aria-hidden="true" />}
            <h2 id={id}>{title}</h2>
          </FrameTitle>
          {description && <small className="text-muted-foreground">{description}</small>}
        </FrameHeader>
        <FramePanel fit>
          <dl className="divide-y divide-border">{children}</dl>
        </FramePanel>
      </Frame>
    </section>
  );
}

export function SettingsRow({ title, description, labelFor, children }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0">
      <dt className="min-w-0">
        {labelFor ? <label htmlFor={labelFor}>{title}</label> : title}
        {description && <small className="block text-muted-foreground">{description}</small>}
      </dt>
      <dd className="min-w-0 max-w-full">{children}</dd>
    </div>
  );
}
