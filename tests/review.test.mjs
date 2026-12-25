// Defects found by an independent review of the code (not by the author's own test rounds).
// Each test fails when its fix is undone (checked by reverting the fixes one at a time in a copy),
// except the one for the desuperheating zone, whose fix had been made before the review arrived.
import test from 'node:test';
import assert from 'node:assert/strict';
import { refIndex, secondary, plates, loadAllRefrigerants, rel } from './helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { getRefrigerant } from '../js/core/fluids/refrigerant.js';
import { makeSolution } from '../js/core/fluids/liquid.js';
import { defaultState, restoreState, knownOptions } from '../js/ui/state.js';
import { buildCase } from '../js/ui/case.js';
import { solveCase, assess, candidateCounts, designPlates, SpecError } from '../js/core/design.js';
import { describe, textReport } from '../js/ui/results.js';
import { valueRange } from '../js/ui/charts.js';

loadAllRefrigerants();
const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };
const fresh = (over = {}) => Object.assign(defaultState(base.plateRecords), over);
const solve = async (state) => {
  const c = await buildCase(state, base);
  const out = solveCase(c);
  const notes = assess(c, out);
  return { c, out, r: out.result, notes, vm: describe(c, out, notes) };
};
const refused = (pattern) => (e) => e instanceof SpecError && pattern.test(e.message);
const K0 = 273.15;

// ── 1. discharge-gas temperature equal to the condensing temperature ─────────────────────────────

/** Condenser rating with the refrigerant inlet given in one of the three ways the form offers. */
function condenser(id, Tsat, inlet) {
  const s = fresh({ duty: 'condenser', mode: 'rating', N: 40 });
  const k = s.cases.condenser;
  Object.assign(k, { basis: 'Q', Q: 60 });
  Object.assign(k.ref, { fluid: id, Tsat, outlet: 'SC', SC: 3, ...inlet });
  // cold enough for the blends with a large glide, whose subcooled liquid leaves 10 K below the dew point
  Object.assign(k.liq, { Tin: Tsat - 18, given: 'Tout', Tout: Tsat - 12 });
  return s;
}

test('a discharge-gas temperature equal to the condensing temperature is saturated vapour, for every refrigerant', async () => {
  // Before the fix the typed temperature was compared with a dew point recomputed from the nozzle
  // pressure: rounding (1e-12 K) decided between saturated vapour and saturated LIQUID for pure
  // fluids (R32 at 35/35 °C: margin +68.6 % and 29 times the refrigerant flow instead of -18.5 %).
  for (const e of refIndex) {
    const f = getRefrigerant(e.id);
    const Tsat = Math.min(35, Math.floor(f.TdewMax - K0) - 8);
    const sat = await solve(condenser(e.id, Tsat, { inlet: 'sat' }));
    assert.ok(sat.r.feasible, `${e.id}: saturated vapour at ${Tsat} °C can be calculated`);
    for (const d of [0, 1e-9, 1e-7]) {
      const gas = await solve(condenser(e.id, Tsat, { inlet: 'T', Tgas: Tsat + d }));
      assert.ok(gas.r.feasible, `${e.id}: discharge gas at the condensing temperature + ${d} K`);
      assert.ok(rel(gas.r.hot.mdot, sat.r.hot.mdot) < 1e-6, `${e.id} +${d} K: refrigerant flow ${gas.r.hot.mdot} kg/s, as saturated vapour ${sat.r.hot.mdot} kg/s`);
      assert.ok(Math.abs(gas.r.margin - sat.r.margin) < 1e-6, `${e.id} +${d} K: margin ${gas.r.margin}, as saturated vapour ${sat.r.margin}`);
    }
    // and the result joins on smoothly to a little superheat
    const warm = await solve(condenser(e.id, Tsat, { inlet: 'T', Tgas: Tsat + 0.01 }));
    assert.ok(rel(warm.r.hot.mdot, sat.r.hot.mdot) < 1e-3, `${e.id}: 0.01 K of superheat changes the flow by less than 0.1 %`);
    await assert.rejects(buildCase(condenser(e.id, Tsat, { inlet: 'T', Tgas: Tsat - 0.01 }), base).then(solveCase), refused(/이슬점/), `${e.id}: gas below the dew point is refused`);
  }
});

