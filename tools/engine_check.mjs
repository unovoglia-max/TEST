// The same calculations in other JavaScript engines.
//
//   node tools/engine_check.mjs [--seed 5] [--count 400] [--wild 0.25] [--engine name=/path/to/shell ...]
//
// The distributable runs in whatever browser opens it, and browsers do not share one JavaScript
// engine: Chrome and Edge use V8, Safari uses JavaScriptCore, Firefox uses SpiderMonkey. Their
// Math.pow / exp / log may differ in the last bit, and an iterative calculation can magnify that.
// This tool bundles the calculation chain with the property tables into one script (bundled like
// the distributable, for the same oldest browsers), runs a seeded batch of form states through it
// in every engine found on this machine, and compares each number with V8 (Node).
//
// Engines looked for: jsc (JavaScriptCore, package libjavascriptcoregtk-bin) and js115 / js128 / js
// (SpiderMonkey, package libmozjs-115-dev). Exit code 1 when an engine disagrees beyond the limits.

import { build } from 'esbuild';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refIndex, secondary, plates, loadAllRefrigerants, ROOT } from '../tests/helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { stateAt } from './stress_lib.mjs';
import { TARGETS } from './build_standalone.mjs';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const SEED = Number(arg('seed', 5));
const COUNT = Number(arg('count', 400));
const WILD = Number(arg('wild', 0.25));

// The numbers compared, and how: 'rel' relative difference, 'abs' absolute difference (for values
// that may be zero: the margin as a fraction, temperatures in K).
const FIELDS = [
  ['Q', 'rel'],
  ['margin', 'abs'],
  ['Areq', 'rel'],
  ['Aavail', 'rel'],
  ['U', 'rel'],
  ['MTD', 'rel'],
  ['closest approach K', 'abs'],
  ['dp hot', 'rel'],
  ['dp cold', 'rel'],
  ['T out hot', 'abs'],
  ['T out cold', 'abs'],
  ['flow hot', 'rel'],
  ['flow cold', 'rel'],
];
// differences up to this are rounding noise of the engines' math functions
const NOISE = 1e-9;
// and beyond this an engine is counted as disagreeing
const LIMIT = Number(arg('limit', 1e-6));

const which = (name) => {
  const r = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};
const engines = [['V8 (node)', process.execPath]];
const jsc = which('jsc');
if (jsc) engines.push(['JavaScriptCore (jsc)', jsc]);
const sm = which('js128') ?? which('js115') ?? which('js102') ?? which('js');
if (sm) engines.push(['SpiderMonkey (' + sm.split('/').pop() + ')', sm]);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--engine') {
    const [name, path] = args[i + 1].split('=');
    engines.push([name, path]);
  }
}

// ── the cases: generated once here, so that every engine gets the same inputs ──
loadAllRefrigerants();
const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };
const states = [];
for (let i = 0; i < COUNT; i++) states.push(stateAt(SEED, i, base, WILD).state);

const work = mkdtempSync(join(tmpdir(), 'bphe-engines-'));
writeFileSync(join(work, 'states.json'), JSON.stringify(states));

