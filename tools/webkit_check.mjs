// The distributable in WebKit, the engine family of Safari, and step by step in other engines.
//
//   node tools/webkit_check.mjs [--file dist/bphe-designer.html | --installed] [--shot picture.png]
//                               [--engine webkitgtk|chromium|firefox|webkit] [--channel msedge] [--annotate]
//
// Opens the file from a folder with spaces and Korean letters (with --installed: the copy the
// Windows installer put into the profile of the user, where it is), operates the form (duties, modes,
// every refrigerant, liquids, plates, chevron angles picked from the comparison by click and by
// keyboard, wrong inputs), and compares the report the page copies and the chevron-angle card it
// shows after each step with what the source modules in Node compute from the same form state.
//
// Without --engine the file runs in WebKitGTK (on Ubuntu: gir1.2-webkit2-4.1 python3-gi
// python3-gi-cairo xvfb). With --engine the same steps run in a Playwright browser: firefox and
// webkit are Playwright's own builds of those engines, chromium with --channel msedge is the
// Edge that is installed on the machine. --annotate prints the outcome as GitHub workflow commands.
// Exit code 1 when a step differs, 2 when the engine cannot be run here.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { refIndex, plates, ROOT } from '../tests/helpers.mjs';
import { VERSION } from '../js/ui/version.js';
import { VERDICTS, BEST } from '../js/ui/results.js';
import { INSTALLED_HTML } from './build_standalone.mjs';
import { expected, diffLines, headline, outcome, readAngleCard, angleProblems, rowInputChecks } from './page_lib.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const SOURCE = resolve(arg('file', join(ROOT, 'dist', 'bphe-designer.html')));
const SHOT = arg('shot', null);
const INSTALLED = process.argv.includes('--installed');
const ENGINE = arg('engine', 'webkitgtk');
const CHANNEL = arg('channel', null);