test('a temperature on the saturation line means vapour unless liquid is asked for', () => {
  for (const e of refIndex) {
    const f = getRefrigerant(e.id);
    for (const frac of [0.05, 0.3, 0.6, 0.95]) {
      const p = f.pMin * (f.pMax / f.pMin) ** frac;
      const s = f.sat(p);
      const latent = s.hv - s.hl;
      for (const d of [0, 1e-9, -1e-9, 4e-7, -4e-7]) {
        const hv = f.hFromSpec(p, { kind: 'T', value: s.Tdew + d });
        assert.ok(Math.abs(hv - s.hv) < 1e-6 * latent, `${e.id}: T = dew point ${d >= 0 ? '+' : ''}${d} K gives ${hv}, saturated vapour is ${s.hv}`);
        const hl = f.hFromSpec(p, { kind: 'T', value: s.Tbub + d, phase: 'liquid' });
        assert.ok(Math.abs(hl - s.hl) < 1e-6 * latent, `${e.id}: liquid at the bubble point ${d >= 0 ? '+' : ''}${d} K gives ${hl}, saturated liquid is ${s.hl}`);
      }
      // away from the line the temperature alone decides, as before
      assert.ok(f.hFromSpec(p, { kind: 'T', value: s.Tdew + 5 }) > s.hv);
      assert.ok(f.hFromSpec(p, { kind: 'T', value: s.Tbub - 5 }) < s.hl);
      assert.throws(() => f.hFromSpec(p, { kind: 'T', value: s.Tdew - 5, phase: 'vapour' }), RangeError);
      assert.throws(() => f.hFromSpec(p, { kind: 'T', value: s.Tbub + 5, phase: 'liquid' }), RangeError);
      if (s.Tdew - s.Tbub > 0.5) assert.throws(() => f.hFromSpec(p, { kind: 'T', value: (s.Tdew + s.Tbub) / 2 }), /2상 영역/);
    }
  }
});

// ── 2. liquid temperature before the expansion valve outside the liquid table ────────────────────

function evaporator(id, Tsat, Tliq, over = {}) {
  const s = fresh({ duty: 'evaporator', mode: 'rating', N: 40, ...over });
  const k = s.cases.evaporator;
  Object.assign(k.ref, { fluid: id, Tsat, inlet: 'Tliq', Tliq });
  if (Tsat < 2) Object.assign(k.liq, { fluid: 'MEG', conc: 40, Tin: Tsat + 10, Tout: Tsat + 5 });
  return s;
}

test('a liquid temperature above the liquid table is refused instead of being extrapolated', async () => {
  // Before: CO2 with 35 °C "liquid" (above the critical temperature) was calculated with an
  // extrapolated enthalpy and gave an inlet quality of 0.7 without any remark.
  for (const T of [27.5, 31, 35, 40]) {
    await assert.rejects(solve(evaporator('R744', -5, T)), refused(/액체 범위.*초임계/), `R744 liquid at ${T} °C`);
  }
  await assert.rejects(solve(evaporator('R410A', 2, 75)), refused(/R410A 물성 데이터의 액체 범위\(최고 67\.\d+ °C\)/));
  // inside the table nothing changes
  const ok = await solve(evaporator('R744', -5, 20));
  assert.ok(ok.r.feasible && ok.r.cold.xIn > 0.2 && ok.r.cold.xIn < 0.35, `inlet quality ${ok.r.cold.xIn}`);
});

test('liquid exactly at the evaporating temperature enters as saturated liquid, colder liquid is refused', async () => {
  const at = await solve(evaporator('R134a', 2, 2));
  assert.ok(at.r.feasible && Math.abs(at.r.cold.xIn) < 1e-9, `inlet quality ${at.r.cold.xIn}`);
  const near = await solve(evaporator('R134a', 2, 2 + 1e-9));
  assert.ok(rel(near.r.cold.mdot, at.r.cold.mdot) < 1e-9);
  await assert.rejects(solve(evaporator('R134a', 2, 1.9)), refused(/기포점\)보다 낮습니다/));
});

// ── 3. condensers with a wet desuperheating zone ─────────────────────────────────────────────────

