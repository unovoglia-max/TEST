// Large randomised run of the whole calculation chain (see tools/stress_lib.mjs).
//   node tools/stress.mjs [--seed 1] [--count 2000] [--wild 0.4] [--json out.json]
//   node tools/stress.mjs --extremes [--duty evaporator|condenser|liquid]
// The second form is not random: every number field of the form holds, in turn, the largest and
// smallest numbers a field can hold (about 12,500 runs, a few minutes per duty).
// Exit code 1 when any case fails. A failure prints the seed and index that reproduce it.

import { writeFileSync } from 'node:fs';
import { refIndex, secondary, plates, loadAllRefrigerants } from '../tests/helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { runBatch, runExtremes } from './stress_lib.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const seed = Number(arg('seed', 1));
const count = Number(arg('count', 2000));
const wildShare = Number(arg('wild', 0.4));
const jsonOut = arg('json', null);

loadAllRefrigerants();
const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };

if (process.argv.includes('--extremes')) {
  const duty = arg('duty', null);
  const started = Date.now();
  const res = await runExtremes(base, duty ? { duties: [duty], deep: true } : { deep: true });
  for (const f of res.fails.slice(0, 20)) console.log(`\nFAIL ${f.label}\n  - ${f.failures.slice(0, 3).join('\n  - ')}`);
  const t = res.tally;
  console.log(`\nextremes${duty ? ' ' + duty : ''}: ${res.runs} runs in ${((Date.now() - started) / 1000).toFixed(0)} s`);
  console.log(`  rejected with a message ${t.rejected}, solved ${t.ok}, infeasible ${t.infeasible}, FAILED ${t.FAIL}`);
  process.exit(t.FAIL ? 1 : 0);
}

const fails = [];
const t0 = Date.now();
const tally = await runBatch({
  seed,
  count,
  base,
  wildShare,
  onFail: (f) => {
    fails.push(f);
    if (fails.length <= 12) {
      console.log(`\nFAIL seed=${f.seed} index=${f.index}${f.wild ? ' wild: ' + f.changed.join(', ') : ''}`);
      console.log(`  ${f.state.duty}/${f.state.mode}/${f.state.flow}`);
      for (const m of f.failures.slice(0, 5)) console.log('  - ' + m.split('\n').join('\n    '));
    }
  },
});
const secs = (Date.now() - t0) / 1000;
console.log(`\nseed ${seed}: ${count} cases in ${secs.toFixed(1)} s`);
console.log(`  solved ${tally.ok} (design without a solution ${tally.notFound}, not converged ${tally.unconverged}), infeasible ${tally.infeasible}, rejected with a message ${tally.rejected}, FAILED ${tally.FAIL}`);
console.log('  solved by duty/mode: ' + Object.entries(tally.byDuty).sort().map(([k, v]) => `${k} ${v}`).join(', '));
console.log(`  performance results limited by temperature ${tally.temperatureLimited}; infeasible by reason ${JSON.stringify(tally.reasons)}`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ seed, count, tally, fails }, null, 1));
process.exit(tally.FAIL ? 1 : 0);