// ── steps ────────────────────────────────────────────────────
const steps = [];
const step = (label, js) => steps.push({ label, js });
// the reader of the chevron-angle card, the same function the Chromium checks run
step('default', `t.angle = ${readAngleCard.toString()}`);
for (const duty of ['evaporator', 'condenser', 'liquid']) {
  step(`${duty}`, `t.click('duty-${duty}')`);
  for (const mode of ['design', 'rating', 'performance']) {
    for (const flow of ['counter', 'parallel']) step(`${duty}/${mode}/${flow}`, `t.click('mode-${mode}'); t.click('flow-${flow}')`);
  }
  step(`${duty} back to design`, `t.click('mode-design'); t.click('flow-counter')`);
}
for (const duty of ['evaporator', 'condenser']) {
  step(`${duty}`, `t.click('duty-${duty}')`);
  for (const r of refIndex) step(`${duty} ${r.id}`, `t.select('f-cases-${duty}-ref-fluid', ${JSON.stringify(r.id)})`);
  step(`${duty} R410A again`, `t.select('f-cases-${duty}-ref-fluid', 'R410A')`);
}
step('evaporator', `t.click('duty-evaporator')`);
for (const fluid of ['MEG', 'MPG', 'MEA', 'MCA', 'custom', 'water']) step(`evaporator liquid ${fluid}`, `t.select('f-cases-evaporator-liq-fluid', '${fluid}')`);
for (const p of plates.plates) step(`plate ${p.id}`, `t.select('f-plate-id', '${p.id}')`);
step('plate G3-530', `t.select('f-plate-id', 'G3-530')`);
for (const b of ['M', 'L', 'H']) step(`chevron ${b}`, `t.click('beta-${b}')`);
// angles picked from the comparison: a click, Enter and Space on a row, a typed angle, and the same in a rating
const picks = [];
const pickStep = (label, js, want) => {
  step(label, js);
  picks.push({ label, ...want });
};
pickStep('angle row L 30° (click)', `t.pick('angle-table', '30')`, { betaSel: 'L', beta: 30 });
pickStep('angle row 45° (click)', `t.pick('angle-table', '45')`, { betaSel: 'custom', beta: 45 });
pickStep('angle row 60° (Enter)', `t.press('angle-table', '60', 'Enter')`, { betaSel: 'custom', beta: 60, focus: '60' });
pickStep('angle row M 47.5° (Space)', `t.press('angle-table', '47.5', ' ')`, { betaSel: 'M', beta: 47.5, focus: '47.5' });
pickStep('typed angle 52.5°', `t.click('beta-custom'); t.fill('f-beta', '52.5')`, { betaSel: 'custom', beta: 52.5, rows: 10 });
pickStep('typed angle 75°', `t.fill('f-beta', '75')`, { betaSel: 'custom', beta: 75, rows: 10 });
step('rating', `t.click('mode-rating')`);
pickStep('rating: angle row H 65° (click)', `t.pick('angle-table', '65')`, { betaSel: 'H', beta: 65, rows: 9 });
pickStep('rating: angle row 35° (Enter)', `t.press('angle-table', '35', 'Enter')`, { betaSel: 'custom', beta: 35, focus: '35' });
pickStep('plate row G4-700 (Enter)', `t.press('compare-table', 'G4-700', 'Enter')`, { beta: 35, focus: 'G4-700', plate: 'G4-700' });
step('design, H, G3-530 again', `t.click('mode-design'); t.click('beta-H'); t.select('f-plate-id', 'G3-530')`);
step('duty unit USRT', `t.select('f-cases-evaporator-Qunit', 'RT')`);
step('duty unit kcal/h', `t.select('f-cases-evaporator-Qunit', 'kcalh')`);
step('duty unit kW', `t.select('f-cases-evaporator-Qunit', 'kW')`);
step('empty inlet temperature', `t.fill('f-cases-evaporator-liq-Tin', '')`);
step('negative duty', `t.fill('f-cases-evaporator-liq-Tin', '12'); t.fill('f-cases-evaporator-Q', '-5')`);
step('huge duty', `t.fill('f-cases-evaporator-Q', '1e12')`);
step('temperature cross', `t.fill('f-cases-evaporator-Q', '50'); t.fill('f-cases-evaporator-ref-Tsat', '9')`);
step('water below freezing', `t.fill('f-cases-evaporator-ref-Tsat', '-8'); t.fill('f-cases-evaporator-liq-Tout', '-2')`);
step('example values again', `t.fill('f-cases-evaporator-ref-Tsat', '2'); t.fill('f-cases-evaporator-liq-Tout', '7')`);
// A recalculation leaves the page where the reader has scrolled it to. The same inputs once more
// change nothing on the page, so the scroll position must be the same afterwards, at the end of
// the page and with the angle comparison on screen. (Up to v1.1.0 the results column was a query
// container, and WebKit threw a reader this far down back up the page at every recalculation.)
const stays = [];
const again = `t.fill('f-margin', document.getElementById('f-margin').value)`;
const stayStep = (label, scroll) => {
  step(label, scroll);
  step(`${label}: the same inputs once more`, again);
  stays.push(`${label}: the same inputs once more`);
};
stayStep('scrolled to the end of the page', `window.scrollTo(0, document.documentElement.scrollHeight)`);
stayStep('scrolled to the angle comparison', `window.scrollTo(0, Math.round(window.scrollY + t.q('#angle-table').getBoundingClientRect().top - 200))`);
stayStep('scrolled to the plate comparison', `window.scrollTo(0, Math.round(window.scrollY + t.q('#compare-table').getBoundingClientRect().top - 600))`);
step('back at the top of the page', `window.scrollTo(0, 0)`);

// ── run the engine ───────────────────────────────────────────
const work = mkdtempSync(join(tmpdir(), 'bphe-webkit-'));
let file;
if (INSTALLED) {
  file = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'BPHE Designer', INSTALLED_HTML);
  if (!existsSync(file)) {
    console.error(`${file} is not there: install the program first`);
    process.exit(2);
  }
} else {
  const folder = join(work, '설계 프로그램 (배포판) #1');
  mkdirSync(folder);
  file = join(folder, `BPHE 설계 계산서 v${VERSION}.html`);
  copyFileSync(SOURCE, file);
}
const stepsPath = join(work, 'steps.json');
const outPath = join(work, 'out.json');
writeFileSync(stepsPath, JSON.stringify(steps));

