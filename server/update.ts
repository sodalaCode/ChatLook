import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { t } from '../shared/i18n.ts';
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
  tag_name: z.string().regex(/^v?\d{1,6}(\.\d{1,6}){2,3}$/),
  assets: z.array(z.object({ name: z.string(), size: z.number().int().positive(), digest: z.string().nullish(), url: z.url(), browser_download_url: z.url() })),
});
type Asset = z.infer<typeof releaseShape>['assets'][number];

/** Up to four parts; a missing one counts as 0, so that 0.2.1 and 0.2.1.0 are the same. */
export function isNewer(candidate: string, current: string): boolean {
  const a = candidate.split('.').map(Number), b = current.split('.').map(Number);
  for (let i = 0; i < 4; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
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
        manual: !found ? null : !installer ? t('This version of ChatLook does not run as a desktop program and is updated by hand.')
          : !this.#asset ? t('There is no file for this system yet.')
            : !/^sha256:[0-9a-f]{64}$/.test(this.#asset.digest ?? '') ? t('The checksum for the file is missing, so ChatLook does not download it by itself.') : installer.blocked(),
      });
    }, this.#status.state === 'checking' ? 'unknown' : this.#status.state, t('GitHub cannot be reached or gives an unexpected answer.'));
  }

  download(): Promise<void> {
    const asset = this.#asset;
    if (this.#status.state !== 'available' || this.#status.manual || !asset) throw new Error(t('There is no update that ChatLook can download by itself.'));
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
            if (done > asset.size) throw new Error(t('The file is larger than announced. The update was discarded.'));
            hash.update(chunk);
            const progress = Math.floor(100 * done / asset.size);
            if (progress > shown) this.#set({ progress: shown = progress });
            yield chunk;
          }
        };
        await pipeline(Readable.fromWeb(r.body as never), count.bind(this), createWriteStream(this.#file, { mode: 0o600 }), { signal: this.#stop.signal });
        if (done !== asset.size || `sha256:${hash.digest('hex')}` !== asset.digest) throw new Error(t('The checksum does not match. The update was discarded, please try again.'));
      } catch (e) { rmSync(this.#dir, { recursive: true, force: true }); throw e; }
      this.#set({ state: 'ready', progress: 100 });
    }, 'available', t('The update could not be downloaded. Please check the connection and the free disk space.'));
  }
  get #file() { return join(this.#dir, 'ChatLook.neu'); }

  async install(): Promise<void> {
    if (this.#status.state !== 'ready') throw new Error(t('The update has not been downloaded yet.'));
    this.#set({ state: 'installing', error: null });
    try { await this.#options.installer!.install(this.#file); } catch (e) {
      console.error('Update not installed:', (e as Error).message);
      this.#set({ state: 'ready', error: t('ChatLook could not replace the program file. The folder may be read-only, or a virus scanner may be holding the file. The current version stays unchanged.') + ((e as NodeJS.ErrnoException).code ? ` (${(e as NodeJS.ErrnoException).code})` : '') });
    }
  }

  async #fetch(url: string, accept: string, ms: number): Promise<Response> {
    const key = this.#settings.secret('githubToken');
    // fetch drops the key when GitHub redirects to its file storage.
    const r = await fetch(url, { headers: { accept, 'user-agent': 'ChatLook', ...(key && { authorization: `Bearer ${key}` }) }, signal: AbortSignal.any([this.#stop.signal, AbortSignal.timeout(ms)]) });
    if (r.ok && r.body) return r;
    await r.body?.cancel();
    if (r.status === 429 || (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0')) throw new Error(t('GitHub accepts no more requests right now. Please try again later.'));
    if (![401, 403, 404].includes(r.status)) throw new Error(t('GitHub reports an error ({status}). Please try again later.', { status: r.status }));
    this.#set({ needsKey: true });
    throw new Error(key ? t('No releases of ChatLook are visible with the saved GitHub key. It may have expired.') : t('No releases of ChatLook are visible on GitHub. As long as the project is private there, ChatLook needs an access key.'));
  }
}
