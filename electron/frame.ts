import type { BrowserWindowConstructorOptions } from 'electron';
import type { Accent } from '../shared/types.ts';

/** Height of the title bar drawn by the UI; --bar in web/src/styles.css follows it. */
export const BAR = 48;

/** Colors behind and in the window buttons, for each accent color. The same values as --desk and --ink in web/src/styles.css. */
export const FRAME = {
  plum: { light: { color: '#ebe6ee', symbolColor: '#1f1726' }, dark: { color: '#131017', symbolColor: '#ece7f0' } },
  blue: { light: { color: '#e4e9ef', symbolColor: '#131b27' }, dark: { color: '#0e1217', symbolColor: '#e5eaf1' } },
  teal: { light: { color: '#e1eaeb', symbolColor: '#0a1f21' }, dark: { color: '#0b1314', symbolColor: '#e1eced' } },
  green: { light: { color: '#e3eae5', symbolColor: '#121f15' }, dark: { color: '#0e130f', symbolColor: '#e4ece6' } },
  graphite: { light: { color: '#e7e8ea', symbolColor: '#191b1f' }, dark: { color: '#111213', symbolColor: '#e8e9eb' } },
} as const satisfies Record<Accent, unknown>;

/**
 * The UI draws the title bar itself. The buttons remain those of the operating system, so snap layouts, screen readers
 * and the settings of the system keep working.
 */
export function frameOptions(platform: NodeJS.Platform, dark: boolean, accent: Accent = 'plum'): BrowserWindowConstructorOptions {
  const colors = FRAME[accent][dark ? 'dark' : 'light'];
  return {
    backgroundColor: colors.color,
    titleBarStyle: 'hidden',
    ...(platform === 'darwin' ? { titleBarOverlay: { height: BAR }, trafficLightPosition: { x: 18, y: (BAR - 14) / 2 } } : { titleBarOverlay: { ...colors, height: BAR } }),
  };
}
