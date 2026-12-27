// Bundles main process and server into a single file, plus the small preload script of the window; the package needs
// neither node_modules nor TypeScript.
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '../..');
const outdir = join(root, 'dist/desktop');
// Only for testing the shell without a real server.
const serverEntry = process.env.CHATLOOK_SERVER_ENTRY;

/** @type {import('esbuild').BuildOptions} */
const common = {
  absWorkingDir: root,
  outdir,
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  minifySyntax: true,
  charset: 'utf8',
  logLevel: 'info',
};

rmSync(outdir, { recursive: true, force: true });
await build({
  ...common,
  entryPoints: { main: 'electron/main.ts' },
  target: 'node24',
  sourcemap: 'linked',
  sourcesContent: false,
  legalComments: 'external',
  banner: { js: 'const __metaUrl = require("node:url").pathToFileURL(__filename).href;' },
  define: {
    'import.meta.url': '__metaUrl',
    'import.meta.filename': '__filename',
    'import.meta.dirname': '__dirname',
  },
  plugins: serverEntry ? [{
    name: 'server-stub',
    setup: (b) => b.onResolve({ filter: /server\/app\.ts$/ }, () => ({ path: resolve(serverEntry) })),
  }] : [],
});
// Runs in the sandbox of the page, where the rest of Node.js does not exist.
await build({ ...common, entryPoints: { preload: 'electron/preload.ts' } });
