// Builds dist/bphe-designer.html: the whole program in one file that opens with a
// double click (no server). Scripts are bundled, the stylesheet is inlined and the
// property tables are embedded as JSON.  Run: npm run build

import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUT = join(ROOT, 'dist', 'bphe-designer.html');
const read = (rel) => readFile(join(ROOT, rel), 'utf8');
const json = async (rel) => JSON.parse(await read(rel));

function replaceOnce(text, find, replacement) {
  const at = text.indexOf(find);
  if (at < 0 || text.indexOf(find, at + find.length) >= 0) throw new Error(`index.html: expected exactly one "${find}"`);
  return text.slice(0, at) + replacement + text.slice(at + find.length);
}

// 1. scripts -> one classic script
const bundle = await build({
  entryPoints: [join(ROOT, 'js', 'main.js')],
  bundle: true,
  format: 'iife',
  target: ['es2020'],
  charset: 'utf8',
  legalComments: 'none',
  write: false,
  logLevel: 'warning',
});
const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

// 2. data -> one JSON block (js/ui/data.js reads it instead of fetching)
const index = await json('data/refrigerants/index.json');
const refrigerants = {};
for (const entry of index) refrigerants[entry.id] = await json(`data/refrigerants/${entry.file}`);
const data = {
  index,
  secondary: await json('data/secondary.json'),
  plates: await json('data/plates.json'),
  refrigerants,
};
const dataJson = JSON.stringify(data).replace(/</g, '\\u003c');

// 3. page
const css = (await read('css/app.css')).replace(/<\/style/gi, '<\\/style');
let html = await read('index.html');
html = replaceOnce(html, '<link rel="stylesheet" href="css/app.css">', `<style>\n${css}</style>`);
html = replaceOnce(
  html,
  '<script type="module" src="js/main.js"></script>',
  `<script type="application/json" id="bphe-data">${dataJson}</script>\n<script>\n${script}</script>`,
);

await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, html);
console.log(`dist/bphe-designer.html  ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB  (${index.length} refrigerants)`);
