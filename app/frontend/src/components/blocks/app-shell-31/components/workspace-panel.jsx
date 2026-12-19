import { useId } from 'react';

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

import { WORKSPACE_TABS } from './data';
import { WorkspaceContent } from './workspace-content';

// The panel is one cut sheet: the active tab is raised on its top edge, with
// the others flat behind it.
const PANEL_RADIUS = 'rounded-[calc(var(--radius)+12px)]';

// The ear the first tab draws down its right side into the sheet, as offsets
// from its top corner: two curves joined by a straight run.
const EAR = [
  [7.862, 0],
  [15.126, 4.195],
  [19.055, 11.0042],
  [31.746, 32.9958],
  [35.675, 39.805],
  [42.939, 45],
  [50.801, 45],
];
const RUN = EAR[6][0];

// Artwork coordinates only. CSS specifies the actual trigger width. The
// centre of an ear is the shared hit boundary, including between the first
// and second tabs; the final half-ear lies outside the last hit target.
const round = (value) => +value.toFixed(3);
const ARTWORK_TAB_SPAN = 672.88 - 436.873;
const WORKSPACE_TAB_COLUMNS = 3;
const tabSeams = (count) =>
  Array.from({ length: count }, (_, i) => round((i + 1) * ARTWORK_TAB_SPAN - RUN / 2));

const at = (x, i) => `${round(x + EAR[i][0])} ${EAR[i][1]}`;
const back = (x, i) => `${round(x - EAR[i][0])} ${EAR[i][1]}`;

// The ear down from a top corner and back up from its foot, and its mirror
// down from a top corner and back up to one.
const earDown = (x) =>
  `C${at(x, 0)} ${at(x, 1)} ${at(x, 2)}L${at(x, 3)}C${at(x, 4)} ${at(x, 5)} ${at(x, 6)}`;
const earUp = (x) =>
  `C${at(x, 5)} ${at(x, 4)} ${at(x, 3)}L${at(x, 2)}C${at(x, 1)} ${at(x, 0)} ${round(x)} 0`;
const mirrorDown = (x) =>
  `C${back(x, 0)} ${back(x, 1)} ${back(x, 2)}L${back(x, 3)}C${back(x, 4)} ${back(x, 5)} ${back(x, 6)}`;
const mirrorUp = (x) =>
  `C${back(x, 5)} ${back(x, 4)} ${back(x, 3)}L${back(x, 2)}C${back(x, 1)} ${back(x, 0)} ${round(x)} 0`;

// One flat card per tab, cut to the ears either side. Tucked, it ends in the
// raised tab's mirrored ear, so it meets that tab without a gap.
function tabCard(seams, index, tucked = false) {
  const right = seams[index];
  const edge = tucked
    ? `H${round(right + RUN)}${mirrorDown(right + RUN)}`
    : `H${right}${earDown(right)}`;
  if (index === 0) return `M22 0${edge}H0V22C0 9.8497 9.8497 0 22 0Z`;
  const left = seams[index - 1];
  return `M${left} 0${edge}H${round(left + RUN)}${earUp(left)}Z`;
}

const TAB_PALETTE = ['violet', 'mint', 'yellow', 'rose', 'lilac', 'blue', 'green'];
const TAB_DEPTHS = [0, 1, 2, 3];

// The raised silhouette per tab: the others mirror the ear onto their left,
// over the same seam, so a tab keeps its width when it rises.
function raisedTab(seams, index) {
  if (index === 0) return tabCard(seams, index);
  const right = seams[index];
  const left = round(seams[index - 1] + RUN);
  return `M${left} 0H${right}${earDown(right)}H${seams[index - 1]}${mirrorUp(left)}Z`;
}

const svgTrackClass =
  'pointer-events-none absolute top-0 left-0 h-[calc(var(--workspace-tab-height)+var(--size-workspace-divider))] w-(--workspace-tab-track-width)';

