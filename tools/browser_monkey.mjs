// Random operation of the distributable in a real browser ("monkey test").
//
//   node tools/browser_monkey.mjs [--seed 1] [--steps 250] [--file dist/bphe-designer.html]
//
// A seeded sequence of the things a user can do: click any option, choose any list entry, type
// sensible and senseless numbers, type text into number fields, press reset, pick a row of the
// chevron-angle or the plate comparison (by mouse or keyboard), copy, open and close sections,
// reload, resize the window, and several of these at once without waiting. After every step the
// page has to settle, show no broken text, log no error, not scroll sideways, and show exactly
// what the source modules compute from the form state the page has stored: the result, and the
// chevron-angle comparison with its rows, sentence and charts (see page_lib.mjs).
//
// Needs Playwright with Chromium. Exit code 1 when a step fails (the seed and step reproduce it),
// 3 when the browser was closed from outside before the run ended.

import { createRequire } from 'node:module';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../tests/helpers.mjs';
import { VERSION } from '../js/ui/version.js';
import { makeRng } from './stress_lib.mjs';
import { pageVersusSources, anglesVersusSources, tableProblems, outcome, stickingOut, launchOptions, annotate } from './page_lib.mjs';

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('Playwright is not installed. Run: npm i -D playwright && npx playwright install chromium');
  process.exit(2);
}

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const SEED = Number(arg('seed', 1));
const STEPS = Number(arg('steps', 250));
const SOURCE = resolve(arg('file', join(ROOT, 'dist', 'bphe-designer.html')));

const rnd = makeRng(SEED);
const pick = (list) => list[Math.floor(rnd() * list.length)];
const chance = (p) => rnd() < p;

const work = mkdtempSync(join(tmpdir(), 'bphe-monkey-'));
const folder = join(work, '설계 프로그램 (배포판) #1');
mkdirSync(folder);
const FILE = join(folder, `BPHE 설계 계산서 v${VERSION}.html`);
copyFileSync(SOURCE, FILE);

const browser = await chromium.launch(launchOptions());
const browserName = `${launchOptions().channel ?? 'chromium'} ${browser.version()}`;
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ko-KR' });
await ctx.setOffline(true);
await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
const page = await ctx.newPage();
const pageErrors = [];
const requests = [];
page.on('request', (r) => requests.push(r.url()));
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') pageErrors.push(`console.${m.type()}: ${m.text()}`);
});
page.on('pageerror', (e) => pageErrors.push(`uncaught: ${e.message}\n${(e.stack || '').split('\n').slice(0, 4).join('\n')}`));
page.setDefaultTimeout(8000);
await page.goto(pathToFileURL(FILE).href, { waitUntil: 'load' });

const JUNK = ['', '0', '-1', '-273.15', '1e9', '1e-9', '999999', '0.0001', '1e308', '-0', '00012', '1e-320'];
const TYPED = ['abc', '12,5', '１２', '1e', '--3', '3.5.2', ' 7 ', '+5', '.5', '5.', '1e3', '∞', '0x10'];
const SIZES = [
  [1440, 900],
  [1920, 1080],
  [1280, 720],
  [1024, 768],
  [820, 1180],
  [390, 844],
  [320, 568],
];

/** Everything a user could operate right now. */
const controls = () =>
  page.evaluate(() => {
    // inside a closed section a field still has a box, so look at the sections too
    const folded = (e) => {
      for (let d = e.parentElement?.closest('details'); d; d = d.parentElement?.closest('details')) {
        if (!d.open && !d.querySelector(':scope > summary')?.contains(e)) return true;
      }
      return false;
    };
    const vis = (e) => e.getClientRects().length > 0 && !e.disabled && !folded(e);
    return {
      radios: [...document.querySelectorAll('#inputs input[type=radio]')].filter((e) => vis(e.closest('label'))).map((e) => e.id),
      selects: [...document.querySelectorAll('#inputs select')].filter(vis).map((e) => ({ id: e.id, options: [...e.options].map((o) => o.value) })),
      numbers: [...document.querySelectorAll('#inputs input[type=number]')].filter(vis).map((e) => ({ id: e.id, value: e.value })),
      checks: [...document.querySelectorAll('#inputs input[type=checkbox]')].filter(vis).map((e) => e.id),
      details: [...document.querySelectorAll('details')].filter((d) => vis(d.querySelector('summary'))).length,
      rows: [...document.querySelectorAll('#angle-table tbody tr.clickable, #compare-table tbody tr.clickable')].filter((tr) => !tr.closest('.card').hidden).length,
      charts: [...document.querySelectorAll('.chart svg')].filter(vis).length,
    };
  });

