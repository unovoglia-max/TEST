// A short, fixed slice of the random whole-program run (tools/stress.mjs runs thousands of cases).
// Every case is taken through form state -> case -> solver -> checks -> view model -> report text
// and has to end as a consistent result, a refusal with a message, or a named infeasibility.
import test from 'node:test';
import assert from 'node:assert/strict';
import { refIndex, secondary, plates, loadAllRefrigerants } from './helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { runBatch } from '../tools/stress_lib.mjs';

loadAllRefrigerants();
const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };

for (const [seed, count, wildShare] of [
  [7, 90, 0],
  [11, 90, 1],
]) {
  test(`random run: seed ${seed}, ${count} ${wildShare ? 'cases with junk in the form' : 'plausible cases'}`, async () => {
    const fails = [];
    const tally = await runBatch({ seed, count, base, wildShare, onFail: (f) => fails.push(f) });
    assert.equal(tally.ok + tally.infeasible + tally.rejected + tally.FAIL, count);
    assert.deepEqual(
      fails.map((f) => `seed ${f.seed} index ${f.index}: ${f.failures[0]}`),
      [],
    );
    if (!wildShare) assert.ok(tally.ok > count * 0.6, `only ${tally.ok} of ${count} plausible cases were solved`);
  });
}