// ── one script: modules + tables + cases ──────────────────────────────────────
const refImports = refIndex.map((r, i) => `import ref${i} from './data/refrigerants/${r.file}';`).join('\n');
const entry = `
import { registerRefrigerant } from './js/core/fluids/refrigerant.js';
import { plateFromRecord } from './js/core/geometry.js';
import { runState } from './tools/stress_lib.mjs';
import { assess } from './js/core/design.js';
import { describe, textReport } from './js/ui/results.js';
import index from './data/refrigerants/index.json';
import secondary from './data/secondary.json';
import platesFile from './data/plates.json';
import STATES from ${JSON.stringify(join(work, 'states.json'))};
${refImports}
const say = typeof print === 'function' ? print : (s) => console.log(s);
for (const r of [${refIndex.map((_, i) => `ref${i}`).join(', ')}]) registerRefrigerant(r);
const base = { index, secondary, plateRecords: platesFile.plates, plates: platesFile.plates.map(plateFromRecord) };
const hash = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
};
(async () => {
  for (let i = 0; i < STATES.length; i++) {
    let line;
    try {
      const res = await runState(STATES[i], base, { deep: i % 5 === 0 });
      if (res.kind === 'rejected') line = ['rejected', res.message];
      else if (res.kind === 'FAIL') line = ['FAIL', res.failures.join(' / ').replace(/\\s+/g, ' ')];
      else {
        const r = res.out.result;
        const notes = res.notes ?? assess(res.c, res.out);
        const head = [res.kind, res.out.mode, res.out.N, res.out.found, r.feasible, r.reason ?? '', notes.map((n) => n.code).join(',')];
        const nums = r.feasible
          ? [r.Q, r.margin, r.Areq, r.Aavail, r.Uavg, r.mtd, r.minApproach.dT, r.hot.dp.total, r.cold.dp.total, r.hot.Tout, r.cold.Tout, r.hot.mdot, r.cold.mdot]
          : [];
        // the report without its date line
        const text = textReport(describe(res.c, res.out, notes)).split('\\n').filter((l) => !l.startsWith('계산일')).join('\\n');
        line = [...head, r.converged, r.iterations ?? '', hash(text), '#', ...nums];
      }
    } catch (e) {
      line = ['CRASH', String(e), String(e && e.stack).split('\\n').slice(0, 3).join(' | ')];
    }
    say(i + '\\t' + line.join('\\t'));
  }
  say('done\\t' + STATES.length);
})().catch((e) => say('CRASH\\t' + e));
`;
const bundle = await build({
  stdin: { contents: entry, resolveDir: ROOT, sourcefile: 'engine-entry.mjs', loader: 'js' },
  bundle: true,
  format: 'iife',
  target: TARGETS,
  charset: 'utf8',
  write: false,
  logLevel: 'warning',
});
const script = join(work, 'engine-batch.js');
writeFileSync(script, bundle.outputFiles[0].text);

// ── run ───────────────────────────────────────────────────────────────────────
function run(path) {
  const t0 = Date.now();
  const out = execFileSync(path, [script], { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 3600e3 });
  const lines = out.split('\n').filter(Boolean);
  return { lines, secs: (Date.now() - t0) / 1000 };
}
const versionOf = (name, path) => {
  if (path === process.execPath) return `V8 ${process.versions.v8}`;
  const r = spawnSync(path, ['--version'], { encoding: 'utf8' });
  return (r.stdout || r.stderr || '').trim().split('\n')[0].slice(0, 60);
};

const results = [];
for (const [name, path] of engines) {
  process.stdout.write(`${name} ... `);
  try {
    const r = run(path);
    results.push({ name, path, ...r });
    console.log(`${r.lines.length - 1} cases in ${r.secs.toFixed(0)} s  ${versionOf(name, path)}`);
  } catch (e) {
    console.log(`could not run: ${String(e.message).split('\n')[0]}`);
    results.push({ name, path, lines: null });
  }
}
rmSync(work, { recursive: true, force: true });

// ── compare with V8 ───────────────────────────────────────────────────────────
const ref = results[0];
let bad = 0;
const kinds = {};
for (const l of ref.lines.slice(0, -1)) {
  const k = l.split('\t')[1];
  kinds[k] = (kinds[k] ?? 0) + 1;
}
console.log(`\nV8 outcomes over ${COUNT} cases (seed ${SEED}): ${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(', ')}`);
if (kinds.FAIL || kinds.CRASH || ref.lines.at(-1) !== `done\t${COUNT}`) bad++;