const css = (id) => '#' + id.replace(/([()])/g, '\\$1');

/** One random action. Returns a description for the log. */
async function act() {
  const c = await controls();
  const kinds = [
    ['radio', 14],
    ['select', 14],
    ['number', 26],
    ['junk', 7],
    ['typed', 4],
    ['check', 2],
    ['details', 3],
    ['row', 6],
    ['reset', 2],
    ['copy', 2],
    ['reload', 2],
    ['resize', 3],
    ['chart', 3],
    ['keys', 3],
  ];
  let roll = rnd() * kinds.reduce((a, [, w]) => a + w, 0);
  let kind = kinds[0][0];
  for (const [k, w] of kinds) {
    roll -= w;
    if (roll < 0) {
      kind = k;
      break;
    }
  }
  switch (kind) {
    case 'radio': {
      const id = pick(c.radios);
      await page.locator(`label:has(${css(id)})`).click();
      return `click ${id}`;
    }
    case 'select': {
      if (!c.selects.length) return 'nothing to select';
      const s = pick(c.selects);
      const v = pick(s.options);
      await page.selectOption(css(s.id), v);
      return `select ${s.id} = ${v}`;
    }
    case 'number': {
      const n = pick(c.numbers);
      const cur = Number(n.value);
      let v;
      if (n.value === '' || !Number.isFinite(cur) || cur === 0) v = pick([1, 5, 10, 20, 40, 0.0001, 0.5]);
      else {
        const f = pick([0.5, 0.8, 0.9, 0.97, 1.03, 1.1, 1.25, 2, 3]);
        v = Number((cur * f + (chance(0.3) ? pick([-3, -1, 1, 3]) : 0)).toPrecision(4));
      }
      await page.fill(css(n.id), String(v));
      return `fill ${n.id} = ${v}`;
    }
    case 'junk': {
      const n = pick(c.numbers);
      const v = pick(JUNK);
      await page.fill(css(n.id), v);
      return `fill ${n.id} = "${v}"`;
    }
    case 'typed': {
      const n = pick(c.numbers);
      const v = pick(TYPED);
      await page.locator(css(n.id)).fill('');
      await page.locator(css(n.id)).pressSequentially(v);
      return `type ${n.id} "${v}"`;
    }
    case 'check': {
      if (!c.checks.length) return 'no checkbox';
      const id = pick(c.checks);
      await page.locator(css(id)).click();
      return `toggle ${id}`;
    }
    case 'details': {
      const i = Math.floor(rnd() * c.details);
      await page.locator('details > summary').filter({ visible: true }).nth(i).click();
      return `open/close section ${i}`;
    }
    case 'row': {
      if (!c.rows) return 'no comparison row';
      const i = Math.floor(rnd() * c.rows);
      const row = page.locator('#angle-table tbody tr.clickable, #compare-table tbody tr.clickable').filter({ visible: true }).nth(i);
      const name = await row.getAttribute('aria-label');
      if (chance(0.3)) {
        const key = chance(0.5) ? 'Enter' : ' ';
        await row.focus();
        await page.keyboard.press(key);
        return `${name} (${key === ' ' ? 'Space' : key})`;
      }
      await row.click();
      return `${name} (click)`;
    }
    case 'reset': {
      await page.click('#btn-reset');
      if (chance(0.7)) await page.click('#btn-reset');
      return 'reset';
    }
    case 'copy': {
      await page.click('#btn-copy');
      return 'copy';
    }
    case 'reload': {
      await page.reload({ waitUntil: 'load' });
      return 'reload';
    }
    case 'resize': {
      const [w, h] = pick(SIZES);
      await page.setViewportSize({ width: w, height: h });
      return `resize ${w}×${h}`;
    }
    case 'chart': {
      if (!c.charts) return 'no chart';
      const svg = page.locator('.chart svg').filter({ visible: true }).nth(Math.floor(rnd() * c.charts));
      const box = await svg.boundingBox();
      if (!box) return 'chart off screen';
      await svg.scrollIntoViewIfNeeded();
      const b = await svg.boundingBox();
      await page.mouse.move(b.x + b.width * rnd(), b.y + b.height * rnd());
      await page.mouse.move(b.x + b.width * rnd(), b.y + b.height * rnd());
      return 'hover a chart';
    }
    default: {
      const keys = ['Tab', 'Tab', 'Shift+Tab', 'ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End', 'Enter', 'Space', 'Escape', 'PageDown'];
      const pressed = [];
      for (let i = 0; i < 6; i++) {
        const k = pick(keys);
        pressed.push(k);
        await page.keyboard.press(k);
      }
      return `keys ${pressed.join(' ')}`;
    }
  }
}

