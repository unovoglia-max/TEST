// The source version of the page checked against the calculation done by Node.
//
//   node tools/source_check.mjs
//
// The other browser tools open the single-file build. This one covers the form that `npm start` and a
// web host serve: ES modules, with the property tables fetched one by one. It starts tools/serve.mjs
// on a free port and walks the page through duty × mode × flow, a few refrigerants (each a separate
// fetch) and the cases the independent review found. The web font the source page asks for is
// blocked, as it is on a machine without internet. Needs Playwright with Chromium.

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { ROOT } from '../tests/helpers.mjs';
import { VERSION } from '../js/ui/version.js';
import { pageVersusSources, outcome, settled } from './page_lib.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const PORT = await freePort();
const ORIGIN = `http://127.0.0.1:${PORT}`;
const server = spawn(process.execPath, [join(ROOT, 'tools', 'serve.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve, reject) => {
  server.stdout.once('data', resolve);
  server.once('exit', (code) => reject(new Error(`the server stopped at once (exit ${code})`)));
});

const FONT_HOST = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;
const browser = await chromium.launch();
const errors = [];
let checks = 0;
let failed = 0;
const ok = (name, cond, detail = '') => {
  checks++;
  if (cond) return;
  failed++;
  console.log(`FAIL ${name}${detail ? '\n  ' + String(detail).replace(/\n/g, '\n  ') : ''}`);
};

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ko-KR', acceptDownloads: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await ctx.route(FONT_HOST, (route) => route.abort());
  const page = await ctx.newPage();
  const requests = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (FONT_HOST.test(m.location().url || '')) return; // the blocked web font
    errors.push(`console: ${m.text()}`);
  });
  await page.goto(`${ORIGIN}/`, { waitUntil: 'load' });
  await settled(page);
  const seg = (id) => page.locator(`label:has(#${id})`).click();

  ok('the version shown is the package version', (await page.locator('#app-version').textContent()) === `v${VERSION}`);

  console.log('duty × mode × flow');
  for (const duty of ['evaporator', 'condenser', 'liquid']) {
    await seg(`duty-${duty}`);
    for (const mode of ['design', 'rating', 'performance']) {
      await seg(`mode-${mode}`);
      for (const flow of ['counter', 'parallel']) {
        await seg(`flow-${flow}`);
        const { exp, problems } = await pageVersusSources(page);
        ok(`${duty}/${mode}/${flow}`, problems.length === 0, problems.join('\n'));
        console.log(`  ${duty}/${mode}/${flow}: ${outcome(exp).slice(0, 90)}`);
      }
    }
  }

  console.log('refrigerant tables fetched on demand');
  await seg('duty-condenser');
  await seg('mode-design');
  await seg('flow-counter');
  for (const id of ['R32', 'R717', 'R454C', 'R744', 'R290']) {
    await page.selectOption('#f-cases-condenser-ref-fluid', id);
    const { exp, problems } = await pageVersusSources(page);
    ok(`condenser ${id}`, problems.length === 0, problems.join('\n'));
    console.log(`  ${id}: ${outcome(exp).slice(0, 90)}`);
  }

  console.log('cases from the independent review');
  await page.selectOption('#f-cases-condenser-ref-fluid', 'R32');
  await page.fill('#f-cases-condenser-ref-Tsat', '35');
  await page.fill('#f-cases-condenser-ref-Tgas', '35');
  await page.fill('#f-cases-condenser-liq-Tin', '25');
  await page.fill('#f-cases-condenser-liq-Tout', '30');
  await seg('mode-rating');
  const same = await pageVersusSources(page);
  ok('discharge gas at the condensing temperature', same.exp.ok && same.problems.length === 0, same.problems.join('\n'));
  const kgh = same.exp.ok ? same.exp.out.result.hot.mdot * 3600 : NaN;
  ok('its refrigerant flow is that of saturated vapour', kgh > 700 && kgh < 1000, `${kgh} kg/h`);
  console.log(`  R32, gas 35 °C at 35 °C condensing: ${outcome(same.exp).slice(0, 70)} · ${kgh.toFixed(0)} kg/h`);

  await page.fill('#f-cases-condenser-liq-Tin', '');
  await page.waitForFunction(() => !document.querySelector('#banner').hidden);
  await page.evaluate(() => navigator.clipboard.writeText('(untouched)'));
  await page.click('#btn-copy');
  await page.waitForTimeout(400);
  ok('nothing is copied while an input is in error', (await page.evaluate(() => navigator.clipboard.readText())) === '(untouched)');
  ok('and the page says why', /이전 입력/.test(await page.locator('#toast').textContent()));

  await page.fill('#f-cases-condenser-liq-Tin', '25');
  await page.waitForFunction(() => document.querySelector('#banner').hidden);
  await settled(page);
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btn-save')]);
  ok('the sheet is saved once the input is right again', /^BPHE-design-sheet-\d{8}\.html$/.test(download.suggestedFilename()), download.suggestedFilename());

  const outside = requests.filter((u) => !u.startsWith(`${ORIGIN}/`) && !FONT_HOST.test(u) && !u.startsWith('blob:') && !u.startsWith('data:'));
  ok('no request other than its own files and the web font', outside.length === 0, outside.join('\n'));
  console.log(`  files fetched from the server: ${new Set(requests.filter((u) => u.startsWith(`${ORIGIN}/`))).size}`);
} finally {
  await browser.close();
  server.kill();
}

console.log(`\n${checks} checks, ${failed} failed, ${errors.length} page errors`);
for (const e of errors.slice(0, 10)) console.log(`  ${e}`);
process.exit(failed || errors.length ? 1 : 0);
