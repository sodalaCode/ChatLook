import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { screen, type BrowserWindow, type Rectangle } from 'electron';
import { isLanguage, type Language } from '../shared/i18n.ts';
import { ACCENTS, type Accent } from '../shared/types.ts';

export interface ShellState {
  bounds?: Rectangle;
  maximized?: boolean;
  /** Last port: same origin = the UI's localStorage survives restarts. */
  port?: number;
  closeToTray: boolean;
  trayHintShown: boolean;
  /** Copy of the setting in the server's database, needed before the server runs. */
  language: 'system' | Language;
  /** Likewise a copy, so that the window opens in the right color. */
  theme: 'system' | 'light' | 'dark';
  accent: Accent;
}

/** Small settings of the desktop shell; everything else is in the server's database. */
export class StateStore {
  readonly #path: string;
  readonly value: ShellState = { closeToTray: true, trayHintShown: false, language: 'system', theme: 'system', accent: 'plum' };

  constructor(dataDir: string) {
    this.#path = join(dataDir, 'window.json');
    const old = join(dataDir, 'fenster.json'); // up to version 0.1.3
    try {
      Object.assign(this.value, JSON.parse(readFileSync(existsSync(this.#path) ? this.#path : old, 'utf8')));
    } catch {
      // first start or damaged: defaults
    }
    if (!isLanguage(this.value.language)) this.value.language = 'system';
    if (!['light', 'dark'].includes(this.value.theme)) this.value.theme = 'system';
    if (!ACCENTS.includes(this.value.accent)) this.value.accent = 'plum';
  }

  update(patch: Partial<ShellState>): void {
    Object.assign(this.value, patch);
    try {
      writeFileSync(`${this.#path}.new`, JSON.stringify(this.value));
      renameSync(`${this.#path}.new`, this.#path);
    } catch (error) {
      console.error('Window state not saved:', error);
    }
  }

  /** Use the saved position only if it is on a connected screen. */
  initialBounds(): Partial<Rectangle> & { width: number; height: number } {
    const { bounds } = this.value;
    const fallback = { width: 1360, height: 860 };
    if (!bounds || !(bounds.width >= 400) || !(bounds.height >= 300)) return fallback;
    const visible = screen.getAllDisplays().some(({ workArea: area }) =>
      Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x) >= 100
      && bounds.y >= area.y - 10 && bounds.y <= area.y + area.height - 50);
    return visible ? bounds : { width: bounds.width, height: bounds.height };
  }

  track(window: BrowserWindow): void {
    let timer: NodeJS.Timeout | undefined;
    const save = () => {
      clearTimeout(timer);
      if (!window.isDestroyed()) this.update({ bounds: window.getNormalBounds(), maximized: window.isMaximized() });
    };
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(save, 500);
    };
    window.on('resize', later);
    window.on('move', later);
    window.on('close', save);
  }
}
