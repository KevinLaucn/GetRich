import { SunIcon, MoonIcon, MonitorIcon } from 'lucide-react';

/** Rail destinations. customize: swap labels and icons for your own product. */
export { RAIL_ITEMS } from '@/config/navigation';
import { RAIL_ITEMS } from '@/config/navigation';

export const DEFAULT_RAIL_ITEM = RAIL_ITEMS[0].id;

/** The workspace tabs, in track order: the panel cuts one silhouette each. */
export const WORKSPACE_TABS = [
  { id: 'operations', label: 'Operations' },
  { id: 'structure', label: 'Structure' },
  { id: 'insights', label: 'Insights' },
];

export const DEFAULT_TAB = WORKSPACE_TABS[0].id;

export const OPERATOR = {
  name: '掌柜',
  role: '全域运营工作台',
  email: '搞钱办 · 本地演示',
  initials: '掌',
  /** The shadcn avatar. customize: swap for your own URL; it renders at 32px,
   *  so any square source of 64px or more stays sharp at 2x. */
  image: '',
};

// Swatches for the operator menu's theme row; the values are the ones the page
// theme itself takes.
export const THEME_OPTIONS = [
  {
    value: 'light',
    label: '浅色',
    icon: <SunIcon className="size-4" aria-hidden="true" />,
  },
  {
    value: 'dark',
    label: '深色',
    icon: <MoonIcon className="size-4" aria-hidden="true" />,
  },
  {
    value: 'system',
    label: '跟随系统',
    icon: <MonitorIcon className="size-4" aria-hidden="true" />,
  },
];