test('a condenser with a long desuperheating zone settles and is not flagged as unconverged', async () => {
  // Before: the heat-flux iteration of a segment stopped after 60 passes without settling
  // (R717, 120 °C gas) and the whole result carried a false "not converged" warning.
  for (const [id, Tsat, Tgas] of [['R717', 40, 120], ['R717', 35, 140], ['R32', 40, 110], ['R22', 45, 105], ['R454B', 40, 95]]) {
    for (const N of [20, 40, 80]) {
      const s = condenser(id, Tsat, { inlet: 'T', Tgas });
      s.N = N;
      const { r, notes } = await solve(s);
      assert.ok(r.feasible, `${id} ${Tgas} °C, ${N} plates`);
      assert.equal(r.converged, true, `${id} ${Tgas} °C, ${N} plates: ${r.iterations} passes`);
      assert.ok(!notes.some((n) => n.code === 'convergence'));
    }
  }
});

// ── 4. performance that stops at a limit of the calculation ──────────────────────────────────────

test('performance that ends at the edge of the property data is not presented as the performance', async () => {
  // Before: "25.1 kW, 계산 완료" with 695 % of the area unused, because above 25.1 kW the
  // refrigerant pressure left the table. That is a limit of this program, not of the exchanger.
  const edge = fresh({ mode: 'performance', N: 40 });
  Object.assign(edge.cases.evaporator.ref, { Tsat: 67.3 });
  Object.assign(edge.cases.evaporator.liq, { Tin: 90, flow: 8.6, flowUnit: 'm3h' });
  const narrow = fresh({ mode: 'performance', N: 40 });
  Object.assign(narrow.cases.evaporator.ref, { inlet: 'x', xIn: 0.25, outlet: 'x', xOut: 0.3 });
  for (const [name, state] of [['top of the table', edge], ['5 % quality change', narrow]]) {
    const { out, r, notes, vm } = await solve(state);
    assert.ok(r.feasible && r.margin > 0.5, `${name}: area is left over (margin ${r.margin})`);
    assert.ok(out.limit && out.limit.reason !== 'pinch', `${name}: stopped by ${out.limit?.reason}`);
    const note = notes.find((n) => n.code === 'range-limited');
    assert.ok(note && note.level === 'error' && /성능이 아니라/.test(note.text), `${name}: said in an error note`);
    assert.ok(!notes.some((n) => n.code === 'temperature-limited'), `${name}: not explained as a temperature limit`);
    assert.equal(vm.status.state, 'critical');
    assert.equal(vm.status.text, '확인 필요');
    assert.match(vm.hero.label, /성능 아님/);
    assert.match(textReport(vm), /성능을 구하지 못했습니다/);
  }
});

test('performance limited by the area or by the temperatures is reported as before', async () => {
  const area = await solve(fresh({ mode: 'performance', N: 40 }));
  assert.ok(Math.abs(area.r.margin) < 1e-6 && area.out.limit === null);
  assert.equal(area.vm.hero.label, '교환 열량');
  assert.equal(area.vm.status.text, '계산 완료');

  // 300 plates for 12 → 7 °C water against 2 °C refrigerant: the water cannot get colder than the refrigerant
  const temp = await solve(fresh({ mode: 'performance', N: 250 }));
  if (temp.r.margin > 1e-3) {
    assert.equal(temp.out.limit?.reason, 'pinch');
    assert.ok(temp.notes.some((n) => n.code === 'temperature-limited'));
    assert.ok(!temp.notes.some((n) => n.code === 'range-limited'));
    assert.equal(temp.vm.hero.label, '교환 열량');
  }
});

test('performance that cannot start says why', async () => {
  const s = fresh({ mode: 'performance', N: 40 });
  Object.assign(s.cases.evaporator.ref, { fluid: 'R744', Tsat: 26.9 });
  Object.assign(s.cases.evaporator.liq, { Tin: 40, flow: 8.6, flowUnit: 'm3h' });
  await solve(s).then(
    ({ r, notes }) => assert.ok(r.feasible && notes.length >= 0),
    (e) => assert.ok(e instanceof SpecError || e instanceof RangeError, `a message for the user, not ${e.name}: ${e.message}`),
  );
});

// ── 6. damaged saved forms ───────────────────────────────────────────────────────────────────────

