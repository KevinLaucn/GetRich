'use client';
// Opts the grid out of React Compiler. Its parts read state through builder
// calls on rows, columns and headers that keep their identity across renders
// (row.getIsExpanded(), column.getIsResizing()); compiled, those reads are
// cached against the unchanged object and never run again. The grid memoizes
// by hand instead, and the component that renders it still compiles.
'use no memo';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { mergeDataGridI18n } from '@/components/reui/data-grid/data-grid-i18n';
import {
  cellSelectionFeature,
  columnFacetingFeature,
  columnFilteringFeature,
  columnOrderingFeature,
  columnPinningFeature,
  columnResizingFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  createExpandedRowModel,
  createFacetedRowModel,
  createFacetedUniqueValues,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  globalFilteringFeature,
  metaHelper,
  rowExpandingFeature,
  rowPaginationFeature,
  rowPinningFeature,
  rowSelectionFeature,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_alphanumericCaseSensitive,
  sortFn_basic,
  sortFn_datetime,
  sortFn_text,
  sortFn_textCaseSensitive,
  tableFeatures,
} from '@tanstack/react-table';

import { cn } from 'cn';

/**
 * The batteries-included feature bundle every ReUI data-grid example builds
 * on. v9 requires each table to declare its features up front, and the grid's
 * render path needs the ones registered here: `columnVisibilityFeature` alone
 * gates `row.getVisibleCells()`, so even a grid that never hides a column
 * needs it to render at all.
 *
 * Pass it straight through for the full grid:
 *
 * ```tsx
 * const table = useTable({ features: dataGridFeatures, columns, data })
 * ```
 *
 * Extend it when a grid needs more, keeping each prerequisite feature ahead of
 * the slot that depends on it:
 *
 * ```tsx
 * const features = tableFeatures({
 *   ...dataGridFeatures,
 *   columnGroupingFeature,
 *   groupedRowModel: createGroupedRowModel(),
 * })
 * ```
 *
 * Or drop it entirely and hand `<DataGrid>` a leaner table - the components
 * accept any bundle, so you keep full ownership of the TanStack core.
 */
