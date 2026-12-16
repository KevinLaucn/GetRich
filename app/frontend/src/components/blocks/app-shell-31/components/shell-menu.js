// The account menu opens in a portal and uses the workspace popover surface
// with the same header wash as the other workspace panels.

import { HAIRLINE, SHELL_TOKENS } from './shell-tokens';

export const SHELL_MENU = `${SHELL_TOKENS} ${HAIRLINE} bg-popover text-popover-foreground shadow-(--menu-shadow) ring-(--shell-ink)/6 before:hidden`;

export const SHELL_MENU_GROUP = 'flex flex-col gap-0.5';

// Every variant is spelled out: Tailwind only emits classes it reads literally.
const ROW = 'rounded-full px-3 transition-colors';

// A reached row lifts to the sheet's white, the way the current tab stands over
// the ones behind it, and its glyph and shortcut darken to the ink.
export const SHELL_MENU_ITEM = `${ROW} text-(--shell-ink) [&>svg]:text-(--shell-ink-icon) focus:bg-(--menu-lift) focus:text-(--shell-ink) focus:inset-ring-1 focus:inset-ring-(--shell-ink)/10 focus:**:text-(--shell-ink) data-highlighted:bg-(--menu-lift) data-highlighted:text-(--shell-ink) data-highlighted:inset-ring-1 data-highlighted:inset-ring-(--shell-ink)/10 data-highlighted:**:text-(--shell-ink)`;

// A row that holds a control never lifts; reached by keyboard, only its label
// and glyph darken, and the control keeps its own states.
export const SHELL_MENU_ITEM_STATIC = `${ROW} cursor-default text-(--shell-ink) [&>svg]:text-(--shell-ink-icon) focus:bg-transparent focus:text-(--shell-ink) focus-visible:[&>svg]:text-(--shell-ink) data-highlighted:bg-transparent`;

export const SHELL_MENU_LABEL = 'surface-wash rounded-md px-3 text-(--shell-ink)';
export const SHELL_MENU_MUTED = 'text-(--shell-ink-icon)';
export const SHELL_MENU_SEPARATOR = 'bg-(--menu-rule)';

// The theme switch is a small rail pill: a hairline well, round segments, and
// the pressed one lifted like a reached row. px-0 squares each to icon-sm.
export const SHELL_TOGGLE =
  'rounded-full bg-(--menu-lift)/40 p-0.5 inset-ring-1 inset-ring-(--shell-ink)/10';
export const SHELL_TOGGLE_ITEM =
  'rounded-full px-0 text-(--shell-ink-icon) hover:bg-transparent hover:text-(--shell-ink) aria-pressed:bg-(--menu-lift) aria-pressed:text-(--shell-ink) aria-pressed:inset-ring-1 aria-pressed:inset-ring-(--shell-ink)/10 data-[state=on]:bg-(--menu-lift) data-[state=on]:text-(--shell-ink) data-[state=on]:inset-ring-1 data-[state=on]:inset-ring-(--shell-ink)/10';
