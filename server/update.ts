import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import type { UpdateStatus } from '../shared/types.ts';
import type { EventBus } from './events.ts';
import type { SettingsStore } from './settings.ts';

const REPO = 'sodalaCode/ChatLook';
const DAY = 86_400_000;

/** Replaces the running program; only the desktop version can do that. */
export interface UpdateInstaller {
  /** End of the file name for this system, e.g. "windows-x64.exe". */
  asset: string;
  /** Why this copy cannot replace itself, or null. */
  blocked(): string | null;
  /** Puts the checked file in place of the running one and then restarts ChatLook shortly after returning. */
  install(file: string): Promise<void>;
}
export interface UpdateOptions { auto?: boolean; installer?: UpdateInstaller; /** For tests. */ api?: string }

const releaseShape = z.object({
  tag_name: z.string().regex(/^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/),
  assets: z.array(z.object({ name: z.string(), size: z.number().int().positive(), digest: z.string().nullish(), url: z.url(), browser_download_url: z.url() })),
});
type Asset = z.infer<typeof releaseShape>['assets'][number];

export function isNewer(candidate: string, current: string): boolean {
  const a = candidate.split('.').map(Number), b = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

export class Updater {
  #version: string; #dir: string; #settings: SettingsStore; #bus: EventBus; #options: UpdateOptions;
  #status: UpdateStatus = { state: 'unknown', version: null, url: null, checkedAt: null, progress: 0, error: null, needsKey: false, manual: null };
  #asset: Asset | null = null;
  #busy: Promise<void> | null = null;
  #timers: NodeJS.Timeout[] = [];
  #stop = new AbortController();

  constructor(version: string, dataDir: string, settings: SettingsStore, bus: EventBus, options: UpdateOptions = {}) {
    this.#version = version; this.#dir = join(dataDir, 'update'); this.#settings = settings; this.#bus = bus; this.#options = options;
  }

  start() {
    rmSync(this.#dir, { recursive: true, force: true }); // left over from an interrupted or finished update
    if (!this.#options.auto) return;
    const due = () => { if (this.#settings.get().updateCheck && Date.now() - (this.#status.checkedAt ?? 0) > DAY) void this.check(); };
    this.#timers = [setTimeout(due, 10_000), setInterval(due, 3_600_000)];
  }
  async stop() { this.#timers.forEach(clearTimeout); this.#stop.abort(); await this.#busy; }

  status(): UpdateStatus { return this.#status; }
  #set(patch: Partial<UpdateStatus>) { this.#status = { ...this.#status, ...patch }; this.#bus.emit({ type: 'update' }); }

  /** One job at a time; failures end up in the status. */
  async #run(job: () => Promise<void>, fallback: UpdateStatus['state'], message: string) {
    if (this.#busy) return this.#busy;
    this.#busy = job().catch((e: Error) => {
      if (this.#stop.signal.aborted) return;
      console.error('Update:', e.message);
      const readable = !(e instanceof TypeError || e instanceof z.ZodError || e.name === 'TimeoutError' || 'code' in e);
      this.#set({ state: fallback, error: readable ? e.message : message });
    }).finally(() => { this.#busy = null; });
    return this.#busy;
  }

  check(): Promise<void> {
    if (['ready', 'downloading', 'installing'].includes(this.#status.state)) return Promise.resolve();
    return this.#run(async () => {
      this.#set({ state: 'checking', error: null, needsKey: false });
      const r = await this.#fetch(`${this.#options.api ?? 'https://api.github.com'}/repos/${REPO}/releases/latest`, 'application/vnd.github+json', 20_000);
      const release = releaseShape.parse(await r.json());
      const version = release.tag_name.replace(/^v/, ''), found = isNewer(version, this.#version), { installer } = this.#options;
      this.#asset = found && installer ? release.assets.find((a) => a.name === `ChatLook-${version}-${installer.asset}`) ?? null : null;
      this.#set({
        state: found ? 'available' : 'current', checkedAt: Date.now(), version: found ? version : null, url: found ? `https://github.com/${REPO}/releases/tag/${release.tag_name}` : null,
        manual: !found ? null : !installer ? 'Diese Fassung von ChatLook läuft nicht als Desktop-Programm und wird von Hand aktualisiert.'
          : !this.#asset ? 'Für dieses System liegt noch keine Datei bereit.'
            : !/^sha256:[0-9a-f]{64}$/.test(this.#asset.digest ?? '') ? 'Zu der Datei fehlt die Prüfsumme. Deshalb lädt ChatLook sie nicht selbst.' : installer.blocked(),
      });
    }, this.#status.state === 'checking' ? 'unknown' : this.#status.state, 'GitHub ist nicht erreichbar oder antwortet unerwartet.');
  }

  download(): Promise<void> {
    const asset = this.#asset;
    if (this.#status.state !== 'available' || this.#status.manual || !asset) throw new Error('Es gibt kein Update, das ChatLook selbst laden kann.');
    return this.#run(async () => {
      this.#set({ state: 'downloading', progress: 0, error: null });
      try {
        // Private repositories hand out files only through the API address.
        const r = await this.#fetch(this.#settings.hasSecret('githubToken') ? asset.url : asset.browser_download_url, 'application/octet-stream', 60 * 60_000);
        mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
        const hash = createHash('sha256');
        let done = 0, shown = 0;
        const count = async function* (this: Updater, source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            done += chunk.length;
            if (done > asset.size) throw new Error('Die Datei ist größer als angekündigt. Das Update wurde verworfen.');
            hash.update(chunk);
            const progress = Math.floor(100 * done / asset.size);
            if (progress > shown) this.#set({ progress: shown = progress });
            yield chunk;
          }
        };
        await pipeline(Readable.fromWeb(r.body as never), count.bind(this), createWriteStream(this.#file, { mode: 0o600 }), { signal: this.#stop.signal });
        if (done !== asset.size || `sha256:${hash.digest('hex')}` !== asset.digest) throw new Error('Die Prüfsumme stimmt nicht. Das Update wurde verworfen, bitte noch einmal versuchen.');
      } catch (e) { rmSync(this.#dir, { recursive: true, force: true }); throw e; }
      this.#set({ state: 'ready', progress: 100 });
    }, 'available', 'Das Update konnte nicht geladen werden. Bitte Verbindung und freien Speicherplatz prüfen.');
  }
  get #file() { return join(this.#dir, 'ChatLook.neu'); }

  async install(): Promise<void> {
    if (this.#status.state !== 'ready') throw new Error('Das Update ist noch nicht geladen.');
    this.#set({ state: 'installing', error: null });
    try { await this.#options.installer!.install(this.#file); } catch (e) {
      console.error('Update nicht eingesetzt:', (e as Error).message);
      this.#set({ state: 'ready', error: 'ChatLook konnte die Programmdatei nicht ersetzen. Vielleicht ist der Ordner schreibgeschützt oder ein Virenscanner hält die Datei fest. Die bisherige Version bleibt unverändert.' + ((e as NodeJS.ErrnoException).code ? ` (Meldung des Systems: ${(e as NodeJS.ErrnoException).code})` : '') });
    }
  }

  async #fetch(url: string, accept: string, ms: number): Promise<Response> {
    const key = this.#settings.secret('githubToken');
    // fetch drops the key when GitHub redirects to its file storage.
    const r = await fetch(url, { headers: { accept, 'user-agent': 'ChatLook', ...(key && { authorization: `Bearer ${key}` }) }, signal: AbortSignal.any([this.#stop.signal, AbortSignal.timeout(ms)]) });
    if (r.ok && r.body) return r;
    await r.body?.cancel();
    if (r.status === 429 || (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0')) throw new Error('GitHub nimmt gerade keine weiteren Anfragen an. Bitte später noch einmal versuchen.');
    if (![401, 403, 404].includes(r.status)) throw new Error(`GitHub meldet einen Fehler (${r.status}). Bitte später noch einmal versuchen.`);
    this.#set({ needsKey: true });
    throw new Error(key ? 'Mit dem gespeicherten GitHub-Schlüssel sind keine Releases von ChatLook sichtbar. Vielleicht ist er abgelaufen.' : 'Auf GitHub sind keine Releases von ChatLook sichtbar. Solange das Projekt dort privat ist, braucht ChatLook einen Zugriffsschlüssel.');
  }
}
