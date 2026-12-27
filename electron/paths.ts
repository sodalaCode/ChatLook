import { accessSync, constants, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The second name comes from versions up to 0.1.3. */
const PORTABLE_FOLDERS = ['ChatLook-Data', 'ChatLook-Daten'];

export interface PathInput {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  execPath: string;
  packaged: boolean;
}

/** Folder of the file that the user actually clicked. */
export function launchFolder({ platform, env, execPath, packaged }: PathInput): string | undefined {
  if (platform === 'win32') return env.PORTABLE_EXECUTABLE_DIR || (packaged ? dirname(execPath) : undefined);
  if (platform === 'linux') return env.APPIMAGE ? dirname(env.APPIMAGE) : (packaged ? dirname(execPath) : undefined);
  if (platform === 'darwin') {
    const app = /^(.*?\.app)\/Contents\/MacOS\//.exec(execPath)?.[1];
    return packaged && app ? dirname(app) : undefined;
  }
  return undefined;
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Data folder of portable mode, if there is a writable folder “ChatLook-Data” next to the program file. */
export function portableDataDir(input: PathInput): string | undefined {
  const folder = launchFolder(input);
  if (!folder) return undefined;
  const dir = PORTABLE_FOLDERS.map((name) => join(folder, name)).find(isFolder);
  if (!dir) return undefined;
  accessSync(dir, constants.W_OK); // write-protected: better a clear error than data in an unexpected place
  return dir;
}

export interface Flags {
  demo: boolean;
  smokeTest?: string;
  /** Only together with smokeTest: address that replaces GitHub when testing the update function. */
  smokeUpdate?: string;
  dataDir?: string;
  hidden: boolean;
  mailto?: string;
}

export function parseFlags(argv: string[], cwd = process.cwd()): Flags {
  const value = (name: string) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const smokeTest = value('smoke-test');
  const dataDir = value('data-dir');
  return {
    demo: argv.includes('--demo'),
    smokeTest: smokeTest ? resolve(cwd, smokeTest) : undefined,
    smokeUpdate: smokeTest ? value('smoke-update') : undefined,
    dataDir: dataDir ? resolve(cwd, dataDir) : undefined,
    hidden: argv.includes('--hidden'),
    mailto: argv.find(isMailto),
  };
}

export const isMailto = (url: string) => /^mailto:/i.test(url) && url.length <= 32_768;
