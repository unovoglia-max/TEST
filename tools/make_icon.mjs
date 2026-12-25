// Draws the program icon and writes installer/bphe.ico (16, 24, 32, 48 and 256 px).
//
//   node tools/make_icon.mjs [--out installer/bphe.ico]
//
// The icon is a committed file: the installer build only reads it. Run this tool again only to
// change the drawing. Needs Playwright with Chromium, which rasterises the drawing below.
// The small sizes are stored as plain 32-bit bitmaps and the 256 px size as PNG, the layout
// every Windows version since Vista reads.

import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ROOT } from '../tests/helpers.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const OUT = resolve(arg('out', join(ROOT, 'installer', 'bphe.ico')));

// A plate seen from the front: the sheet in ink, three chevron corrugations (hot, plain, cold).
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect x="2" y="2" width="60" height="60" rx="13" fill="#14181d"/>
  <g fill="none" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round">
    <polyline points="14,17 32,27 50,17" stroke="#f47230"/>
    <polyline points="14,31 32,41 50,31" stroke="#ffffff"/>
    <polyline points="14,45 32,55 50,45" stroke="#257de0"/>
  </g>
</svg>`;
const SIZES = [16, 24, 32, 48, 256];

const browser = await chromium.launch();
const page = await browser.newPage();
const images = await page.evaluate(
  async ({ svg, sizes }) => {
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    await img.decode();
    return sizes.map((size) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const g = canvas.getContext('2d');
      g.drawImage(img, 0, 0, size, size);
      return { size, rgba: Array.from(g.getImageData(0, 0, size, size).data), png: canvas.toDataURL('image/png').split(',')[1] };
    });
  },
  { svg: SVG, sizes: SIZES },
);
await browser.close();

/** A 32-bit device-independent bitmap as an icon holds it: colour rows bottom-up, then the 1-bit mask. */
function dib({ size, rgba }) {
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0);
  head.writeInt32LE(size, 4);
  head.writeInt32LE(size * 2, 8); // colour rows and mask rows
  head.writeUInt16LE(1, 12);
  head.writeUInt16LE(32, 14);
  head.writeUInt32LE(size * size * 4, 20);
  const colour = Buffer.alloc(size * size * 4);
  const maskRow = Math.ceil(size / 32) * 4;
  const mask = Buffer.alloc(maskRow * size);
  for (let y = 0; y < size; y++) {
    const row = size - 1 - y; // bottom-up
    for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4;
      const d = (row * size + x) * 4;
      colour[d] = rgba[s + 2];
      colour[d + 1] = rgba[s + 1];
      colour[d + 2] = rgba[s];
      colour[d + 3] = rgba[s + 3];
      if (rgba[s + 3] === 0) mask[row * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([head, colour, mask]);
}

const blobs = images.map((im) => (im.size >= 256 ? Buffer.from(im.png, 'base64') : dib(im)));
const dir = Buffer.alloc(6 + 16 * images.length);
dir.writeUInt16LE(1, 2); // an icon
dir.writeUInt16LE(images.length, 4);
let offset = dir.length;
images.forEach((im, i) => {
  const e = 6 + 16 * i;
  dir[e] = im.size >= 256 ? 0 : im.size;
  dir[e + 1] = im.size >= 256 ? 0 : im.size;
  dir.writeUInt16LE(1, e + 4); // planes
  dir.writeUInt16LE(32, e + 6); // bits per pixel
  dir.writeUInt32LE(blobs[i].length, e + 8);
  dir.writeUInt32LE(offset, e + 12);
  offset += blobs[i].length;
});
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, Buffer.concat([dir, ...blobs]));
console.log(`${OUT}: ${SIZES.join(', ')} px, ${offset} bytes`);
