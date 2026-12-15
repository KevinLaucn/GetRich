import type { PointerEvent, ReactNode } from 'react';
import { DataGridContainer } from '@/components/reui/data-grid/data-grid';
import { ListGlide } from '@/components/common/ListGlide';
import { useListGlide } from '@/hooks/useListGlide';
import '@/components/common/workspace-tabs.css';
import './crm-grid-surface.css';

export interface CrmGridSurfaceProps {
  resetKey: string;
  children: ReactNode;
}

export function CrmGridSurface({ resetKey, children }: CrmGridSurfaceProps) {
  const body = useListGlide(resetKey, { trackWidth: true, rowSelector: 'tbody tr[data-row-id]' });
  const head = useListGlide(resetKey, { trackWidth: true, rowSelector: 'thead th[data-col-id]' });
  function move(event: PointerEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement | null;
    const isHead = Boolean(target?.closest('thead'));
    (isHead ? body : head).clearHover();
    (isHead ? head : body).bindings.onPointerMove(event);
  }
  return (
    <div
      className="glide-list workspace-tab-rail workspace-data-grid overflow-x-auto"
      onPointerOver={move}
      onPointerMove={move}
      onPointerLeave={() => {
        body.bindings.onPointerLeave();
        head.bindings.onPointerLeave();
      }}
      onScroll={() => {
        body.clearHover();
        head.clearHover();
      }}
    >
      <ListGlide hover={body.hover} />
      <ListGlide hover={head.hover} className="workspace-tab-hover" />
      <DataGridContainer className="overflow-visible">{children}</DataGridContainer>
    </div>
  );
}