const t0 = Date.now();
let rec;
if (ENGINE === 'webkitgtk') {
  const python = ['/usr/bin/python3.12', '/usr/bin/python3'].find((p) => existsSync(p) && spawnSync(p, ['-c', 'import gi'], { encoding: 'utf8' }).status === 0);
  if (!python || spawnSync('sh', ['-c', 'command -v xvfb-run']).status !== 0) {
    console.error('WebKitGTK cannot be run here: install gir1.2-webkit2-4.1 python3-gi python3-gi-cairo xvfb');
    process.exit(2);
  }
  const run = spawnSync('xvfb-run', ['-a', python, join(ROOT, 'tools', 'webkit_run.py'), file, stepsPath, outPath, ...(SHOT ? [resolve(SHOT)] : [])], { encoding: 'utf8', timeout: 1800e3 });
  if (!existsSync(outPath)) {
    console.error(`the WebKit driver did not finish:\n${run.stdout}\n${run.stderr}`);
    process.exit(2);
  }
  rec = JSON.parse(readFileSync(outPath, 'utf8'));
  rec.engine = `WebKitGTK ${rec.webkit}`;
} else {
  // the same steps through Playwright: the page-side script is the one the WebKitGTK driver uses
  const [errorHook, helpers] = readFileSync(join(ROOT, 'tools', 'page_driver.js'), 'utf8').split('// ---- helpers ----\n');
  let browser;
  try {
    const playwright = createRequire(import.meta.url)('playwright');
    if (!playwright[ENGINE]) throw new Error(`no engine ${ENGINE}`);
    browser = await playwright[ENGINE].launch(CHANNEL ? { channel: CHANNEL } : {});
  } catch (e) {
    console.error(`${ENGINE}${CHANNEL ? ` (${CHANNEL})` : ''} cannot be run here: ${e.message.split('\n')[0]}`);
    process.exit(2);
  }
  rec = { requests: [], steps: [], engine: `${ENGINE}${CHANNEL ? ` (${CHANNEL})` : ''} ${browser.version()}` };
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // No network. WebKit's offline switch refuses the file itself as well ("WebKit encountered an internal
  // error"), so there every request to a server is aborted instead.
  if (ENGINE === 'webkit') await context.route(/^(https?|wss?|ftp):/i, (route) => route.abort());
  else await context.setOffline(true);
  await context.addInitScript(errorHook);
  const page = await context.newPage();
  page.on('request', (r) => rec.requests.push(r.url()));
  const settledInPage = async () => {
    for (let i = 0; i < 900; i++) {
      if (await page.evaluate('window.__t.settled()')) return;
      await page.waitForTimeout(100);
    }
    (rec.driver_errors ??= []).push('timeout waiting for the page to settle');
  };
  try {
    await page.goto(pathToFileURL(file).href, { waitUntil: 'load' });
    await page.waitForTimeout(500);
    rec.started = String(await page.evaluate('window.__bpheStarted === true'));
    rec.userAgent = await page.evaluate('navigator.userAgent');
    await page.evaluate(helpers);
    await page.waitForTimeout(300);
    await settledInPage();
    for (const s of steps) {
      await page.evaluate(`(function(){ var t = window.__t; ${s.js}; return 'ok'; })()`);
      await page.waitForTimeout(300); // the page debounces typing by 220 ms
      await settledInPage();
      rec.steps.push({ ...JSON.parse(await page.evaluate('window.__t.snapshot()')), label: s.label });
    }
    if (SHOT) await page.screenshot({ path: resolve(SHOT) });
    rec.real = await rowInputChecks(page, settledInPage);
  } catch (e) {
    (rec.driver_errors ??= []).push(e.message.split('\n')[0]);
  }
  await browser.close();
}
rmSync(work, { recursive: true, force: true });

