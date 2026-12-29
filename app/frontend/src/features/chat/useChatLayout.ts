import { useLayoutEffect, useRef, useState } from 'react';
import type { PanelImperativeHandle } from 'react-resizable-panels';
import { useContextPanel } from '@/components/common/context-panel';
import { useWorkspaceSidebarCollapsed } from '@/components/common/WorkspaceSplit';
import { getUiViewState, setUiViewState } from '@/lib/query-client';

const minList = 224;
const minSplit = 646;
const maxList = 512;
const minReading = 360;

export function useChatLayout(reading: boolean) {
  const frame = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLElement>(null);
  const list = useRef<PanelImperativeHandle>(null);
  const preferred = useRef<number | null>(getUiViewState('chat:listWidth', null));
  const [double, setDouble] = useState(() => getUiViewState<boolean>('chat:double', false));
  const [collapsed, collapse, setCompact] = useWorkspaceSidebarCollapsed(
    'getrich.chat.sidebar.collapsed',
  );
  const [narrow, setNarrow] = useState(false);
  const [navigation, setNavigation] = useState(false);
  const [widths, setWidths] = useState({ space: 0, content: 0, sidebar: 0 });
  const { open, width, setOpen } = useContextPanel();

  useLayoutEffect(() => {
    const group = frame.current;
    const content = main.current;
    const outer = group?.parentElement;
    if (!group || !content || !outer) return;
    const side = document.querySelector('[data-slot="context-panel"]');
    const measure = () => {
      // An overlaid context panel can still leave enough room for a single reader.
      const reserve =
        open && side?.hasAttribute('data-overlay') && outer.clientWidth >= width + minReading;
      group.style.maxWidth = reserve ? `calc(100% - ${width}px)` : '';
      const space = group.clientWidth;
      const available = content.clientWidth;
      setWidths((prev) => {
        const sidebar =
          space > available && available && !outer.hasAttribute('data-compact')
            ? space - available
            : prev.sidebar;
        return prev.space === space && prev.content === available && prev.sidebar === sidebar
          ? prev
          : { space, content: available, sidebar };
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(outer);
    observer.observe(content);
    if (side) observer.observe(side);
    return () => observer.disconnect();
  }, [open, width]);

  const { space, content, sidebar } = widths;
  const temporary =
    !narrow &&
    space > 0 &&
    (space < minReading + sidebar || (double && space >= minSplit && space < minSplit + sidebar));
  const showNav = narrow ? navigation : !collapsed && (!temporary || navigation);
  const split = double && content >= minSplit && !narrow;
  const showList = split || !reading;
  const ideal = Math.min(336, Math.max(minList, Math.round((content - 1) * 0.28)));
  const defaultWidth = Math.min(ideal, Math.floor((content - 1) * 0.36));
  useLayoutEffect(() => {
    if (!split) return;
    const id = requestAnimationFrame(() => list.current?.resize(preferred.current ?? defaultWidth));
    return () => cancelAnimationFrame(id);
  }, [content, defaultWidth, split]);
  useLayoutEffect(() => {
    setCompact(narrow);
    setNavigation(false);
  }, [narrow, setCompact]);

  function remember(_: unknown, meta: { isUserInteraction: boolean }) {
    if (!meta.isUserInteraction || !split || !list.current) return;
    preferred.current = Math.round(list.current.getSize().inPixels);
    setUiViewState('chat:listWidth', preferred.current);
  }
  function resetWidth() {
    preferred.current = null;
    setUiViewState('chat:listWidth', null);
    list.current?.resize(defaultWidth);
  }
  function chooseLayout(next: boolean) {
    setNavigation(false);
    setDouble(next);
    setUiViewState('chat:double', next);
  }
  function toggleNav() {
    if (narrow || temporary) {
      if (!showNav && open) setOpen(false);
      setNavigation(!showNav);
    }
    if (!narrow) collapse(showNav && !temporary);
  }
  return {
    frame,
    main,
    list,
    remember,
    resetWidth,
    chooseLayout,
    setNarrow,
    toggleNav,
    showNav,
    narrow,
    split,
    showList,
    canSplit: space >= minSplit,
    closeNavigation: () => setNavigation(false),
    listSize: split
      ? {
          minSize: minList,
          maxSize: Math.min(maxList, Math.floor((content - 1) * 0.36)),
          defaultSize: defaultWidth,
        }
      : {
          minSize: showList ? '100%' : '0%',
          maxSize: showList ? '100%' : '0%',
          defaultSize: showList ? '100%' : '0%',
        },
  };
}
