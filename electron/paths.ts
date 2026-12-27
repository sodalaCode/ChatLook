import { accessSync, constants, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const PORTABLE_FOLDER = 'ChatLook-Daten';

export interface PathInput {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  execPath: string;
  packaged: boolean;
}

/** Ordner, in dem die Datei liegt, die der Benutzer tatsächlich angeklickt hat. */
export function launchFolder({ platform, env, execPath, packaged }: PathInput): string | undefined {
  if (platform === 'win32') return env.PORTABLE_EXECUTABLE_DIR || (packaged ? dirname(execPath) : undefined);
  if (platform === 'linux') return env.APPIMAGE ? dirname(env.APPIMAGE) : (packaged ? dirname(execPath) : undefined);
  if (platform === 'darwin') {
    const app = /^(.*?\.app)\/Contents\/MacOS\//.exec(execPath)?.[1];
    return packaged && app ? dirname(app) : undefined;
  }
  return undefined;
}

/** Datenordner des portablen Modus, falls neben der Programmdatei ein beschreibbarer Ordner „ChatLook-Daten“ liegt. */
export function portableDataDir(input: PathInput): string | undefined {
  const folder = launchFolder(input);
  if (!folder) return undefined;
  const dir = join(folder, PORTABLE_FOLDER);
  try {
    if (!statSync(dir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  accessSync(dir, constants.W_OK); // schreibgeschützt: lieber ein klarer Fehler als Daten an unerwarteter Stelle
  return dir;
}

export interface Flags {
  demo: boolean;
  smokeTest?: string;
  /** Nur zusammen mit smokeTest: Adresse, die beim Prüfen der Update-Funktion GitHub ersetzt. */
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
