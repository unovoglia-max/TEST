// Pictures of the distributable at work, for the README.
//
//   node tools/screenshots.mjs [--file dist/bphe-designer.html] [--out docs/screens]
//
// Opens the single file from disk with the network cut off, the way a recipient would, and saves
// what the browser shows. Needs Playwright with Chromium.

import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../tests/helpers.mjs';
import { VERSION } from '../js/ui/version.js';
import { settled } from './page_lib.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const SOURCE = resolve(arg('file', join(ROOT, 'dist', 'bphe-designer.html')));
const OUT = resolve(arg('out', join(ROOT, 'docs', 'screens')));
mkdirSync(OUT, { recursive: true });

const work = mkdtempSync(join(tmpdir(), 'bphe-shots-'));
const FILE = join(work, `BPHE-Designer-v${VERSION}.html`);
copyFileSync(SOURCE, FILE);
const url = pathToFileURL(FILE).href;

const browser = await chromium.launch();
const errors = [];
async function open(options) {
  const ctx = await browser.newContext({ locale: 'ko-KR', acceptDownloads: true, ...options });
  await ctx.setOffline(true);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(url, { waitUntil: 'load' });
  await settled(page);
  return { ctx, page };
}
const seg = (page, id) => page.locator(`label:has(#${id})`).click();
const saved = [];
const shot = async (target, name, options = {}) => {
  const path = join(OUT, name);
  await target.screenshot({ path, animations: 'disabled', ...options });
  saved.push(name);
};

try {
  // 1 — the first screen: evaporator, design mode
  let { ctx, page } = await open({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await shot(page, '01-evaporator.png');

  // 2 — condenser, whole page
  await seg(page, 'duty-condenser');
  await settled(page);
  await shot(page, '02-condenser-full.png', { fullPage: true });

  // 3 — plate-count scan and plate comparison
  await seg(page, 'duty-evaporator');
  await settled(page);
  await page.locator('#scan-card').scrollIntoViewIfNeeded();
  const a = await page.locator('#scan-card').boundingBox();
  const b = await page.locator('#compare-card').boundingBox();
  const top = Math.min(a.y, b.y) - 12;
  const bottom = Math.max(a.y + a.height, b.y + b.height) + 12;
  const left = Math.min(a.x, b.x) - 12;
  const right = Math.max(a.x + a.width, b.x + b.width) + 12;
  await page.setViewportSize({ width: 1440, height: Math.ceil(bottom - top) + 40 });
  await page.evaluate((y) => window.scrollTo(0, y), Math.max(0, top + (await page.evaluate(() => window.scrollY)) - 20));
  const a2 = await page.locator('#scan-card').boundingBox();
  const b2 = await page.locator('#compare-card').boundingBox();
  const y0 = Math.max(0, Math.min(a2.y, b2.y) - 12);
  await shot(page, '03-scan-compare.png', { clip: { x: Math.max(0, left), y: y0, width: right - Math.max(0, left), height: Math.max(a2.y + a2.height, b2.y + b2.height) + 12 - y0 } });

  // 4 — the calculation sheet the page saves, opened from disk
  await page.setViewportSize({ width: 1440, height: 900 });
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-save')]);
  const sheet = join(work, 'sheet.html');
  await download.saveAs(sheet);
  const sheetPage = await ctx.newPage();
  await sheetPage.setViewportSize({ width: 1000, height: 1300 });
  await sheetPage.goto(pathToFileURL(sheet).href, { waitUntil: 'load' });
  await shot(sheetPage, '04-saved-sheet.png');
  await ctx.close();

  // 5 — a phone
  ({ ctx, page } = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }));
  await shot(page, '05-phone.png');
  await page.locator('#jump').click();
  // the page scrolls to the results smoothly, in about 0.8 s: the picture is taken when it has arrived
  await page.waitForFunction(() => Math.abs(document.getElementById('results').getBoundingClientRect().top) < 1, null, { timeout: 10000 });
  await page.waitForTimeout(200);
  await shot(page, '06-phone-result.png');
  await ctx.close();

  // 6 — dark colour scheme
  ({ ctx, page } = await open({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: 'dark' }));
  await seg(page, 'duty-liquid');
  await settled(page);
  await shot(page, '07-liquid-dark.png');
  await ctx.close();

  // 7 — chevron-angle comparison: water to water under a pressure-drop limit, where an angle between L and H needs the fewest plates
  ({ ctx, page } = await open({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: 2 }));
  await seg(page, 'duty-liquid');
  await settled(page);
  await page.locator('#angle-card').scrollIntoViewIfNeeded();
  await shot(page.locator('#angle-card'), '08-chevron-angle.png');
  await ctx.close();
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}
console.log(`saved in ${OUT}: ${saved.join(', ')}`);
if (errors.length) {
  console.log(`page errors:\n  ${errors.join('\n  ')}`);
  process.exit(1);
}
