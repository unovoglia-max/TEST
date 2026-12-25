// The distributable in dist/: it must be the build of the present sources, self-contained and
// unable to reach the network, and the version numbers must agree everywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { ROOT, readJson } from './helpers.mjs';
import { VERSION, RELEASED, PROGRAM } from '../js/ui/version.js';
import { buildRelease, crc32, CSP } from '../tools/build_standalone.mjs';

const pkg = readJson('package.json');
const lock = readJson('package-lock.json');
const dist = (name) => readFileSync(join(ROOT, 'dist', name));
const rel = await buildRelease();
const file = (name) => rel.files.find((f) => f.name === name).data;

/** Entries of a zip archive (central directory). */
function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'end of central directory');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50);
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const packed = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extra = buf.readUInt16LE(at + 30);
    const comment = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = method === 8 ? inflateRawSync(buf.subarray(start, start + packed)) : buf.subarray(start, start + packed);
    assert.equal(data.length, size, name);
    assert.equal(crc32(data), crc, `${name}: checksum`);
    out.push({ name, data, flags });
    at += 46 + nameLen + extra + comment;
  }
  return out;
}

test('one version number everywhere', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.version, VERSION);
  assert.equal(pkg.releaseDate, RELEASED);
  assert.equal(lock.version, VERSION);
  assert.equal(lock.packages[''].version, VERSION);
  assert.equal(rel.version, VERSION);
  assert.ok(PROGRAM.length > 0);
});

test('dist/ is the build of the present sources (run "npm run build" if this fails)', () => {
  for (const f of rel.files) assert.ok(Buffer.compare(dist(f.name), f.data) === 0, `dist/${f.name} is out of date`);
});

test('the build is reproducible', async () => {
  const again = await buildRelease();
  for (const f of rel.files) assert.ok(Buffer.compare(again.files.find((g) => g.name === f.name).data, f.data) === 0, f.name);
});

test('the single file is self-contained and cannot reach the network', () => {
  const html = file('bphe-designer.html').toString('utf8');
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${CSP}">`));
  assert.match(CSP, /default-src 'none'/);
  assert.match(CSP, /connect-src 'none'/);
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'), 'the policy comes before any script');
  assert.ok(html.includes(`v${VERSION}`));
  // nothing is loaded from a file or an address: no src/href resources, no imports
  const tags = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  assert.equal(/<(script|link|img|iframe|object|embed|source|audio|video)\b[^>]*\s(src|href)=/i.test(tags), false, 'a tag loads a resource');
  assert.equal(/@import|url\(\s*['"]?(https?:)?\/\//i.test(html.match(/<style[\s\S]*?<\/style>/)[0]), false, 'the stylesheet loads a resource');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.every((m) => !/\ssrc=/.test(m[1])), 'no external script');
  const code = scripts.filter((m) => !/application\/json/.test(m[1])).map((m) => m[2]).join('\n');
  for (const word of ['eval(', 'new Function', 'document.write', 'XMLHttpRequest', 'WebSocket', 'sendBeacon', 'importScripts', 'atob(', 'ActiveXObject']) {
    assert.equal(code.includes(word), false, `the script contains ${word}`);
  }
  assert.equal(/\bimport\s*\(/.test(code), false, 'no dynamic import');
  // the only addresses in the file: the SVG namespace and the web-font selector of the hosted page
  const urls = new Set(html.match(/https?:\/\/[^\s"'<>)\\]+/g) ?? []);
  for (const u of urls) assert.ok(/^http:\/\/www\.w3\.org\/|^https:\/\/fonts\.googleapis\.com\/?$|^https?:\/\/www\.coolprop\.org/.test(u), `unexpected address ${u}`);
  // all 22 refrigerant tables are inside
  const data = JSON.parse(html.match(/<script type="application\/json" id="bphe-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(data.index.length, 22);
  assert.equal(Object.keys(data.refrigerants).length, 22);
});

test('the zip holds the program and a read-me, and no executable', () => {
  const zipName = `BPHE-Designer-v${VERSION}.zip`;
  const entries = unzip(file(zipName));
  assert.deepEqual(entries.map((e) => e.name), [`BPHE-Designer-v${VERSION}.html`, 'README.txt']);
  assert.ok(Buffer.compare(entries[0].data, file('bphe-designer.html')) === 0, 'the html in the zip is the single file');
  assert.ok(entries.every((e) => e.flags & 0x0800), 'names are marked UTF-8');
  assert.ok(entries.every((e) => !/\.(exe|msi|bat|cmd|com|scr|js|vbs|ps1|lnk|dll)$/i.test(e.name)));
  const readme = entries[1].data;
  assert.deepEqual([...readme.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'byte-order mark for Notepad');
  const text = readme.toString('utf8');
  assert.ok(text.includes(`v${VERSION}`) && text.includes('\r\n') && !/[^\r]\n/.test(text));
  const sums = file('SHA256SUMS.txt').toString('utf8').trim().split('\n');
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  assert.deepEqual(sums, [`${sha(file('bphe-designer.html'))}  bphe-designer.html`, `${sha(file(zipName))}  ${zipName}`]);
});
