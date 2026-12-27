// Sammelt beim Bau der Oberfläche die Lizenztexte aller Pakete, die in ChatLook stecken.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Plugin } from 'vite';

const root = resolve(import.meta.dirname, '..');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

/** Bestandteile der Desktop-Pakete, die nicht von npm kommen. */
const TOOLS = `Electron und Chromium
Lizenz: MIT (Electron), BSD und weitere (Chromium), LGPL-2.1 (FFmpeg)
Die Texte liegen den Desktop-Fassungen als LICENSE.electron.txt und LICENSES.chromium.html bei.
Quelle: https://github.com/electron/electron

Windows-Starter: NSIS (zlib/libpng-Lizenz, https://nsis.sourceforge.io), Nsis7z mit 7-Zip (LGPL-2.1, https://www.7-zip.org),
StdUtils (LGPL-2.1, https://github.com/lordmulder/stdutils)

Linux-AppImage: type2-runtime (MIT, https://github.com/AppImage/type2-runtime) mit libfuse (LGPL-2.1, https://github.com/libfuse/libfuse),
squashfuse (BSD-2-Clause, https://github.com/vasi/squashfuse), zstd (BSD-3-Clause, https://github.com/facebook/zstd) und musl (MIT, https://musl.libc.org)`;

const folderOf = (file: string) => /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file.replaceAll('\\', '/').replace(/^\0/, ''))?.[1];

function entry(folder: string): [name: string, text: string] {
  const pkg = json(join(folder, 'package.json'));
  const files = readdirSync(folder).filter((name) => /^(licen[sc]e|copying|notice)/i.test(name)).sort();
  const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? pkg.licenses?.map((l: { type: string }) => l.type).join(', ');
  if (!license && !files.length) throw new Error(`Keine Lizenzangabe in ${folder}`);
  const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
  const source = (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url) ?? pkg.homepage ?? `https://www.npmjs.com/package/${pkg.name}`;
  const name = `${pkg.name} ${pkg.version}`;
  const texts = files.map((file) => readFileSync(join(folder, file), 'utf8').trim());
  if (!texts.length) texts.push(`Das Paket enthält keinen eigenen Lizenztext.${author ? ` Copyright ${author}.` : ''} Es gelten die Bedingungen der Lizenz ${license}.`);
  return [name, `${name}\nLizenz: ${license ?? 'siehe Text'}\nQuelle: ${source.replace(/^git\+/, '').replace(/^github:/, 'https://github.com/')}\n\n${texts.join('\n\n')}`];
}

export function licenses(): Plugin {
  return {
    name: 'chatlook-lizenzen',
    apply: 'build',
    generateBundle() {
      // Server: alle Laufzeitpakete. Oberfläche: was tatsächlich im Bündel landet, auch Schriften.
      const lock = json(join(root, 'package-lock.json')).packages as Record<string, { dev?: boolean }>;
      const folders = new Set(Object.keys(lock).filter((k) => k && !lock[k]!.dev).map((k) => join(root, k)).filter((folder) => existsSync(folder)).map((f) => f.replaceAll('\\', '/')));
      for (const id of this.getModuleIds()) { const folder = folderOf(id); if (folder && existsSync(join(folder, 'package.json'))) folders.add(folder); }
      const entries = new Map([...folders].map(entry));
      const line = `\n\n${'='.repeat(80)}\n\n`;
      const text = ['ChatLook enthält die folgende Software anderer. Vielen Dank an alle, die sie geschrieben haben.', TOOLS, ...[...entries].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([, t]) => t)].join(line);
      this.emitFile({ type: 'asset', fileName: 'fremde-lizenzen.txt', source: `${text}\n` });
      this.emitFile({ type: 'asset', fileName: 'lizenz.txt', source: readFileSync(join(root, 'LICENSE'), 'utf8') });
    },
  };
}
