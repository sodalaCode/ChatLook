import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** Der Teil von Electrons safeStorage, der hier gebraucht wird. */
export interface KeyVault {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plain: string): Promise<Buffer>;
  decryptStringAsync(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  getSelectedStorageBackend(): string;
}

export interface KeyOptions {
  dataDir: string;
  vault: KeyVault;
  platform: NodeJS.Platform;
  /** Portabler Modus: Der Schlüssel muss mit dem Ordner auf andere Rechner wandern können. */
  portable: boolean;
}

export interface LoadedKey {
  key: Buffer;
  storage: 'safeStorage' | 'file';
  created: boolean;
}

interface KeyFile {
  v: 1;
  storage: 'safeStorage' | 'file';
  /** Unter Linux: welcher Schlüsselbund den Schlüssel verschlüsselt hat. */
  backend?: string;
  /** Prüfsumme des Schlüssels, damit eine falsche Entschlüsselung auffällt. */
  check: string;
  /** base64: verschlüsselt (safeStorage) oder im Klartext (file). */
  data: string;
}

/** Ein vorhandener Schlüssel ist nicht lesbar. Dann wird nie stillschweigend ein neuer erzeugt. */
export class KeyUnreadableError extends Error {}

export const KEY_FILE = 'schluessel.json';

const checksum = (key: Buffer) => createHash('sha256').update('chatlook-key\0').update(key).digest('hex').slice(0, 16);

/** Liest nur, welcher Linux-Schlüsselbund benutzt wurde (muss vor app.ready bekannt sein). */
export function recordedBackend(dataDir: string): string | undefined {
  try {
    const file = JSON.parse(readFileSync(join(dataDir, KEY_FILE), 'utf8')) as Partial<KeyFile>;
    return file.storage === 'safeStorage' ? file.backend : undefined;
  } catch {
    return undefined;
  }
}

export async function loadSecretKey(options: KeyOptions): Promise<LoadedKey> {
  const path = join(options.dataDir, KEY_FILE);
  if (existsSync(path)) return readKey(path, options.vault);
  if (readdirSync(options.dataDir).some((name) => /\.(db|sqlite3?)$/i.test(name))) {
    throw new KeyUnreadableError(`Die Schlüsseldatei „${KEY_FILE}“ fehlt, obwohl schon eine Datenbank vorhanden ist.`);
  }
  return createKey(path, options);
}

async function readKey(path: string, vault: KeyVault): Promise<LoadedKey> {
  let file: KeyFile;
  try {
    file = JSON.parse(readFileSync(path, 'utf8')) as KeyFile;
  } catch (error) {
    throw new KeyUnreadableError(`Die Schlüsseldatei „${path}“ ist nicht lesbar: ${(error as Error).message}`);
  }
  let key: Buffer;
  if (file.storage === 'file') {
    key = Buffer.from(file.data ?? '', 'base64');
  } else if (file.storage === 'safeStorage') {
    if (!await vault.isAsyncEncryptionAvailable()) {
      throw new KeyUnreadableError('Der Schlüsselbund des Betriebssystems ist nicht verfügbar oder gesperrt.');
    }
    try {
      const { result } = await vault.decryptStringAsync(Buffer.from(file.data ?? '', 'base64'));
      key = Buffer.from(result, 'base64');
    } catch (error) {
      throw new KeyUnreadableError('Das Betriebssystem konnte den Schlüssel nicht entschlüsseln.', { cause: error });
    }
  } else {
    throw new KeyUnreadableError('Die Schlüsseldatei hat ein unbekanntes Format. Stammt sie von einer neueren ChatLook-Version?');
  }
  if (key.length !== 32 || checksum(key) !== file.check) {
    throw new KeyUnreadableError('Der gespeicherte Schlüssel ist beschädigt (Prüfsumme stimmt nicht).');
  }
  return { key, storage: file.storage, created: false };
}

async function createKey(path: string, { vault, platform, portable }: KeyOptions): Promise<LoadedKey> {
  const key = randomBytes(32);
  const plain = key.toString('base64');
  if (!portable) {
    const backend = platform === 'linux' ? vault.getSelectedStorageBackend() : undefined;
    // Ohne Schlüsselbund „verschlüsselt“ Chromium unter Linux mit einem festen, öffentlich bekannten Kennwort.
    const trustworthy = backend === undefined || (backend !== 'basic_text' && backend !== 'unknown');
    if (trustworthy && await vault.isAsyncEncryptionAvailable()) {
      try {
        const data = await vault.encryptStringAsync(plain);
        if ((await vault.decryptStringAsync(data)).result === plain) {
          writeKeyFile(path, { v: 1, storage: 'safeStorage', backend, check: checksum(key), data: data.toString('base64') });
          return { key, storage: 'safeStorage', created: true };
        }
      } catch (error) {
        // Auf Windows und macOS gibt es immer einen Schlüsselbund; ein Fehler dort soll sichtbar werden.
        if (platform !== 'linux') throw error;
      }
    }
    if (platform !== 'linux') throw new Error('Der Schlüsselbund des Betriebssystems ist nicht verfügbar.');
  }
  writeKeyFile(path, { v: 1, storage: 'file', check: checksum(key), data: plain });
  return { key, storage: 'file', created: true };
}

function writeKeyFile(path: string, content: KeyFile): void {
  const temp = `${path}.neu`;
  const handle = openSync(temp, 'w', 0o600);
  try {
    writeSync(handle, `${JSON.stringify(content, null, 2)}\n`);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temp, path);
}

/** Nur auf ausdrücklichen Wunsch: legt den unlesbaren Schlüssel beiseite und erzeugt einen neuen. */
export function replaceSecretKey(options: KeyOptions): Promise<LoadedKey> {
  const path = join(options.dataDir, KEY_FILE);
  if (existsSync(path)) renameSync(path, `${path}.unlesbar-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  return createKey(path, options);
}