export const dataGridFeatures = tableFeatures({
  columnVisibilityFeature,
  columnOrderingFeature,
  columnPinningFeature,
  columnSizingFeature,
  // columnResizingFeature requires columnSizingFeature, declared above.
  columnResizingFeature,
  columnFilteringFeature,
  // Powers DataGridColumnFilter's column.getFacetedUniqueValues(). On v8 an
  // unregistered facet silently returned an empty map; on v9 the method would
  // not exist at all, so the faceted row models below are required, not
  // optional.
  columnFacetingFeature,
  // globalFilteringFeature requires columnFilteringFeature, declared above.
  globalFilteringFeature,
  rowSortingFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  rowExpandingFeature,
  rowPinningFeature,
  // Registration alone is inert: it seeds a `cellSelection: []` slice and
  // prototype methods but binds no DOM handlers, so grids without
  // `tableLayout.cellSelection` render and behave exactly as before.
  cellSelectionFeature,
  sortedRowModel: createSortedRowModel(),
  filteredRowModel: createFilteredRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  expandedRowModel: createExpandedRowModel(),
  facetedRowModel: createFacetedRowModel(),
  facetedUniqueValues: createFacetedUniqueValues(),
  // Every built-in v9 ships. A string `sortFn` resolves against this map
  // alone, and `sortFn: "auto"` infers a name ("alphanumeric", "text" or
  // "datetime") from the first row's value - so a partial map makes auto
  // sorting warn and silently fall back on ordinary string columns.
  sortFns: {
    alphanumeric: sortFn_alphanumeric,
    alphanumericCaseSensitive: sortFn_alphanumericCaseSensitive,
    basic: sortFn_basic,
    datetime: sortFn_datetime,
    text: sortFn_text,
    textCaseSensitive: sortFn_textCaseSensitive,
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  columnMeta: metaHelper(),
});

/** Label for headers / column visibility: `meta.headerTitle`, string `columnDef.header`, or `column.id`. */
export function getColumnHeaderLabel(column) {
  const meta = column.columnDef.meta;
  if (typeof meta?.headerTitle === 'string') return meta.headerTitle;
  const defHeader = column.columnDef.header;
  if (typeof defHeader === 'string') return defHeader;
  return String(column.id);
}

/**
 * meta.headerColSpan: the sibling leaves each owning leaf's header covers,
 * by owner id. Each must render right after the last in its pin family, or
 * the span ends there; the header rows, the resize indicator and the move
 * and drop targets all read spans from here.
 */
export function getDataGridHeaderSpans(table) {
  const spans = new Map();
  const families = [
    table.getStartVisibleLeafColumns(),
    table.getCenterVisibleLeafColumns(),
    table.getEndVisibleLeafColumns(),
  ];

  for (const family of families) {
    for (let index = 0; index < family.length; index++) {
      const owner = family[index];
      const span = Math.floor(owner.columnDef.meta?.headerColSpan ?? 1);
      if (span < 2) continue;

      // The next span - 1 siblings in definition order, so a span never
      // leaves its parent group; a hidden one is skipped, not a gap.
      const siblings = owner.parent?.columns ?? table.getAllColumns();
      const at = siblings.findIndex((sibling) => sibling.id === owner.id);
      const intended =
        at < 0 ? [] : siblings.slice(at + 1, at + span).filter((sibling) => sibling.getIsVisible());
      const covered = [];
      for (const sibling of intended) {
        const next = family[index + 1 + covered.length];
        if (next?.id !== sibling.id) break;
        covered.push(next);
      }
      if (!covered.length) continue;

      spans.set(owner.id, covered);
      index += covered.length;
    }
  }

  return spans;
}

/**
 * The td contract for spreadsheet selection. Call inside a
 * `Subscribe source={table.atoms.cellSelection}` render only: the reads are
 * builder calls whose state dependency React Compiler cannot see, exactly the
 * trap the row-selection checkbox documents.
 */
export function getDataGridCellSelectionCellAttrs(cell) {
  const selected = cell.getIsSelected();
  const edges = cell.getSelectionEdges();
  return {
    'aria-selected': selected,
    'data-col-id': cell.column.id,
    'data-cell-selected': selected || undefined,
    'data-cell-focused': cell.getIsFocused() || undefined,
    'data-cell-edge-top': edges.top || undefined,
    'data-cell-edge-right': edges.right || undefined,
    'data-cell-edge-bottom': edges.bottom || undefined,
    'data-cell-edge-left': edges.left || undefined,
  };
}

/**
 * Selection chrome for a body td, activated by the data attributes above plus
 * the imperatively toggled `data-cell-fill-target` (fill-drag preview, written
 * outside React like the resize indicator). A ::before overlay, not outline
 * or box-shadow: an outline ring hugs the cell box and cannot line up with
 * the gridlines the perimeter paints on, and the pinned-column dividers
 * already own the cell's shadow slot (tailwind-merge would collapse a second
 * shadow-[...] into it).
 */
export const dataGridCellSelectionCellClasses = cn(
  'relative select-none',
  // A light tint: the selection must read as a range without drowning the
  // gridlines under a heavy fill. The focused cell stays unfilled. Pinned
  // cells must stay OPAQUE (they hide scrolled content), so they get the
  // tint pre-mixed over the background, and the focused pinned cell keeps
  // a solid background instead of turning transparent.
  'data-[cell-selected]:bg-primary/4',
  'data-[cell-selected]:data-pinned:bg-[color-mix(in_oklab,var(--primary)_4%,var(--data-grid-surface,var(--data-grid-card-surface,var(--background))))]',
  'data-[cell-focused]:bg-transparent!',
  'data-[cell-focused]:data-pinned:bg-[color:var(--data-grid-surface,var(--data-grid-card-surface,var(--background)))]!',
  // Every selection line is one layout-free ::before overlay per cell. It
  // reaches 1px BEYOND the cell so each line paints exactly ON the shared
  // gridline it replaces: the range perimeter and the interior dividers
  // share this geometry, so where they meet they coincide instead of
  // stacking into a wider edge, every side stays exactly 1px, and
  // selecting never adds real borders that shift layout. At the table's
  // own boundary there is no shared gridline and the overshoot leaves the
  // scrollable content box, where it is CLIPPED - the perimeter simply
  // vanished on the first column, last column and last row. So every
  // overshoot that can hit a boundary goes through a variable the
  // boundary cells zero out. Longhand inset utilities only, logical
  // start/end
  // so RTL mirrors for free; a separate override rule cannot do this,
  // equal-specificity variants leave shorthand-vs-longhand to sort order.
  "data-[cell-selected]:before:pointer-events-none data-[cell-selected]:before:absolute data-[cell-selected]:before:top-[var(--data-grid-overlay-top,-1px)] data-[cell-selected]:before:start-[var(--data-grid-overlay-start,-1px)] data-[cell-selected]:before:end-[var(--data-grid-overlay-end,-1px)] data-[cell-selected]:before:bottom-[var(--data-grid-overlay-bottom,-1px)] data-[cell-selected]:before:border-primary data-[cell-selected]:before:content-['']",
  "data-[cell-focused]:before:pointer-events-none data-[cell-focused]:before:absolute data-[cell-focused]:before:top-[var(--data-grid-overlay-top,-1px)] data-[cell-focused]:before:start-[var(--data-grid-overlay-start,-1px)] data-[cell-focused]:before:end-[var(--data-grid-overlay-end,-1px)] data-[cell-focused]:before:bottom-[var(--data-grid-overlay-bottom,-1px)] data-[cell-focused]:before:border-primary data-[cell-focused]:before:content-['']",
  // Interior dividers: selected cells repaint their own end and bottom
  // gridlines on the overlay, so gridline-less grids still divide a range.
  // The gray color is guarded by not- variants (higher specificity), so a
  // side that belongs to the range perimeter deterministically stays
  // primary.
  'data-[cell-selected]:before:border-e data-[cell-selected]:before:border-b',
  'data-[cell-selected]:not-data-[cell-edge-right]:before:border-e-border',
  'data-[cell-selected]:not-data-[cell-edge-bottom]:before:border-b-border',
  // The Sheets model: a single selected cell IS its own range, so the four
  // edge attributes below already draw its full primary box; inside a
  // larger range the anchor reads by its unfilled background alone. The
  // explicit ring only covers a focused cell with no selection at all.
  // Edge sides are logical (border-e/border-s): the feature derives edges
  // from display-order column indexes, which mirror in RTL.
  'data-[cell-focused]:not-data-[cell-selected]:before:border',
  'data-[cell-edge-top]:before:border-t data-[cell-edge-right]:before:border-e data-[cell-edge-bottom]:before:border-b data-[cell-edge-left]:before:border-s',
  // While a fill drag is live the preview border is the ONE painter for
  // the whole pending region, so the source cells' own chrome rests -
  // otherwise its lines double against the region border at every shared
  // edge. display is the no-cascade-fight switch (see below).
  'in-data-[cell-filling]:data-[cell-selected]:before:hidden',
  'in-data-[cell-filling]:data-[cell-focused]:before:hidden',
  // While the built-in editor is open its outline is the one border; the
  // edited cell's own overlay chrome hides so nothing peeks around the
  // flush editor. display is the switch because no other before: rule
  // sets it, so there is no cascade order to lose.
  'in-data-[cell-editing]:data-[cell-focused]:before:hidden',
  // Clamped to the cell edge at the grid's own boundary, the overlay's
  // lines sit flush against the container border instead of being clipped
  // away outside the scrollable content. A custom property has no cascade
  // fight to lose. First/last-child cover the boundary columns: when a
  // filler td follows the last data column, that cell's overshoot lands
  // INSIDE the table and needs no clamp, and the td:first/last-child of a
  // row are its logical start/end in RTL too.
  'in-[tr:last-child]:[--data-grid-overlay-bottom:0px]',
  // The top overshoot lands under a sticky header, which is positioned and
  // paints over it - so the first row's perimeter lost its top line. Clamp
  // inside the cell there, exactly like the other three boundaries.
  'in-[tr:first-child]:[--data-grid-overlay-top:0px]',
  'first:[--data-grid-overlay-start:0px]',
  'last:[--data-grid-overlay-end:0px]',
  // A pinned column is a boundary like the grid's own edges: the sticky
  // neighbor would cover an on-gridline overlay line, and re-painting it
  // from the pinned side doubles into a 2px blur whenever subpixel
  // positions disagree (browser zoom, fractional fill widths). One
  // painter instead: the overlay clamps inside its own cell there, the
  // same custom-property clamp the first and last cells use.
  '[&:has(+td[data-pinned])]:[--data-grid-overlay-end:0px]',
  '[&:has(+[data-slot=data-grid-table-fill-body-cell]:last-child)]:[--data-grid-overlay-end:0px]',
  '[&:has(+[data-slot=data-grid-table-fill-body-cell]+td[data-pinned])]:[--data-grid-overlay-end:0px]',
  '[td[data-pinned]+&]:[--data-grid-overlay-start:0px]',
  // Tint only: the dashed region outline is one overlay element drawn by
  // the fill session, so neighboring target cells never double their edges.
  'data-[cell-fill-target]:bg-primary/4',
  'data-[cell-fill-target]:data-pinned:bg-[color-mix(in_oklab,var(--primary)_4%,var(--data-grid-surface,var(--data-grid-card-surface,var(--background))))]',
);

/**
 * Row and column ids are consumer strings; DOM ids cannot carry spaces or
 * quotes. One shared sanitizer so `aria-activedescendant` writers and the id
 * renderers always agree on the same encoding.
 */
export function toDataGridDomId(value) {
  return value.replace(/[^\w-]/g, '_');
}

/**
 * Bookkeeping keyed on the TABLE STORE, never on a React instance: dev
 * StrictMode double-mounts the tree, so two controller instances serve one
 * page and only the first would remember what it absorbed - the second
 * reads the grown width as a user drag and freezes the column. The store
 * object is the one identity that provably survives that dance (the
 * absorbed sizing rides inside it), and the WeakMap lets a discarded
 * table take its bookkeeping with it.
 */
const dataGridAutoSizeStates = new WeakMap();

function getDataGridAutoSizeState(store) {
  let state = dataGridAutoSizeStates.get(store);
  if (!state) {
    state = {
      applied: null,
      settleTimer: null,
      pendingFreeSpace: 0,
      lastCommitAt: 0,
    };
    dataGridAutoSizeStates.set(store, state);
  }
  return state;
}

function createDataGridAutoSizeController(
  /**
   * A getter, not the table itself.
   *
   * v8 handed back one stable table whose state mutated in place, so a
   * controller could close over it. v9 returns a NEW table wrapper on every
   * state change, and a captured one keeps reporting the state it was built
   * with - here that meant `columnSizing` looked permanently empty, the
   * applied-once guard re-armed on every measurement, and the fill overwrote
   * whatever width the user had just dragged the column to.
   */
  getTable,
) {
  // Reflow coalescing: a live window drag streams a measurement per frame,
  // and every accepted commit re-renders the table. One leading commit
  // keeps single snaps (a maximize) instant; the rest of the stream parks
  // its latest value behind one trailing timer, so a continuous drag costs
  // two commits instead of sixty a second. The trailing timer may fire
  // after the grid unmounts; it re-reads the table then, and a sizing
  // write to the consumer's store is inert once nothing renders it.
  const SETTLE_MS = 150;

  // The armed column's reflow target at this free space. Shared by reflow,
  // which commits it, and preview, which only reports it.
  const resolveReflow = (freeSpace) => {
    const table = getTable();
    const state = getDataGridAutoSizeState(table.store);
    // LIVE state, never the render snapshot: a measurement can run between
    // our own sizing commit and React's re-render, and the stale snapshot
    // would hide the width this controller just wrote.
    const columnSizing = table.atoms.columnSizing?.get() ?? table.state.columnSizing;
    if (!state.applied) return null;
    const autoSizeColumn = table
      .getVisibleLeafColumns()
      .find((column) => column.columnDef.meta?.autoSize && column.getCanResize());
    if (!autoSizeColumn || autoSizeColumn.id !== state.applied.columnId) return null;
    // A width this coordinator did not write belongs to the user's drag;
    // reflow stands down until a reset re-arms the column.
    const currentSize = columnSizing[state.applied.columnId];
    if (currentSize !== undefined && currentSize !== state.applied.grown) {
      return null;
    }
    // The free space as it would measure with our growth removed; the
    // target re-absorbs exactly that, floored at minSize so a narrow
    // window hands space back without ever crushing the column (no
    // explicit minSize floors at the starting width instead). The resolved
    // columnDef always carries TanStack's built-in minSize (20), so only a
    // value that differs from the defaults, or a defaultColumn.minSize,
    // counts as one the consumer set.
    const freeAtBase = freeSpace + (state.applied.grown - state.applied.base);
    const resolvedMinSize = autoSizeColumn.columnDef.minSize;
    const hasConsumerMinSize =
      table.options.defaultColumn?.minSize !== undefined ||
      resolvedMinSize !== table.getDefaultColumnDef().minSize;
    const floor =
      hasConsumerMinSize && resolvedMinSize !== undefined ? resolvedMinSize : state.applied.base;
    const target = Math.max(floor, state.applied.base + freeAtBase);
    return {
      table,
      state,
      applied: state.applied,
      target,
      // Always set on a resolved columnDef (MAX_SAFE_INTEGER by default).
      maxSize: autoSizeColumn.columnDef.maxSize,
    };
  };

  const reflow = (freeSpace) => {
    const resolved = resolveReflow(freeSpace);
    if (!resolved) return false;
    const { table, state, applied, target } = resolved;
    if (Math.abs(target - applied.grown) < 1) return false;
    state.applied = { ...applied, grown: target };
    table.setColumnSizing((old) => ({
      ...old,
      [applied.columnId]: target,
    }));
    return true;
  };

  return {
    preview(freeSpace) {
      const resolved = resolveReflow(freeSpace);
      // In rendered pixels: getSize() clamps to maxSize, so an unclamped
      // preview painted a capped column past its cap until the release.
      return resolved
        ? {
            columnId: resolved.applied.columnId,
            current: Math.min(resolved.applied.grown, resolved.maxSize),
            size: Math.min(resolved.target, resolved.maxSize),
          }
        : null;
    },
    adopt(columnId, size) {
      const state = getDataGridAutoSizeState(getTable().store);
      if (state.applied?.columnId === columnId) {
        state.applied = { ...state.applied, grown: size };
      }
    },
    apply(freeSpace) {
      const table = getTable();
      const state = getDataGridAutoSizeState(table.store);
      // Same live read as `reflow`; the snapshot race is what made the
      // re-arm check clear the bookkeeping right after the first absorb.
      const columnSizing = table.atoms.columnSizing?.get() ?? table.state.columnSizing;

      // Re-arm after reset flows (double-click resetSize, resetColumnSizing,
      // controlled state replacement) so the column re-fills instead of
      // leaving a dead blank strip.
      if (state.applied && columnSizing[state.applied.columnId] === undefined) {
        state.applied = null;
      }

      const autoSizeColumn = table
        .getVisibleLeafColumns()
        .find((column) => column.columnDef.meta?.autoSize && column.getCanResize());

      if (autoSizeColumn && state.applied?.columnId === autoSizeColumn.id) {
        state.pendingFreeSpace = freeSpace;
        const now = Date.now();
        if (now - state.lastCommitAt > SETTLE_MS) {
          state.lastCommitAt = now;
          return reflow(freeSpace);
        }
        if (state.settleTimer !== null) clearTimeout(state.settleTimer);
        state.settleTimer = setTimeout(() => {
          state.settleTimer = null;
          state.lastCommitAt = Date.now();
          reflow(state.pendingFreeSpace);
        }, SETTLE_MS);
        return false;
      }

      const fillWidth = Math.max(0, freeSpace);
      if (fillWidth <= 0) return false;

      if (!autoSizeColumn) {
        return false;
      }

      // A width this coordinator did not write belongs to someone else -
      // almost always the user, who just dragged the column's resize handle.
      // Filling over it is what made a `meta.autoSize` column look
      // un-resizable: the drag committed, the next viewport measurement
      // stamped the fill back on top, and the column snapped to its old width.
      //
      // Deliberately keyed on observed state rather than on `state.applied`, which
      // is per-coordinator memory: anything that rebuilds the coordinator
      // (a remount, a new table store) forgets what it did, and the guard has
      // to survive that. An explicit reset clears the entry and re-arms the
      // fill, which is what makes double-click-to-reset still work.
      const currentSize = columnSizing[autoSizeColumn.id];
      if (currentSize !== undefined && currentSize !== state.applied?.grown) {
        return false;
      }

      // Candidate switched (e.g. the grown column was hidden and another
      // meta.autoSize column took over): revert the previous growth if the
      // user hasn't manually resized that column since, so visibility
      // toggles cannot ratchet the table wider than its container forever.
      const revert =
        state.applied && columnSizing[state.applied.columnId] === state.applied.grown
          ? state.applied
          : null;
      const base = columnSizing[autoSizeColumn.id] ?? autoSizeColumn.getSize();
      const grown = base + fillWidth;

      state.applied = { columnId: autoSizeColumn.id, base, grown };
      table.setColumnSizing((old) => {
        const next = { ...old, [autoSizeColumn.id]: grown };
        if (revert && next[revert.columnId] === revert.grown) {
          next[revert.columnId] = revert.base;
        }
        return next;
      });

      return true;
    },
  };
}

const DataGridContext = createContext(undefined);

/**
 * Reads the grid context. Pass `TData` from the calling component when the
 * table, a row or a cell is handed on to something typed against that row
 * shape: v9 declares `TData` invariant, so the default `any` no longer
 * unifies with a concrete row type the way it did on v8.
 */
function useDataGrid() {
  const context = useContext(DataGridContext);
  if (!context) {
    throw new Error('useDataGrid must be used within a DataGridProvider');
  }
  return context;
}

const noopUnsubscribe = () => {};

/**
 * Re-renders the caller when one table state atom changes, without waiting
 * for a render from above. The context holds still while a column resize is
 * in flight (see DataGridProvider), and React Compiler caches a consumer's
 * `<DataGridTable />` element, so whatever a drag must keep live (the width
 * variables, the resize line and indicator) subscribes here. `select` must
 * return the slice itself or a primitive, or every write re-renders.
 */
function useDataGridAtom(atom, select = (value) => value) {
  const subscribe = useCallback(
    (onChange) => {
      if (!atom) return noopUnsubscribe;
      const subscription = atom.subscribe(onChange);
      return () => subscription.unsubscribe();
    },
    [atom],
  );
  const getSnapshot = () => select(atom?.get());
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// Slices kept out of the inputs: cells paint cell selection through their
// own Subscribe, and a resize drag paints through useDataGridAtom.
const DATA_GRID_UNPUBLISHED_STATE = new Set(['cellSelection', 'columnResizing']);

const isDataGridPropNode = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  ('$$typeof' in value || Object.getPrototypeOf(value) !== Object.prototype);

// Functions and React nodes count by presence here; their identity is a
// callback input.
function dataGridPropsSignatureReplacer(_key, value) {
  if (typeof value === 'function') return 'fn';
  if (isDataGridPropNode(value)) return 'node';
  return value;
}

// Inputs that always publish: every state slice but the two above, `data`
// and `columns` (TanStack needs both stable already), and props by value.
function getDataGridStateInputs(table, props, autoSize) {
  const inputs = [
    autoSize,
    table.options.data,
    table.options.columns,
    JSON.stringify(props, dataGridPropsSignatureReplacer),
  ];
  for (const [key, slice] of Object.entries(table.state)) {
    if (!DATA_GRID_UNPUBLISHED_STATE.has(key)) inputs.push(key, slice);
  }
  return inputs;
}

// Every callback and React node prop, compared by identity.
function getDataGridCallbackInputs(props) {
  return Object.values(props).filter(
    (value) => typeof value === 'function' || isDataGridPropNode(value),
  );
}

const isSameDataGridInputs = (previous, next) =>
  previous.length === next.length &&
  next.every((input, index) => Object.is(input, previous[index]));

function DataGridProvider({ children, table, ...props }) {
  // Stable for the grid's lifetime; ARIA ids and relations hang off it.
  const gridId = useId();
  // Latest-value refs behind the context getters: a reader always gets the
  // current props, labels and table, while the published value changes only
  // when its inputs do (below). v9 re-creates the table on every state
  // change, including each resize tick.
  const propsRef = useRef(props);
  propsRef.current = props;
  const i18n = mergeDataGridI18n(props.i18n);
  const i18nRef = useRef(i18n);
  i18nRef.current = i18n;
  const tableRef = useRef(table);
  tableRef.current = table;

  // Re-assert an explicit tableLayout resize mode so consumer-level useTable
  // options cannot flip it back between drags. v9 makes `table.options`
  // readonly, so this goes through setOptions in an effect rather than a
  // render-phase mutation. Without an explicit mode, the consumer's own
  // tanstack columnResizeMode (default "onEnd") is honored.
  const resizeMode =
    props.tableLayout?.columnsResizable && props.tableLayout.columnsResizeMode
      ? props.tableLayout.columnsResizeMode
      : undefined;

  useEffect(() => {
    if (!resizeMode) return;
    if (table.options.columnResizeMode === resizeMode) return;
    table.setOptions((old) => ({ ...old, columnResizeMode: resizeMode }));
  }, [table, resizeMode]);

  // With the selection UI on, every paste/fill/clear batch replaces `data`,
  // and the feature's default autoResetCellSelection would wipe the selection
  // after each write. Ranges are row-id based and unresolvable ids drop out
  // of the bounds safely, so keeping state across data edits is the correct
  // default here.
  const cellSelectionOn = !!props.tableLayout?.cellSelection;
  useEffect(() => {
    if (!cellSelectionOn || table.atoms.cellSelection == null) return;
    if (table.options.autoResetCellSelection === false) return;
    table.setOptions((old) => ({ ...old, autoResetCellSelection: false }));
  }, [table, cellSelectionOn]);

  // Rendered row indexes re-base per page, so a range kept across a page flip
  // re-lights the same positions over different rows. A page change clears
  // the selection instead - the rule Excel-family grids apply to paginated
  // range selection.
  const pageKey = `${table.state.pagination?.pageIndex}:${table.state.pagination?.pageSize}`;
  const previousPageKeyRef = useRef(pageKey);
  useEffect(() => {
    if (previousPageKeyRef.current === pageKey) return;
    previousPageKeyRef.current = pageKey;
    if (!cellSelectionOn || table.atoms.cellSelection == null) return;
    tableRef.current.resetCellSelection(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageKey, cellSelectionOn]);

  // One autoSize coordinator per table instance so split header/body viewports
  // cannot apply the growth twice. Keyed on `table.store`, which v9 keeps
  // stable for the life of the table, rather than on `table` itself: the
  // wrapper is re-created on every state change, and re-creating the
  // controller with it would reset its applied-once bookkeeping mid-drag.
  const autoSize = useMemo(
    () => createDataGridAutoSizeController(() => tableRef.current),
    [table.store],
  );

  // A new context value re-renders every useDataGrid reader, every cell
  // included, past any memo, and it is the only update a part gets when React
  // Compiler cached the element above it. The grid publishes one when a state
  // input changes. Callback inputs publish only for a consumer that memoizes
  // its useTable options, as the compiler does: its callbacks then change
  // only when they really change. A consumer that is not compiled builds new
  // options and new inline callbacks on every render, re-renders the grid
  // from above anyway, and would otherwise re-render every memoized virtual
  // row. Not the children's identity: the compiler caches the elements
  // inside children separately, so fresh children can wrap a cached table.
  // While a column resize is in flight the value holds still: the drag's own
  // visuals subscribe through useDataGridAtom, and the render after it
  // publishes what it changed.
  const committedOptionsRef = useRef(table.options);
  const hasMemoizedOptions = committedOptionsRef.current === table.options;
  useLayoutEffect(() => {
    committedOptionsRef.current = table.options;
  });
  const isResizing = !!table.state.columnResizing?.isResizingColumn;
  const publishedRef = useRef(null);
  let published = publishedRef.current;
  if (!published || !isResizing) {
    const stateInputs = getDataGridStateInputs(table, props, autoSize);
    const callbackInputs = getDataGridCallbackInputs(props);
    const stateChanged = !published || !isSameDataGridInputs(published.stateInputs, stateInputs);
    const callbacksChanged =
      !published || !isSameDataGridInputs(published.callbackInputs, callbackInputs);
    if (published && !stateChanged && callbacksChanged && !hasMemoizedOptions) {
      published.callbackInputs = callbackInputs;
    } else if (stateChanged || callbacksChanged) {
      published = {
        stateInputs,
        callbackInputs,
        value: {
          get props() {
            return propsRef.current;
          },
          get table() {
            return tableRef.current;
          },
          get i18n() {
            return i18nRef.current;
          },
          recordCount: props.recordCount,
          isLoading: props.isLoading || false,
          gridId,
          autoSize,
        },
      };
      publishedRef.current = published;
    }
  }
  const value = published.value;

  return (
    // One React context serves every TData, but v9 declares both TFeatures and
    // TData invariant, so a `DataGridContextProps<any>` context cannot accept a
    // `DataGridContextProps<TData>` value structurally. The erasure happens
    // here and is undone by the TData generic on each consumer component.
    <DataGridContext.Provider value={value}>{children}</DataGridContext.Provider>
  );
}

function DataGrid({ children, table, ...props }) {
  const defaultProps = {
    loadingMode: 'skeleton',
    tableLayout: {
      dense: false,
      cellBorder: false,
      rowBorder: true,
      rowRounded: false,
      stripped: false,
      headerSticky: false,
      headerBackground: false,
      footerBackground: false,
      headerBorder: true,
      width: 'fixed',
      columnsVisibility: false,
      columnsResizable: false,
      // columnsResizeMode has no default on purpose: when unset, the
      // consumer's tanstack columnResizeMode (default "onEnd") is honored.
      columnsPinnable: false,
      columnsMovable: false,
      columnsDraggable: false,
      rowsDraggable: false,
      rowsPinnable: false,
      cellSelection: false,
      cellFillHandle: false,
    },
    tableClassNames: {
      base: '',
      header: '',
      headerRow: '',
      // z-40 keeps the sticky header above pinned body cells (zIndex 30 in
      // getPinningStyles), which would otherwise paint over it while
      // scrolling vertically with columnsPinnable enabled.
      headerSticky: 'sticky top-0 z-40 bg-background/90 backdrop-blur-xs',
      body: '',
      bodyRow: '',
      footer: '',
      edgeCell: '',
    },
  };

  const mergedProps = {
    ...defaultProps,
    ...props,
    tableLayout: {
      ...defaultProps.tableLayout,
      ...(props.tableLayout || {}),
    },
    tableClassNames: {
      ...defaultProps.tableClassNames,
      ...(props.tableClassNames || {}),
    },
  };

  // Ensure table is provided
  if (!table) {
    throw new Error('DataGrid requires a "table" prop');
  }

  // The single widening point. Consumers own the TanStack core and may hand
  // over any feature bundle; internals need a concrete one to resolve the
  // feature-gated APIs they call, and v9's invariant TFeatures rules out
  // expressing that with a generic constraint.
  const internalTable = table;
  const internalProps = mergedProps;

  return (
    <DataGridProvider table={internalTable} {...internalProps}>
      {children}
    </DataGridProvider>
  );
}

function DataGridContainer({ children, className }) {
  return (
    <div
      data-slot="data-grid"
      // relative: anchors floating chrome composed inside the container,
      // like the fill-drag preview outline.
      className={cn('relative w-full overflow-hidden', className)}
    >
      {children}
    </div>
  );
}

export { useDataGrid, useDataGridAtom, DataGridProvider, DataGrid, DataGridContainer };
