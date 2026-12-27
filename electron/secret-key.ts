import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../shared/i18n.ts';

/** The part of Electron's safeStorage that is needed here. */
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
  /** Portable mode: the key must be able to move to other computers with the folder. */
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
  /** On Linux: which keyring encrypted the key. */
  backend?: string;
  /** Checksum of the key, so that a wrong decryption is noticed. */
  check: string;
  /** base64: encrypted (safeStorage) or in plain text (file). */
  data: string;
}

/** An existing key is not readable. A new one is never created silently in that case. */
export class KeyUnreadableError extends Error {}

export const KEY_FILE = 'schluessel.json';

const checksum = (key: Buffer) => createHash('sha256').update('chatlook-key\0').update(key).digest('hex').slice(0, 16);

/** Only reads which Linux keyring was used (must be known before app.ready). */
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
    throw new KeyUnreadableError(t('The key file “{file}” is missing although there is already a database.', { file: KEY_FILE }));
  }
  return createKey(path, options);
}

async function readKey(path: string, vault: KeyVault): Promise<LoadedKey> {
  let file: KeyFile;
  try {
    file = JSON.parse(readFileSync(path, 'utf8')) as KeyFile;
  } catch (error) {
    throw new KeyUnreadableError(t('The key file “{file}” is not readable: {reason}', { file: path, reason: (error as Error).message }));
  }
  let key: Buffer;
  if (file.storage === 'file') {
    key = Buffer.from(file.data ?? '', 'base64');
  } else if (file.storage === 'safeStorage') {
    if (!await vault.isAsyncEncryptionAvailable()) {
      throw new KeyUnreadableError(t('The keychain of the operating system is not available or is locked.'));
    }
    try {
      const { result } = await vault.decryptStringAsync(Buffer.from(file.data ?? '', 'base64'));
      key = Buffer.from(result, 'base64');
    } catch (error) {
      throw new KeyUnreadableError(t('The operating system could not decrypt the key.'), { cause: error });
    }
  } else {
    throw new KeyUnreadableError(t('The key file has an unknown format. Does it come from a newer version of ChatLook?'));
  }
  if (key.length !== 32 || checksum(key) !== file.check) {
    throw new KeyUnreadableError(t('The saved key is damaged (the checksum does not match).'));
  }
  return { key, storage: file.storage, created: false };
}

async function createKey(path: string, { vault, platform, portable }: KeyOptions): Promise<LoadedKey> {
  const key = randomBytes(32);
  const plain = key.toString('base64');
  if (!portable) {
    const backend = platform === 'linux' ? vault.getSelectedStorageBackend() : undefined;
    // Without a keyring Chromium on Linux “encrypts” with a fixed, publicly known password.
    const trustworthy = backend === undefined || (backend !== 'basic_text' && backend !== 'unknown');
    if (trustworthy && await vault.isAsyncEncryptionAvailable()) {
      try {
        const data = await vault.encryptStringAsync(plain);
        if ((await vault.decryptStringAsync(data)).result === plain) {
          writeKeyFile(path, { v: 1, storage: 'safeStorage', backend, check: checksum(key), data: data.toString('base64') });
          return { key, storage: 'safeStorage', created: true };
        }
      } catch (error) {
        // Windows and macOS always have a keychain; an error there must be visible.
        if (platform !== 'linux') throw error;
      }
    }
    if (platform !== 'linux') throw new Error(t('The keychain of the operating system is not available.'));
  }
  writeKeyFile(path, { v: 1, storage: 'file', check: checksum(key), data: plain });
  return { key, storage: 'file', created: true };
}

function writeKeyFile(path: string, content: KeyFile): void {
  const temp = `${path}.new`;
  const handle = openSync(temp, 'w', 0o600);
  try {
    writeSync(handle, `${JSON.stringify(content, null, 2)}\n`);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temp, path);
}

/** Only on explicit request: puts the unreadable key aside and creates a new one. */
export function replaceSecretKey(options: KeyOptions): Promise<LoadedKey> {
  const path = join(options.dataDir, KEY_FILE);
  if (existsSync(path)) renameSync(path, `${path}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  return createKey(path, options);
}