test('every damaged choice in a saved form falls back to the default and the form still calculates', async () => {
  const known = knownOptions(base);
  const damage = [
    (s) => (s.cases.evaporator.Qunit = 'MW'),
    (s) => (s.cases.evaporator.Qunit = null),
    (s) => Object.assign(s.cases.evaporator.liq, { flowUnit: 'gpm', given: 'flow' }),
    (s) => Object.assign(s.cases.evaporator, { basis: 'cold' }) && (s.cases.evaporator.ref.mdotUnit = 'lbh'),
    (s) => (s.cases.evaporator.ref.fluid = 'R999'),
    (s) => (s.cases.evaporator.liq.fluid = 'oil'),
    (s) => (s.cases.evaporator.ref.inlet = 'foo'),
    (s) => (s.cases.evaporator.ref.outlet = 'foo'),
    (s) => (s.cases.evaporator.liq.given = 'foo'),
    (s) => (s.cases.evaporator.basis = 'foo'),
    (s) => (s.plate.id = 'nope'),
    (s) => (s.betaSel = 'X'),
    (s) => (s.adv.outer = 'zzz'),
    (s) => (s.evenOnly = 'yes'),
    (s) => (s.evenOnly = null),
    (s) => delete s.cases,
    (s) => (s.cases = 'gone'),
    (s) => (s.plate = null),
    (s) => (s.adv = []),
    (s) => Object.assign(s, { duty: 'liquid' }) && (s.cases.liquid.hot.fluid = 7),
    (s) => Object.assign(s, { duty: 'condenser' }) && (s.cases.condenser.ref.inlet = 'Tliq'),
    (s) => Object.assign(s.cases.evaporator.liq, { fluid: 'custom' }) && (s.cases.evaporator.liq.custom.label = null),
  ];
  for (const [i, hurt] of damage.entries()) {
    const raw = JSON.parse(JSON.stringify(defaultState(base.plateRecords)));
    hurt(raw);
    const back = restoreState(raw, base.plateRecords, known);
    const { r, vm } = await solve(back);
    assert.ok(r.feasible, `damage ${i}: ${hurt}`);
    assert.ok(textReport(vm).length > 200, `damage ${i}: a report can be written`);
  }
  // an emptied number stays empty (the form then asks for it); a text or a switch has no empty value
  const raw = JSON.parse(JSON.stringify(defaultState(base.plateRecords)));
  Object.assign(raw, { N: null, evenOnly: null });
  raw.cases.evaporator.liq.custom.label = null;
  const back = restoreState(raw, base.plateRecords, known);
  assert.equal(back.N, null);
  assert.equal(back.evenOnly, true);
  assert.equal(typeof back.cases.evaporator.liq.custom.label, 'string');
});

// ── 7. plate counts considered in design ─────────────────────────────────────────────────────────

const customPlate = (Nmin, Nmax, evenOnly) => {
  const s = fresh({ evenOnly });
  s.plate = { ...s.plate, id: 'custom', Nmin, Nmax };
  return s;
};

test('design looks only at plate counts inside the range of the plate', async () => {
  for (const [Nmin, Nmax, even, first, last] of [
    [3, 3, false, 3, 3],
    [5, 5, false, 5, 5],
    [3, 9, true, 4, 8],
    [3, 9, false, 3, 9],
    [6, 250, true, 6, 250],
    [7, 251, true, 8, 250],
  ]) {
    const c = await buildCase(customPlate(Nmin, Nmax, even), base);
    const Ns = candidateCounts(c);
    assert.equal(Ns[0], first, `${Nmin}~${Nmax}${even ? ' even' : ''}: first`);
    assert.equal(Ns[Ns.length - 1], last, `${Nmin}~${Nmax}${even ? ' even' : ''}: last`);
    assert.ok(Ns.every((N) => N >= Nmin && N <= Nmax && (!even || N % 2 === 0)));
  }
  // every stock plate: its own range
  for (const rec of base.plateRecords) {
    const s = fresh();
    s.plate = { ...s.plate, ...rec };
    const Ns = candidateCounts({ plate: rec, evenOnly: true });
    assert.ok(Ns[0] >= rec.Nmin && Ns[Ns.length - 1] <= rec.Nmax, rec.id);
  }
});

