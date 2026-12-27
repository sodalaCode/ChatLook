import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { t } from '../shared/i18n.ts';
import type { PathInput } from './paths.ts';

const run = promisify(execFile);
/** The previous version stays next to the new one until that has started properly once. */
const OLD = '.chatlook-old';
/** Left behind when version 0.1.3 or older updates itself to this one. */
const OLD_UNTIL_0_1_3 = '.chatlook-alt';

/** End of the file name for this system, as electron-builder.yml sets it. */
export function assetName(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'win32') return `windows-${arch}.exe`;
  if (platform === 'darwin') return `macos-${arch}.zip`;
  return `linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`;
}

/** File (macOS: app) that the user clicked and that an update replaces. */
export function programFile({ platform, env, execPath, packaged }: PathInput): string | undefined {
  if (!packaged) return undefined;
  if (platform === 'win32') return env.PORTABLE_EXECUTABLE_FILE || undefined;
  if (platform === 'linux') return env.APPIMAGE || undefined;
  return /^(.*?\.app)\/Contents\/MacOS\//.exec(execPath)?.[1];
}

export function whyBlocked(program: string | undefined, platform: NodeJS.Platform): string | null {
  if (!program || !existsSync(program)) return platform === 'win32'
    ? t('ChatLook was not started from the downloaded file and therefore cannot replace it.')
    : t('ChatLook cannot find its program file and therefore cannot replace it.');
  if (program.includes('/AppTranslocation/')) return t('macOS is running ChatLook in a protected area. Use Finder to drag the app to another folder, for example “Applications”, and start it again.');
  try {
    accessSync(dirname(program), constants.W_OK);
    return null;
  } catch {
    return t('ChatLook is not allowed to change anything in the folder “{folder}”.', { folder: dirname(program) });
  }
}

/** Puts the downloaded file in place of the running program. The name stays so that shortcuts keep working. */
export async function replaceProgram(program: string, download: string, platform: NodeJS.Platform): Promise<void> {
  // Prepare in the same folder: only there is renaming a single step.
  const work = await mkdtemp(join(dirname(program), '.chatlook-update-'));
  try {
    let fresh = join(work, 'new');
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

/** On Windows virus scanners sometimes hold on to freshly written files for a moment. */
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

/** Call after the first successful start of the new version. */
export async function removeOldProgram(program: string, platform: NodeJS.Platform): Promise<void> {
  for (const suffix of [OLD, OLD_UNTIL_0_1_3]) await remove(`${program}${suffix}`, platform);
}

async function remove(path: string, platform: NodeJS.Platform): Promise<void> {
  // Electron treats app.asar inside a Mac app as a folder; that is why Node's rm fails on it.
  if (platform === 'darwin') await run('/bin/rm', ['-rf', path]);
  else await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

/** Starts the program again as soon as this process has ended. */
export function startAfterExit(program: string, args: string[], platform: NodeJS.Platform): void {
  const env = { ...process.env };
  for (const name of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'PORTABLE_EXECUTABLE_FILE', 'PORTABLE_EXECUTABLE_DIR']) delete env[name];
  const options = { env, cwd: homedir(), detached: true, stdio: 'ignore' } as const;
  // On Windows the launcher first unpacks the new version; by then this process has long ended.
  const child = platform === 'win32'
    ? spawn(program, args, options)
    : spawn('/bin/sh', ['-c', 'pid=$1; shift; while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done; exec "$@"', 'chatlook', String(process.pid),
      ...(platform === 'darwin' ? ['/usr/bin/open', '-n', program, '--args'] : [program]), ...args], options);
  child.on('error', (error) => console.error('Restart not possible:', error));
  child.unref();
}
