// The distributable in WebKit, the engine family of Safari.
//
//   node tools/webkit_check.mjs [--file dist/bphe-designer.html] [--shot picture.png]
//
// Opens the file in WebKitGTK from a folder with spaces and Korean letters, operates the form
// (duties, modes, every refrigerant, liquids, plates, wrong inputs), and compares the report the
// page copies after each step with the report computed from the same form state by the source
// modules in Node. Needs, on Ubuntu: gir1.2-webkit2-4.1 python3-gi python3-gi-cairo xvfb.
// Exit code 1 when a step differs, 2 when WebKitGTK cannot be run here.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { refIndex, plates, ROOT } from '../tests/helpers.mjs';
import { VERSION } from '../js/ui/version.js';
import { expected, diffLines, headline, outcome } from './page_lib.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const SOURCE = resolve(arg('file', join(ROOT, 'dist', 'bphe-designer.html')));
const SHOT = arg('shot', null);

// ── steps ────────────────────────────────────────────────────
const steps = [];
const step = (label, js) => steps.push({ label, js });
step('default', '');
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
step('duty unit USRT', `t.select('f-cases-evaporator-Qunit', 'RT')`);
step('duty unit kcal/h', `t.select('f-cases-evaporator-Qunit', 'kcalh')`);
step('duty unit kW', `t.select('f-cases-evaporator-Qunit', 'kW')`);
step('empty inlet temperature', `t.fill('f-cases-evaporator-liq-Tin', '')`);
step('negative duty', `t.fill('f-cases-evaporator-liq-Tin', '12'); t.fill('f-cases-evaporator-Q', '-5')`);
step('huge duty', `t.fill('f-cases-evaporator-Q', '1e12')`);
step('temperature cross', `t.fill('f-cases-evaporator-Q', '50'); t.fill('f-cases-evaporator-ref-Tsat', '9')`);
step('water below freezing', `t.fill('f-cases-evaporator-ref-Tsat', '-8'); t.fill('f-cases-evaporator-liq-Tout', '-2')`);
step('example values again', `t.fill('f-cases-evaporator-ref-Tsat', '2'); t.fill('f-cases-evaporator-liq-Tout', '7')`);

// ── run WebKit ───────────────────────────────────────────────
const work = mkdtempSync(join(tmpdir(), 'bphe-webkit-'));
const folder = join(work, '설계 프로그램 (배포판) #1');
mkdirSync(folder);
const file = join(folder, `BPHE 설계 계산서 v${VERSION}.html`);
copyFileSync(SOURCE, file);
const stepsPath = join(work, 'steps.json');
const outPath = join(work, 'out.json');
writeFileSync(stepsPath, JSON.stringify(steps));

const python = ['/usr/bin/python3.12', '/usr/bin/python3'].find((p) => existsSync(p) && spawnSync(p, ['-c', 'import gi'], { encoding: 'utf8' }).status === 0);
if (!python || spawnSync('sh', ['-c', 'command -v xvfb-run']).status !== 0) {
  console.error('WebKitGTK cannot be run here: install gir1.2-webkit2-4.1 python3-gi python3-gi-cairo xvfb');
  process.exit(2);
}
const t0 = Date.now();
const run = spawnSync('xvfb-run', ['-a', python, join(ROOT, 'tools', 'webkit_run.py'), file, stepsPath, outPath, ...(SHOT ? [resolve(SHOT)] : [])], { encoding: 'utf8', timeout: 1800e3 });
if (!existsSync(outPath)) {
  console.error(`the WebKit driver did not finish:\n${run.stdout}\n${run.stderr}`);
  process.exit(2);
}
const rec = JSON.parse(readFileSync(outPath, 'utf8'));
rmSync(work, { recursive: true, force: true });

// ── compare ──────────────────────────────────────────────────
let checks = 0;
const failed = [];
const check = (name, ok, detail = '') => {
  checks++;
  if (!ok) failed.push(`${name}${detail ? '\n     ' + String(detail).split('\n').join('\n     ') : ''}`);
};
check('the script started', rec.started === 'true', rec.started);
check('only the file itself was requested', rec.requests.length === 1 && rec.requests[0] === pathToFileURL(file).href, rec.requests.join('\n'));
check('the driver ran every step', rec.steps.length === steps.length && !rec.driver_errors, `${rec.steps.length}/${steps.length} ${JSON.stringify(rec.driver_errors ?? [])}`);
const lines = [];
let refused = 0;
for (const s of rec.steps) {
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
  }
  lines.push(`${s.label}: ${outcome(exp)}`);
}

console.log(`WebKitGTK ${rec.webkit} — ${rec.userAgent}`);
console.log(`${rec.steps.length} steps in ${((Date.now() - t0) / 1000).toFixed(0)} s (${rec.steps.length - refused} results, ${refused} refusals)`);
if (process.argv.includes('--verbose')) for (const l of lines) console.log('  ' + l);
for (const f of failed.slice(0, 30)) console.log('  FAIL ' + f);
console.log(`${checks} checks, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
