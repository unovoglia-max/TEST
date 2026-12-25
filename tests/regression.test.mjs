// Cases that once went wrong. Each was found by the random run (tools/stress.mjs), analysed and
// fixed; the form states are kept in tests/fixtures/regression_cases.json so that the fixes stay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { refIndex, secondary, plates, loadAllRefrigerants, readJson, rel } from './helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { defaultState, restoreState, knownOptions } from '../js/ui/state.js';
import { buildCase } from '../js/ui/case.js';
import { solveCase, assess, designPlates, buildProblem, ratePoint, candidateCounts, SpecError } from '../js/core/design.js';

loadAllRefrigerants();
const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };
const cases = readJson('tests/fixtures/regression_cases.json');
const solve = async (state) => {
  const c = await buildCase(state, base);
  const out = solveCase(c);
  return { c, out, r: out.result, notes: assess(c, out) };
};

for (const k of cases) {
  test(`${k.source}: ${k.name}`, async () => {
    const { out, r } = await solve(k.state);
    const e = k.expect;
    assert.equal(r.feasible, true);
    assert.equal(out.found, e.found);
    assert.equal(out.N, e.N);
    assert.equal(r.converged, true, 'the calculation settles');
    assert.ok(rel(r.Q, e.Q) < 1e-3, `duty ${r.Q} W, expected ${e.Q} W`);
    assert.ok(Math.abs(r.margin - e.margin) < 5e-3, `margin ${r.margin}, expected ${e.margin}`);
    assert.ok(rel(r.hot.dp.total, e.dpHot) < 5e-3 && rel(r.cold.dp.total, e.dpCold) < 5e-3, 'pressure drops');
  });
}

const byName = (part) => cases.find((k) => k.name.includes(part));

test('performance ends where the area is used up unless the temperatures meet first', async () => {
  // before the fix a pressure update that overshot was taken for a temperature cross and the duty came out 3.9 % low
  const area = await solve(byName('area-limited duty').state);
  assert.ok(Math.abs(area.r.margin) < 1e-6);
  assert.ok(!area.notes.some((n) => n.code === 'temperature-limited'));

  const temp = await solve(byName('limited by temperature').state);
  assert.ok(temp.r.margin > 0.05 && temp.r.minApproach.dT < 0.3);
  const note = temp.notes.find((n) => n.code === 'temperature-limited');
  assert.ok(note && note.level === 'info' && /온도 조건/.test(note.text), 'the left-over margin is explained');
  assert.ok(!temp.notes.some((n) => n.code === 'pinch'), 'and not reported a second time as a small approach');
});

test('reported nozzle pressures and pressure drop belong to the same state', async () => {
  for (const k of cases) {
    const { r } = await solve(k.state);
    for (const s of [r.hot, r.cold]) {
      if (s.pIn == null) continue;
      assert.ok(Math.abs(s.pIn - s.pOut - s.dp.total) <= Math.max(2, 1e-4 * Math.abs(s.dp.total)), `${k.source}: pIn - pOut = ${s.pIn - s.pOut}, total ${s.dp.total}`);
    }
  }
});

test('design accepts a plate count only when its calculation converged', async () => {
  const { c, out, r } = await solve(byName('does not settle').state);
  assert.equal(out.found, true);
  assert.equal(r.converged, true);
  // the next smaller candidate shows enough margin but its iteration does not settle
  const Ns = candidateCounts(c);
  const below = ratePoint(c, buildProblem(c), Ns[Ns.indexOf(out.N) - 1]);
  assert.equal(below.ok, false);
  // whatever designPlates returns as found is converged and meets the margin
  const d = designPlates(c);
  assert.ok(d.result.converged && d.result.margin >= c.margin - 1e-9);
});

test('a saved form with unknown choices is repaired instead of crashing', async () => {
  const known = knownOptions(base);
  const s = defaultState(base.plateRecords);
  s.cases.evaporator.liq.flowUnit = '';
  s.cases.evaporator.liq.given = 'nonsense';
  s.cases.evaporator.liq.fluid = 'unobtainium';
  s.cases.evaporator.ref.fluid = 'R999';
  s.cases.evaporator.ref.inlet = 42;
  s.cases.evaporator.ref.outlet = null;
  s.cases.evaporator.ref.mdotUnit = {};
  s.cases.evaporator.basis = 'x';
  s.cases.evaporator.Qunit = 'MW?';
  const back = restoreState(JSON.parse(JSON.stringify(s)), base.plateRecords, known);
  const d = defaultState(base.plateRecords).cases.evaporator;
  assert.equal(back.cases.evaporator.liq.flowUnit, d.liq.flowUnit);
  assert.equal(back.cases.evaporator.liq.given, d.liq.given);
  assert.equal(back.cases.evaporator.liq.fluid, d.liq.fluid);
  assert.equal(back.cases.evaporator.ref.fluid, d.ref.fluid);
  assert.equal(back.cases.evaporator.ref.inlet, d.ref.inlet);
  assert.equal(back.cases.evaporator.ref.outlet, d.ref.outlet);
  assert.equal(back.cases.evaporator.ref.mdotUnit, d.ref.mdotUnit);
  assert.equal(back.cases.evaporator.basis, d.basis);
  assert.equal(back.cases.evaporator.Qunit, d.Qunit);
  const { r } = await solve(back);
  assert.ok(r.feasible);
});

test('absurd flows and duties are refused with a message', async () => {
  const flow = defaultState(base.plateRecords);
  Object.assign(flow, { duty: 'liquid', mode: 'performance' });
  flow.cases.liquid.cold.flow = 1e12;
  await assert.rejects(buildCase(flow, base), (e) => e instanceof SpecError && /너무 큽니다/.test(e.message));
  const duty = defaultState(base.plateRecords);
  duty.cases.evaporator.Q = 1e12;
  await assert.rejects(buildCase(duty, base), (e) => e instanceof SpecError && /너무 큽니다/.test(e.message));
});

test('a liquid cannot be specified or computed below its freezing point', async () => {
  const given = defaultState(base.plateRecords);
  Object.assign(given, { duty: 'liquid' });
  Object.assign(given.cases.liquid.hot, { Tin: 10, Tout: -3 });
  Object.assign(given.cases.liquid.cold, { fluid: 'MEG', conc: 40, Tin: -15, Tout: -8 });
  await assert.rejects(buildCase(given, base), (e) => e instanceof SpecError && /어는점/.test(e.message));

  // outlet not given but following from the heat balance: the result carries an error
  const computed = defaultState(base.plateRecords);
  Object.assign(computed, { duty: 'liquid', mode: 'rating', N: 40 });
  Object.assign(computed.cases.liquid, { Q: 60 });
  Object.assign(computed.cases.liquid.hot, { Tin: 8, given: 'flow', flow: 4 });
  Object.assign(computed.cases.liquid.cold, { fluid: 'MEG', conc: 40, Tin: -18, Tout: -10 });
  const { r, notes } = await solve(computed);
  assert.ok(r.feasible && r.hot.Tout < 273.15);
  const n = notes.find((x) => x.code === 'frozen-hot');
  assert.ok(n && n.level === 'error' && /어는점/.test(n.text));
});
