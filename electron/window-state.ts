import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { screen, type BrowserWindow, type Rectangle } from 'electron';

export interface ShellState {
  bounds?: Rectangle;
  maximized?: boolean;
  /** Letzter Port: gleiche Herkunft = der localStorage der Oberfläche bleibt über Neustarts erhalten. */
  port?: number;
  closeToTray: boolean;
  trayHintShown: boolean;
}

/** Kleine Einstellungen der Desktop-Hülle; alles Fachliche liegt in der Datenbank des Servers. */
export class StateStore {
  readonly #path: string;
  readonly value: ShellState = { closeToTray: true, trayHintShown: false };

  constructor(dataDir: string) {
    this.#path = join(dataDir, 'fenster.json');
    try {
      Object.assign(this.value, JSON.parse(readFileSync(this.#path, 'utf8')));
    } catch {
      // erster Start oder beschädigt: Standardwerte
    }
  }

  update(patch: Partial<ShellState>): void {
    Object.assign(this.value, patch);
    try {
      writeFileSync(`${this.#path}.neu`, JSON.stringify(this.value));
      renameSync(`${this.#path}.neu`, this.#path);
    } catch (error) {
      console.error('Fensterzustand nicht gespeichert:', error);
    }
  }

  /** Gespeicherte Position nur verwenden, wenn sie auf einem angeschlossenen Bildschirm liegt. */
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