// ── compare ──────────────────────────────────────────────────
// widths and heights that should be the same are compared to this many px: layout engines count in 1/64 or 1/60 px
const WIDTH_TOLERANCE = 0.02;
let checks = 0;
const failed = [];
const check = (name, ok, detail = '') => {
  checks++;
  if (!ok) failed.push(`${name}${detail ? '\n     ' + String(detail).split('\n').join('\n     ') : ''}`);
};
check('the script started', rec.started === 'true', rec.started);
// Engines spell the address of the file differently (a resolved link in the path, the case of a drive letter),
// and not every one reports the load of a local file: what counts is that nothing else was asked for.
const itself = (u) => {
  try {
    const x = new URL(u);
    return x.protocol === 'file:' && decodeURIComponent(x.pathname).endsWith(`/${basename(file)}`);
  } catch {
    return false;
  }
};
const reportsFiles = ENGINE === 'webkitgtk' || ENGINE === 'chromium';
check('only the file itself was requested', rec.requests.every(itself) && (rec.requests.length === 1 || (!reportsFiles && rec.requests.length === 0)), rec.requests.join('\n'));
check('the driver ran every step', rec.steps.length === steps.length && !rec.driver_errors, `${rec.steps.length}/${steps.length} ${JSON.stringify(rec.driver_errors ?? [])}`);
const lines = [];
let refused = 0;
let angleCards = 0;
for (const [i, s] of rec.steps.entries()) {
  if (stays.includes(s.label)) {
    const before = rec.steps[i - 1];
    check(`${s.label}: the page was scrolled down`, before.y > 600, `${before.y} of ${before.height}`);
    check(`${s.label}: the page stays where it was scrolled to`, Math.abs(s.y - before.y) <= 1 && s.height === before.height, `scrolled to ${before.y} of ${before.height} before, ${s.y} of ${s.height} after`);
  }
  check(`${s.label}: no script error`, (s.errors ?? []).length === 0, (s.errors ?? []).join('\n'));
  check(`${s.label}: no broken text`, !s.bad, s.bad);
  check(`${s.label}: no horizontal scrolling`, s.overflow <= 1, s.overflow);
  if (!s.state) {
    check(`${s.label}: form state stored`, false);
    continue;
  }
  const exp = await expected(s.state);
  if (!exp.ok) {
    refused++;
    check(`${s.label}: refused with the same message as the sources`, s.banner === '입력을 확인하세요. ' + exp.message, `page: ${s.banner}\nnode: ${exp.message}`);
  } else {
    check(`${s.label}: a result is shown`, s.banner === null, s.banner);
    const diff = diffLines(s.text, exp.text);
    check(`${s.label}: copied report equals the report of the sources`, diff.length === 0, diff.slice(0, 3).join('\n'));
    check(`${s.label}: headline equals the sources`, s.hero.replace(/−/g, '-') === headline(exp.vm), `page "${s.hero}", node "${headline(exp.vm)}"`);
    if (!s.angle) check(`${s.label}: the angle card was read`, false);
    else {
      const angle = await angleProblems(s.state, s.angle);
      check(`${s.label}: the chevron-angle card equals the sources`, angle.problems.length === 0, angle.problems.join('\n'));
      if (angle.applies) angleCards++;
    }
    const want = picks.find((p) => p.label === s.label);
    if (want) {
      const st = JSON.parse(s.state);
      check(`${s.label}: the angle is in the form`, st.beta === want.beta && (!want.betaSel || st.betaSel === want.betaSel), `${st.betaSel} ${st.beta}`);
      if (want.focus) check(`${s.label}: the focus is on that row`, s.focus === want.focus, s.focus);
      if (want.rows) check(`${s.label}: ${want.rows} rows`, s.angle?.rows.length === want.rows, String(s.angle?.rows.length));
      if (want.plate) check(`${s.label}: the plate is in the form`, st.plate.id === want.plate, st.plate.id);
    }
  }
  lines.push(`${s.label}: ${outcome(exp)}`);
}
// The last column of a comparison keeps the room of the widest thing a row can say there, so that a
// table is as wide while its rows wait as when they are calculated. The page lays the words out
// unseen in the heading cell; whether this engine does that as meant is measured at every step,
// alone and in the tables themselves (see room() in page_driver.js).
{
  const seen = rec.steps.flatMap((s) => (s.room ?? []).map((r) => ({ ...r, label: s.label })));
  const px = (x) => Math.round(x * 1000) / 1000;
  const wrong = seen.filter((r) => r.words !== VERDICTS.length || r.best !== BEST.length || !(Math.abs(r.heading - r.marks) <= WIDTH_TOLERANCE) || !(r.column >= r.marks - WIDTH_TOLERANCE));
  const off = Math.max(0, ...seen.map((r) => Math.abs(r.heading - r.marks)));
  check(
    'at every step the last column of each comparison keeps the room of the widest thing a row can say there',
    seen.length >= 150 && wrong.length === 0,
    `${seen.length} tables measured; ${wrong.slice(0, 4).map((r) => `${r.label}, ${r.table}: ${r.words} words and ${r.best} in bold, heading alone ${r.heading}, marks alone ${r.marks}, column on the page ${r.column}`).join('\n')}`,
  );
  const moved = seen.filter((r) => !(r.moved <= WIDTH_TOLERANCE) || !(r.rows >= 1) || !r.restored);
  const most = Math.max(0, ...seen.map((r) => r.moved));
  check(
    'at every step no word makes the column or its table wider or narrower (every row made to say each word in turn)',
    seen.length >= 150 && moved.length === 0,
    moved.slice(0, 4).map((r) => `${r.label}, ${r.table}: ${r.rows} rows, moved by ${px(r.moved)} px with "${r.by}"${r.restored ? '' : ', and not as wide afterwards as before'}`).join('\n'),
  );
  const unlisted = seen.filter((r) => r.unlisted.length);
  const said = [...new Set(seen.flatMap((r) => r.said))];
  check(
    'at every step what the rows say is in the list the column is sized by, and what is bold in the list of the bold',
    unlisted.length === 0 && said.length >= 5 && said.every((w) => VERDICTS.includes(w)),
    `${unlisted.slice(0, 4).map((r) => `${r.label}, ${r.table}: ${r.unlisted.join(', ')}`).join('\n')}\nsaid: ${said.join(', ')}`,
  );
  rec.room = `${seen.length} tables measured: the room kept is ${seen[0] ? Math.round(seen[0].heading * 100) / 100 : '?'} px, the widest mark needs ${seen[0] ? Math.round(seen[0].marks * 100) / 100 : '?'} px, largest difference ${px(off)} px; with every row saying each of the ${VERDICTS.length} words in turn the column moved by at most ${px(most)} px; ${said.length} of the words were on screen`;
}
// A row is as tall without its numbers as with them: a table of rows that wait for their first
// numbers is then as tall as the table it becomes. Measured at every step with the fonts this
// engine really uses (see rows() in page_driver.js).
{
  const seen = rec.steps.flatMap((s) => (s.rows ?? []).map((r) => ({ ...r, label: s.label })));
  const wrong = seen.filter((r) => !(r.rows >= 1) || !(r.worst <= WIDTH_TOLERANCE) || !(Math.abs(r.full - r.bare) <= WIDTH_TOLERANCE) || !r.restored);
  const most = Math.max(0, ...seen.map((r) => Math.max(r.worst, Math.abs(r.full - r.bare))));
  check(
    'at every step a row of a comparison is as tall without its numbers as with them',
    seen.length >= 150 && wrong.length === 0,
    `${seen.length} tables measured; ${wrong.slice(0, 4).map((r) => `${r.label}, ${r.table}: ${r.rows} rows, a row differs by ${r.worst} px, the table is ${r.full} px with numbers and ${r.bare} px without`).join('\n')}`,
  );
  rec.rowHeights = `${seen.length} tables measured: with the numbers taken out a row differs by at most ${Math.round(most * 1000) / 1000} px`;
}
// real keys and mouse buttons (a Playwright engine only)
if (ENGINE !== 'webkitgtk') {
  check('the checks with real keys and mouse buttons ran', (rec.real ?? []).length === 16, String((rec.real ?? []).length));
  for (const r of rec.real ?? []) check(`real input: ${r.what}`, r.ok, r.detail);
}

console.log(`${rec.engine} — ${rec.userAgent}`);
console.log(`${rec.steps.length} steps in ${((Date.now() - t0) / 1000).toFixed(0)} s (${rec.steps.length - refused} results, ${refused} refusals, ${angleCards} angle comparisons compared)`);
console.log(`last column of the comparisons: ${rec.room}`);
console.log(`rows of the comparisons: ${rec.rowHeights}`);
if (process.argv.includes('--verbose')) for (const l of lines) console.log('  ' + l);
for (const f of failed.slice(0, 30)) console.log('  FAIL ' + f);
console.log(`${checks} checks, ${failed.length} failed`);
if (process.argv.includes('--annotate')) {
  const oneLine = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::notice title=Step check in ${oneLine(rec.engine)}::${oneLine(`${rec.steps.length} steps, ${checks} checks, ${failed.length} failed\nlast column of the comparisons: ${rec.room}\nrows of the comparisons: ${rec.rowHeights}`)}`);
  failed.slice(0, 8).forEach((f) => console.log(`::error title=Step check in ${oneLine(rec.engine)}::${oneLine(f.slice(0, 1200))}`));
}
process.exit(failed.length ? 1 : 0);
