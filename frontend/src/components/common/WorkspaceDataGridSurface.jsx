import { DataGridContainer } from '@/components/reui/data-grid/data-grid';
import { ListGlide } from './ListGlide';
import { useListGlide } from '@/hooks/useListGlide';
import './workspace-tabs.css';
import './workspace-data-grid.css';

export function WorkspaceDataGridSurface({ resetKey, children }) {
  const body = useListGlide(resetKey, { trackWidth: true, rowSelector: 'tbody tr[data-row-id]' });
  const head = useListGlide(resetKey, { trackWidth: true, rowSelector: 'thead th[data-col-id]' });
  function move(event) {
    const isHead = Boolean(event.target.closest('thead'));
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