function StackedTabs({ activeIndex, seams, track }) {
  const tintId = useId();
  const inactive = seams.map((_, index) => index).filter((index) => index !== activeIndex);
  return (
    <svg
      viewBox={`0 0 ${track} 45`}
      fill="none"
      aria-hidden="true"
      preserveAspectRatio="none"
      className={svgTrackClass}
    >
      <defs>
        {TAB_DEPTHS.slice(0, inactive.length).map((depth) => (
          <linearGradient
            key={depth}
            id={`${tintId}-tab-${depth}`}
            data-shell-tab-depth=""
            style={{ '--shell-tab-index': depth }}
            gradientUnits="userSpaceOnUse"
            x1={0}
            x2={track}
            y1={0}
            y2={0}
          >
            {TAB_PALETTE.map((tone, index) => (
              <stop
                key={tone}
                data-shell-tab-stop=""
                offset={index / (TAB_PALETTE.length - 1)}
                style={{ '--shell-tab-stop-pastel': `var(--shell-pastel-${tone})` }}
              />
            ))}
          </linearGradient>
        ))}
      </defs>
      {/* Keep the template contour. Inactive steps are relative to one another,
          and each gradient is sampled on the same coordinate system. */}
      {inactive
        .map((index, position) => [index, Math.min(position, TAB_DEPTHS.length - 1)])
        .reverse()
        .map(([index, depth]) => (
          <path
            key={index}
            d={tabCard(seams, index, index === activeIndex - 1)}
            fill={`url(#${tintId}-tab-${depth})`}
          />
        ))}
    </svg>
  );
}

export function WorkspacePanel({
  tab,
  onTabChange,
  children,
  tabs = WORKSPACE_TABS,
}) {
  const activeIndex = Math.max(
    0,
    tabs.findIndex((item) => item.id === tab),
  );
  const seams = tabSeams(tabs.length);
  const track = round(seams.at(-1) + RUN);
  const extended = tabs.length > WORKSPACE_TAB_COLUMNS;
  const trackUnits = track / ARTWORK_TAB_SPAN;
  // Reserve the same space for up to three tabs on every page. If more tabs
  // are introduced, shrink that larger track as a unit rather than overlap.
  const capacityUnits = Math.max(WORKSPACE_TAB_COLUMNS, tabs.length) + RUN / (2 * ARTWORK_TAB_SPAN);

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => value && onTabChange(value)}
      style={{
        '--workspace-tab-track-units': trackUnits,
        '--workspace-tab-track-share': trackUnits / capacityUnits,
        '--workspace-tab-hit-fraction': ARTWORK_TAB_SPAN / track,
      }}
      data-workspace-panel=""
      className="relative min-h-0 min-w-0 flex-1 gap-0"
    >
      <StackedTabs activeIndex={activeIndex} seams={seams} track={track} />

      {/* One filter over the whole silhouette keeps the ear and the body under
          a single outer shadow instead of casting one onto the other. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 text-(--shell-sheet) drop-shadow-(--shell-sheet-shadow)"
      >
        <svg
          viewBox={`0 0 ${track} 45`}
          fill="none"
          preserveAspectRatio="none"
          className={svgTrackClass}
        >
          <path d={raisedTab(seams, activeIndex)} fill="currentColor" />
        </svg>
        <div
          className={`absolute inset-x-0 top-(--workspace-tab-height) bottom-0 rounded-tl-none bg-(--shell-sheet) ${PANEL_RADIUS}`}
        />
      </div>

      {/* The track is the cut silhouette at every width, so the primitive's own
          surface is stripped back and the dark ink is pinned to the tokens. */}
      <TabsList
        className="relative h-(--workspace-tab-height)! w-(--workspace-tab-track-width) shrink-0 justify-start gap-0 rounded-none bg-transparent p-0"
      >
        {tabs.map((item) => (
          <TabsTrigger
            key={item.id}
            value={item.id}
            // The trigger is a cut tab, so show keyboard focus on its label.
            className="group/tab h-full! w-[calc(var(--workspace-tab-hit-fraction)*100%)] min-w-0 flex-none cursor-pointer truncate rounded-md px-0.5 text-xs font-medium text-(--shell-tab-label) shadow-none! after:hidden focus-visible:border-transparent focus-visible:ring-0 focus-visible:outline-none data-active:border-transparent data-active:bg-transparent data-active:text-(--shell-ink) sm:px-2 sm:text-sm dark:text-(--shell-tab-label) dark:data-active:border-transparent dark:data-active:bg-transparent dark:data-active:text-(--shell-ink)"
          >
            <span className="block min-w-0 truncate rounded-full px-0.5 py-0.5 group-focus-visible/tab:ring-2 group-focus-visible/tab:ring-(--shell-ink)/70">
              {item.label}
            </span>
          </TabsTrigger>
        ))}
      </TabsList>

      {extended ? (
        <TabsContent
          value={tab}
          className="scrollbar relative flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
        >
          {children ?? <WorkspaceContent />}
        </TabsContent>
      ) : (
        tabs.map((item) => (
          <TabsContent
            key={item.id}
            value={item.id}
            className="scrollbar relative flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
          >
            {children ?? <WorkspaceContent />}
          </TabsContent>
        ))
      )}
    </Tabs>
  );
}
