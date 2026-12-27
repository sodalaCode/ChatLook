import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { PathInput } from './paths.ts';

const run = promisify(execFile);
/** Die vorige Fassung bleibt so lange daneben liegen, bis die neue einmal richtig gestartet ist. */
const OLD = '.chatlook-alt';

/** Endung der Datei für dieses System, wie sie electron-builder.yml vergibt. */
export function assetName(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'win32') return `windows-${arch}.exe`;
  if (platform === 'darwin') return `macos-${arch}.zip`;
  return `linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`;
}

/** Datei (macOS: App), die der Benutzer angeklickt hat und die ein Update ersetzt. */
export function programFile({ platform, env, execPath, packaged }: PathInput): string | undefined {
  if (!packaged) return undefined;
  if (platform === 'win32') return env.PORTABLE_EXECUTABLE_FILE || undefined;
  if (platform === 'linux') return env.APPIMAGE || undefined;
  return /^(.*?\.app)\/Contents\/MacOS\//.exec(execPath)?.[1];
}

export function whyBlocked(program: string | undefined, platform: NodeJS.Platform): string | null {
  if (!program || !existsSync(program)) return platform === 'win32'
    ? 'ChatLook wurde nicht über die heruntergeladene Datei gestartet und kann sie deshalb nicht ersetzen.'
    : 'ChatLook findet seine Programmdatei nicht und kann sie deshalb nicht ersetzen.';
  if (program.includes('/AppTranslocation/')) return 'macOS führt ChatLook in einem geschützten Bereich aus. Ziehe die App im Finder in einen anderen Ordner, zum Beispiel „Programme“, und starte sie neu.';
  try {
    accessSync(dirname(program), constants.W_OK);
    return null;
  } catch {
    return `ChatLook darf im Ordner „${dirname(program)}“ nichts ändern.`;
  }
}

/** Setzt die geladene Datei an die Stelle des laufenden Programms. Der Name bleibt, damit Verknüpfungen weiter stimmen. */
export async function replaceProgram(program: string, download: string, platform: NodeJS.Platform): Promise<void> {
  // Im selben Ordner vorbereiten: Nur dort ist Umbenennen ein einziger Schritt.
  const work = await mkdtemp(join(dirname(program), '.chatlook-update-'));
  try {
    let fresh = join(work, 'neu');
    if (platform === 'darwin') {
      await run('/usr/bin/ditto', ['-x', '-k', download, work]);
      fresh = join(work, 'ChatLook.app');
      await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', fresh]);
    } else {
      await copyFile(download, fresh);
      if (platform !== 'win32') await chmod(fresh, 0o755);
    }
    await remove(`${program}${OLD}`, platform);
    await patiently(() => rename(program, `${program}${OLD}`));
    try {
      await patiently(() => rename(fresh, program));
    } catch (error) {
      await rename(`${program}${OLD}`, program);
      throw error;
    }
  } finally {
    await remove(work, platform).catch(() => {});
  }
}

/** Virenscanner halten frisch geschriebene Dateien unter Windows manchmal kurz fest. */
async function patiently(step: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (attempt >= 10) throw error;
      await new Promise((resolve) => { setTimeout(resolve, 300); });
    }
  }
}

/** Nach dem ersten erfolgreichen Start der neuen Fassung aufrufen. */
export const removeOldProgram = (program: string, platform: NodeJS.Platform) => remove(`${program}${OLD}`, platform);

async function remove(path: string, platform: NodeJS.Platform): Promise<void> {
  // Electron hält app.asar in einer Mac-App für einen Ordner; Nodes rm scheitert deshalb daran.
  if (platform === 'darwin') await run('/bin/rm', ['-rf', path]);
  else await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

/** Startet das Programm neu, sobald dieser Prozess beendet ist. */
export function startAfterExit(program: string, args: string[], platform: NodeJS.Platform): void {
  const env = { ...process.env };
  for (const name of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'PORTABLE_EXECUTABLE_FILE', 'PORTABLE_EXECUTABLE_DIR']) delete env[name];
  const options = { env, cwd: homedir(), detached: true, stdio: 'ignore' } as const;
  // Unter Windows entpackt der Starter die neue Fassung zuerst; bis dahin ist dieser Prozess längst beendet.
  const child = platform === 'win32'
    ? spawn(program, args, options)
    : spawn('/bin/sh', ['-c', 'pid=$1; shift; while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done; exec "$@"', 'chatlook', String(process.pid),
      ...(platform === 'darwin' ? ['/usr/bin/open', '-n', program, '--args'] : [program]), ...args], options);
  child.on('error', (error) => console.error('Neustart nicht möglich:', error));
  child.unref();
}