const tally = { steps: 0, results: 0, refusals: 0, failed: 0, bursts: 0, resets: 0, angles: 0 };
const failureLog = []; // what failed, for the summary of a CI run
const seen = new Set();
const log = [];
let refusedInRow = 0;
let aborted = null; // the browser went away (killed, crashed): nothing can be said about the page
const t0 = Date.now();
try {
  for (let step = 0; step < STEPS; step++) {
    tally.steps++;
    const did = [];
    // sometimes several actions with no pause, the way a quick user or a slow machine produces them
    const burst = chance(0.15) ? 2 + Math.floor(rnd() * 4) : 1;
    if (burst > 1) tally.bursts++;
    const failures = [];
    try {
      for (let i = 0; i < burst; i++) did.push(await act());
      const { exp, problems } = await pageVersusSources(page);
      failures.push(...problems);
      const angle = await anglesVersusSources(page);
      failures.push(...angle.problems.map((p) => `angle card: ${p}`));
      if (angle.applies) tally.angles++;
      // the comparison tables as they stand: the room of the last column and the height of the rows, measured in the page
      failures.push(...(await tableProblems(page)).map((p) => `comparison tables: ${p}`));
      // layout: nothing leaves its card or the window (which is also what makes a page scroll sideways)
      const out = await stickingOut(page);
      if (out.length) failures.push(`layout at ${page.viewportSize().width} px: ${out.join('; ')}`);
      if (exp.ok) {
        tally.results++;
        refusedInRow = 0;
        seen.add(`${exp.vm.duty}/${exp.vm.mode}`);
      } else {
        tally.refusals++;
        refusedInRow++;
      }
      log.push(`${step}: ${did.join(' + ')} → ${outcome(exp).slice(0, 90)}`);
    } catch (e) {
      if (page.isClosed() || !browser.isConnected()) {
        aborted = `step ${step}: ${String(e.message).split('\n')[0]}`;
        break;
      }
      failures.push(`${e.name}: ${String(e.message).split('\n')[0]}`);
      log.push(`${step}: ${did.join(' + ')} → (threw)`);
    }
    if (pageErrors.length) failures.push(...pageErrors.splice(0));
    if (failures.length) {
      tally.failed++;
      failureLog.push(`step ${step}: ${did.join(' + ')}: ${failures.slice(0, 3).join(' | ').slice(0, 900)}`);
      console.log(`\nFAIL seed ${SEED} step ${step}: ${did.join(' + ')}`);
      for (const f of failures.slice(0, 5)) console.log('   ' + f.split('\n').join('\n   '));
      console.log('   before that:\n     ' + log.slice(-7, -1).join('\n     '));
      if (tally.failed >= 8) break;
    }
    // a user who keeps getting a refusal starts over
    if (refusedInRow >= 4) {
      await page.click('#btn-reset');
      await page.click('#btn-reset');
      await pageVersusSources(page);
      tally.resets++;
      refusedInRow = 0;
    }
  }
} finally {
  await browser.close().catch(() => {});
  rmSync(work, { recursive: true, force: true });
}
if (aborted) {
  console.log(`\nseed ${SEED}: ABORTED after ${tally.steps - 1} steps, the browser was closed from outside (${aborted}). This says nothing about the page; run it again.`);
  process.exit(3);
}

const outside = requests.filter((u) => !u.startsWith('file:'));
if (outside.length) {
  tally.failed++;
  failureLog.push(`requests outside the file: ${outside.slice(0, 5).join(', ')}`);
  console.log(`requests outside the file: ${outside.slice(0, 5).join(', ')}`);
}
console.log(
  `\nseed ${SEED}: ${tally.steps} steps in ${((Date.now() - t0) / 1000).toFixed(0)} s — results ${tally.results}, refusals ${tally.refusals}, bursts ${tally.bursts}, start-overs ${tally.resets}, angle comparisons checked ${tally.angles}, FAILED ${tally.failed}`,
);
console.log(`  duty/mode combinations reached with a result: ${[...seen].sort().join(', ')}`);
annotate(`Random operation in ${browserName}`, `seed ${SEED}: ${tally.steps} steps, results ${tally.results}, refusals ${tally.refusals}, FAILED ${tally.failed}`, failureLog);
process.exit(tally.failed ? 1 : 0);
