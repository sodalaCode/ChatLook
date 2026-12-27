// Downloads rcodesign (apple-platform-rs) to sign macOS apps ad hoc on Linux. RCODESIGN=/path skips that.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const version = '0.29.0';
const name = `apple-codesign-${version}-x86_64-unknown-linux-musl`;
const sha256 = 'dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002';

export async function rcodesign() {
  if (process.env.RCODESIGN) return resolve(process.env.RCODESIGN);
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Please install rcodesign and set RCODESIGN to its path.');
  const dir = resolve(import.meta.dirname, '../../node_modules/.cache/rcodesign');
  const tool = join(dir, name, 'rcodesign');
  if (existsSync(tool)) return tool;
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, `${name}.tar.gz`);
  // curl instead of fetch: respects HTTPS_PROXY.
  execFileSync('curl', ['-fsSL', '-o', archive, `https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F${version}/${name}.tar.gz`], { stdio: 'inherit' });
  const actual = createHash('sha256').update(readFileSync(archive)).digest('hex');
  if (actual !== sha256) {
    rmSync(archive);
    throw new Error(`rcodesign: wrong checksum ${actual}`);
  }
  execFileSync('tar', ['-xzf', archive, '-C', dir]);
  rmSync(archive);
  return tool;
}
