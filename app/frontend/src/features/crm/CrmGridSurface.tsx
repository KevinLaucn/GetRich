import type { ReactNode } from 'react';
import { DataGridContainer } from '@/components/reui/data-grid/data-grid';
import './crm-grid-surface.css';

export function CrmGridSurface({ children }: { children: ReactNode }) {
  return (
    <div className="workspace-data-grid workspace-scroll-no-gutter min-h-0 flex-1 overflow-auto">
      <DataGridContainer className="overflow-visible">{children}</DataGridContainer>
    </div>
  );
}
