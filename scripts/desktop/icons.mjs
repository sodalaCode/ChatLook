// Creates all icon formats from build/icon.svg and build/tray/tray.svg.
// Usage: node scripts/desktop/icons.mjs (needs Playwright with Chromium; the results are checked in).
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '../..');
const out = join(root, 'build');
const icon = readFileSync(join(out, 'icon.svg'), 'utf8');
const tray = readFileSync(join(out, 'tray/tray.svg'), 'utf8');

const { chromium } = require('playwright');
const browser = await chromium.launch();
const page = await browser.newPage();

/** Renders an SVG as a square; inset = transparent margin as a fraction of the side length. */
async function render(svg, size, inset = 0) {
  const pad = Math.round(size * inset);
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>*{margin:0}body{background:none}img{position:absolute;left:${pad}px;top:${pad}px;width:${size - 2 * pad}px;height:${size - 2 * pad}px}</style>`
    + `<img src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">`, { waitUntil: 'load' });
  return page.screenshot({ omitBackground: true, type: 'png' });
}

function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, png }, i) => {
    const at = 6 + 16 * i;
    head[at] = head[at + 1] = size % 256;
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(png.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.png)]);
}

function icns(entries) {
  const parts = entries.map(([type, png]) => {
    const head = Buffer.alloc(8);
    head.write(type, 'latin1');
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const head = Buffer.alloc(8);
  head.write('icns', 'latin1');
  head.writeUInt32BE(8 + parts.reduce((n, p) => n + p.length, 0), 4);
  return Buffer.concat([head, ...parts]);
}

mkdirSync(join(out, 'icons'), { recursive: true });
const sizes = [16, 24, 32, 48, 64, 128, 256, 512];
const png = {};
for (const size of sizes) png[size] = await render(icon, size);
for (const size of sizes) writeFileSync(join(out, 'icons', `${size}x${size}.png`), png[size]);
writeFileSync(join(out, 'icon.png'), await render(icon, 1024));
writeFileSync(join(out, 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: png[size] }))));

// macOS icons have about 10% of empty space on every side.
const mac = {};
for (const size of [32, 64, 128, 256, 512, 1024]) mac[size] = await render(icon, size, 0.098);
writeFileSync(join(out, 'icon.icns'), icns([
  ['ic11', mac[32]], ['ic12', mac[64]], ['ic07', mac[128]], ['ic13', mac[256]],
  ['ic08', mac[256]], ['ic14', mac[512]], ['ic09', mac[512]], ['ic10', mac[1024]],
]));

// Tray: coloured for Windows/Linux, single-colour template (only the alpha channel counts) for macOS.
for (const [name, size] of [['tray.png', 16], ['tray@1.5x.png', 24], ['tray@2x.png', 32], ['tray@3x.png', 48]]) {
  writeFileSync(join(out, 'tray', name), png[size]);
}
// White lines become cut-outs.
const mask = tray.replace('viewBox="0 0 32 32">', 'viewBox="0 0 32 32"><mask id="m"><rect width="32" height="32" fill="#000"/><g>')
  .replaceAll('fill="#000"/>\n', 'fill="#fff"/>\n').replaceAll('stroke="#fff"', 'stroke="#000"')
  .replace('fill="#000" stroke="#000" stroke-width="2"', 'fill="#fff" stroke="#000" stroke-width="2"')
  .replace('</svg>', '</g></mask><rect width="32" height="32" fill="#000" mask="url(#m)"/></svg>');
writeFileSync(join(out, 'tray', 'trayTemplate.png'), await render(mask, 18));
writeFileSync(join(out, 'tray', 'trayTemplate@2x.png'), await render(mask, 36));

await browser.close();
console.log('Icons created in build/');