for (const r of results.slice(1)) {
  if (!r.lines) {
    bad++;
    continue;
  }
  let identical = 0;
  let noise = 0;
  let small = 0;
  let textOnly = 0;
  let iterOnly = 0;
  let worst = 0;
  let worstAt = '';
  const wrong = [];
  // results the program itself marks as not converged ("수렴하지 않음" on screen): their digits are
  // not settled, so they are listed apart
  const loose = [];
  if (r.lines.length !== ref.lines.length || r.lines.at(-1) !== ref.lines.at(-1)) wrong.push(`ended differently: ${r.lines.at(-1)}`);
  for (let i = 0; i < Math.min(r.lines.length, ref.lines.length) - 1; i++) {
    if (r.lines[i] === ref.lines[i]) {
      identical++;
      continue;
    }
    const [a, b] = [ref.lines[i].split('\t'), r.lines[i].split('\t')];
    const cut = a.indexOf('#');
    if (cut < 0 || b.indexOf('#') !== cut || a.length !== b.length) {
      wrong.push(`case ${a[0]}: ${a.slice(1, 4).join(' ')}  ≠  ${b.slice(1, 4).join(' ')}`);
      continue;
    }
    // head: outcome, mode, plate count, found, feasible, reason, notes, converged — must agree; iterations and text hash may not
    const headA = a.slice(1, cut - 2).join('\t');
    const headB = b.slice(1, cut - 2).join('\t');
    let rel = 0;
    let where = '';
    for (let k = cut + 1; k < a.length; k++) {
      const [x, y] = [Number(a[k]), Number(b[k])];
      if (x === y) continue;
      const [name, how] = FIELDS[k - cut - 1];
      const d = how === 'abs' ? Math.abs(x - y) : Math.abs(x - y) / Math.max(Math.abs(x), Math.abs(y), 1e-300);
      if (d > rel) {
        rel = d;
        where = `${name}: ${x} / ${y}`;
      }
    }
    const unconverged = a[cut - 3] === 'false' && b[cut - 3] === 'false';
    if (rel > worst && !unconverged) {
      worst = rel;
      worstAt = `case ${a[0]} (${a.slice(2, 4).join(' N=')}) ${where}`;
    }
    if (headA !== headB) wrong.push(`case ${a[0]}: ${headA.replace(/\t/g, ' ')}  ≠  ${headB.replace(/\t/g, ' ')}`);
    else if (rel > LIMIT && unconverged) loose.push(`case ${a[0]} (${a.slice(2, 4).join(' N=')}): ${where}  differs by ${rel.toExponential(2)}; duty ${a[cut + 1]} / ${b[cut + 1]}`);
    else if (rel > LIMIT) wrong.push(`case ${a[0]} (${a.slice(2, 4).join(' N=')}): ${where}  differs by ${rel.toExponential(2)}`);
    else if (rel > NOISE) small++;
    else if (rel > 0) noise++;
    else if (a[cut - 1] !== b[cut - 1]) textOnly++;
    else iterOnly++;
  }
  console.log(`\n${r.name} against V8:`);
  console.log(`  identical in every digit: ${identical} of ${COUNT}`);
  console.log(`  same outcome, numbers within ${NOISE} (rounding of math functions): ${noise}`);
  console.log(`  same outcome, numbers within ${LIMIT}: ${small}`);
  console.log(`  same numbers, different iteration count or report text: ${iterOnly + textOnly}`);
  console.log(`  largest difference of any number in a converged result: ${worst.toExponential(2)}${worstAt ? '  at ' + worstAt : ''}`);
  console.log(`  results marked "not converged" by the program whose numbers differ beyond ${LIMIT}: ${loose.length}`);
  for (const w of loose.slice(0, 12)) console.log('    ' + w);
  console.log(`  disagreements: ${wrong.length}`);
  for (const w of wrong.slice(0, 12)) console.log('    ' + w);
  if (wrong.length) bad++;
}
// --show 62: every compared number of one case, engine by engine
const show = arg('show', null);
if (show !== null) {
  console.log(`\ncase ${show}:`);
  const rows = results.filter((r) => r.lines).map((r) => [r.name, r.lines[Number(show)].split('\t')]);
  const cut = rows[0][1].indexOf('#');
  console.log(`  ${rows[0][1].slice(1, cut).join(' ')}`);
  for (const [name, f] of rows.slice(1)) if (f.slice(1, cut).join(' ') !== rows[0][1].slice(1, cut).join(' ')) console.log(`  ${name}: ${f.slice(1, cut).join(' ')}`);
  if (cut > 0) FIELDS.forEach(([field], k) => console.log(`  ${field.padEnd(20)} ${rows.map(([, f]) => String(f[cut + 1 + k]).padEnd(24)).join(' ')}`));
}
if (results.length < 2) console.log('\nNo other engine found on this machine (looked for jsc and js115).');
process.exit(bad ? 1 : 0);
