import type { BrowserWindowConstructorOptions } from 'electron';

/** Height of the title bar drawn by the UI; --bar in web/src/styles.css follows it. */
export const BAR = 48;

/** Colors behind and in the window buttons. The same values as --desk and --ink in web/src/styles.css. */
export const FRAME = {
  light: { color: '#ebe6ee', symbolColor: '#1f1726' },
  dark: { color: '#131017', symbolColor: '#ece7f0' },
} as const;

/**
 * The UI draws the title bar itself. The buttons remain those of the operating system, so snap layouts, screen readers
 * and the settings of the system keep working.
 */
export function frameOptions(platform: NodeJS.Platform, dark: boolean): BrowserWindowConstructorOptions {
  const colors = FRAME[dark ? 'dark' : 'light'];
  return {
    backgroundColor: colors.color,
    titleBarStyle: 'hidden',
    ...(platform === 'darwin' ? { titleBarOverlay: { height: BAR }, trafficLightPosition: { x: 18, y: (BAR - 14) / 2 } } : { titleBarOverlay: { ...colors, height: BAR } }),
  };
}
