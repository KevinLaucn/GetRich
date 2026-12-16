import type { ReactNode } from 'react';
import { DataGridContainer } from '@/components/reui/data-grid/data-grid';
import './crm-grid-surface.css';

export function CrmGridSurface({ children }: { children: ReactNode }) {
  return (
    <div className="workspace-data-grid overflow-x-auto">
      <DataGridContainer className="overflow-visible">{children}</DataGridContainer>
    </div>
  );
}