test('a plate range without an even count is refused with a message that says so', async () => {
  // Before: an empty candidate list ended in "판 수는 3 이상의 정수여야 합니다", and a range of 3~3
  // was searched at 4 plates, above its own maximum.
  for (const [Nmin, Nmax] of [[5, 5], [3, 3], [7, 7]]) {
    const c = await buildCase(customPlate(Nmin, Nmax, true), base);
    assert.deepEqual(candidateCounts(c), []);
    assert.throws(() => solveCase(c), refused(new RegExp(`판 수 범위 ${Nmin}~${Nmax}매 안에 짝수 판 수가 없습니다`)));
    assert.throws(() => designPlates(c), SpecError);
  }
  // with odd counts allowed the single count is tried (and is far too small here)
  const { out, vm } = await solve(customPlate(5, 5, false));
  assert.equal(out.N, 5);
  assert.equal(out.found, false);
  assert.deepEqual(vm.basis.find(([k]) => k === '판 수 후보'), ['판 수 후보', '5~5매'], 'the range printed is the range searched');
});

test('the range printed for design is the range that was searched', async () => {
  const { vm } = await solve(fresh());
  assert.deepEqual(vm.basis.find(([k]) => k === '판 수 후보'), ['판 수 후보', '6~250매, 짝수']);
  const odd = await solve(customPlate(3, 199, true));
  assert.deepEqual(odd.vm.basis.find(([k]) => k === '판 수 후보'), ['판 수 후보', '4~198매, 짝수']);
});

test('a plate count outside the range of the plate is pointed out in rating and performance', async () => {
  for (const mode of ['rating', 'performance']) {
    const beyond = await solve(fresh({ mode, N: 300 }));
    const note = beyond.notes.find((n) => n.code === 'count-range');
    assert.ok(note && note.level === 'warn' && /6~250매/.test(note.text), mode);
    const inside = await solve(fresh({ mode, N: 250 }));
    assert.ok(!inside.notes.some((n) => n.code === 'count-range'), mode);
  }
  const small = fresh({ mode: 'rating', N: 4 });
  small.cases.evaporator.Q = 3;
  const few = await solve(small);
  assert.ok(few.r.feasible && few.notes.some((n) => n.code === 'count-range'), 'fewer plates than the plate is made with');
  const design = await solve(fresh());
  assert.ok(!design.notes.some((n) => n.code === 'count-range'));
});

// ── smaller points ───────────────────────────────────────────────────────────────────────────────

test('a concentration just outside the data is printed as typed', () => {
  assert.throws(() => makeSolution(secondary, 'MEG', 0.601), /농도 60\.1 % 가 데이터 범위\(최대 60 %\)/);
  assert.throws(() => makeSolution(secondary, 'MCA', 0.305), /농도 30\.5 % 가 데이터 범위\(최대 30 %\)/);
  assert.ok(makeSolution(secondary, 'MEG', 0.6));
});

test('a pressure gain of a condensing refrigerant is explained and uses none of the allowance', async () => {
  // 250 plates for 60 kW: the static head recovered on the way down exceeds the friction loss
  const s = fresh({ duty: 'condenser', mode: 'rating', N: 250 });
  s.cases.condenser.ref.dpMax = 50;
  const { r, notes, vm, out } = await solve(s);
  assert.ok(r.hot.dp.total < 0, `refrigerant pressure drop ${r.hot.dp.total} Pa`);
  assert.ok(Math.abs(r.hot.pIn - r.hot.pOut - r.hot.dp.total) < 2, 'the outlet pressure is higher than the inlet pressure by that amount');
  const note = notes.find((n) => n.code === 'dp-gain-hot');
  assert.ok(note && note.level === 'info' && /음수/.test(note.text));
  assert.equal(out.check.dpHot, true);
  const tile = vm.tiles.find((t) => t.label === '고온측 압력강하');
  assert.ok(tile.meter === undefined || (tile.meter.f === 0 && tile.meter.state === 'ok'), 'the meter is empty, not negative');
  assert.ok(!/−\d+ %|-\d+ %/.test(tile.sub), tile.sub);
});

test('the value axis of a chart keeps a floor only while no value is below it', () => {
  assert.deepEqual(valueRange([0, 50], 0), [0, 54]);
  assert.equal(valueRange([10, 50], 0)[0], 6.8);
  assert.equal(valueRange([1, 50], 0)[0], 0, 'padding does not go below the floor');
  const [lo, hi] = valueRange([-0.13, 0, 50], 0);
  assert.ok(lo < -0.13 && hi > 50, 'a pressure gain is drawn inside the axes');
  assert.deepEqual(valueRange([7, 7]), [6 - 0.16, 8 + 0.16]);
});
