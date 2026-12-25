// Defects that the random-operation round and the sweep of extreme numbers found in the build that
// had passed every earlier round (docs/theory.md, 5.4). Each test fails when its fix is undone
// (checked by reverting the fixes one at a time in a copy).
import test from 'node:test';
import assert from 'node:assert/strict';
import { refIndex, secondary, plates, loadAllRefrigerants } from './helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { makeCustomLiquid } from '../js/core/fluids/liquid.js';
import { defaultState } from '../js/ui/state.js';
import { buildCase, plateDims, plateFrom } from '../js/ui/case.js';
import { solveCase, assess, scanCounts, ratePoint, SpecError } from '../js/core/design.js';
import { describe, scanSpecs, textReport } from '../js/ui/results.js';
import { valueRange, valueAxis } from '../js/ui/charts.js';
import { runExtremes, extremeStates, EXTREMES } from '../tools/stress_lib.mjs';

loadAllRefrigerants();
const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };
const fresh = (over = {}) => Object.assign(defaultState(base.plateRecords), over);
const refused = (pattern) => (e) => e instanceof SpecError && pattern.test(e.message);
const told = (pattern) => (e) => (e instanceof SpecError || e instanceof RangeError) && pattern.test(e.message);

/** The two blocks of a duty that carry an allowed pressure drop, with the side each one is. */
const limitBlocks = (s) => {
  const d = s.cases[s.duty];
  if (s.duty === 'liquid') return [[d.hot, 'hot'], [d.cold, 'cold']];
  return s.duty === 'evaporator' ? [[d.liq, 'hot'], [d.ref, 'cold']] : [[d.ref, 'hot'], [d.liq, 'cold']];
};

// ── 1. allowed pressure drop ─────────────────────────────────────────────────────────────────────

test('an allowed pressure drop is no limit (empty or 0) or a number from 0.01 to 10,000 kPa', async () => {
  // Found by the random-operation round: "1e308" typed into the field became Infinity Pa after the
  // change of unit, and the chart over the plate count was drawn with NaN coordinates.
  for (const duty of ['evaporator', 'condenser', 'liquid']) {
    for (const index of [0, 1]) {
      const build = async (v) => {
        const s = fresh({ duty });
        const [block, side] = limitBlocks(s)[index];
        block.dpMax = v;
        return (await buildCase(s, base)).dpMax[side];
      };
      for (const v of [1e308, Number.MAX_VALUE, 1e300, 1e15, 10000.01, -1]) await assert.rejects(build(v), refused(/허용 압력강하: 0 ~ 10000 범위/), `${duty} side ${index}: ${v} kPa`);
      for (const v of [5e-324, 1e-320, 1e-12, 0.009]) await assert.rejects(build(v), refused(/0\.01 kPa 이상의 값을 입력하세요\. 제한이 없으면 비워 두세요/), `${duty} side ${index}: ${v} kPa`);
      assert.equal(await build(0), null, 'zero means no limit');
      assert.equal(await build(null), null, 'an empty field means no limit');
      assert.equal(await build(0.01), 10);
      assert.equal(await build(10000), 1e7);
      assert.equal(await build(50), 50000);
    }
  }
});

// ── 2. a liquid the user describes ───────────────────────────────────────────────────────────────

/** Liquid–liquid rating with the hot side described by the user; `over` changes its properties. */
function customCase(over = {}) {
  const s = fresh({ duty: 'liquid', mode: 'rating' });
  Object.assign(s.cases.liquid.hot, { fluid: 'custom' });
  Object.assign(s.cases.liquid.hot.custom, over);
  return s;
}

test('a user-defined liquid takes only values a liquid can have', async () => {
  // Found by the sweep: a specific heat of 1e15 kJ/kgK gave "압력강하 Infinity kPa" in the notes,
  // a second viscosity of 1e-320 or 1e308 mPa·s a margin of NaN %.
  assert.ok((await buildCase(customCase(), base)).hot.fluid.props(300).cp > 0, 'the values the form starts with are accepted');
  const bad = {
    rho: [1e308, 1e15, 0.5, 1e-320, 0, -1000, null],
    cp: [1e308, 1e300, 1e15, 101, 0.001, 1e-320, 0, null],
    k: [1e308, 1e15, 1001, 1e-6, 1e-320, 0, null],
    mu1: [1e308, 1e15, 1.1e7, 1e-6, 1e-320, 0, null],
    T1: [1e308, 1e15, 1001, -201, -1e308, null],
    mu2: [1e308, 1e300, 1e15, 1.1e7, 1e-6, 1e-320, 5e-324, -1],
    T2: [1e308, 1e15, 1001, -201, -1e308],
  };
  for (const [key, values] of Object.entries(bad)) {
    for (const v of values) {
      await assert.rejects(buildCase(customCase({ [key]: v }), base), told(/사용자 정의 액체/), `${key} = ${v} is refused with a message that names the liquid`);
    }
  }
  // the second viscosity point is optional: empty or 0 means a viscosity that does not change
  for (const mu2 of [null, 0]) {
    const f = (await buildCase(customCase({ mu1: 3, T1: 20, mu2, T2: 60 }), base)).hot.fluid;
    assert.equal(f.props(280).mu, f.props(360).mu);
    assert.ok(Math.abs(f.props(300).mu / 3e-3 - 1) < 1e-12);
  }
});

test('two viscosity points that no liquid has are refused, real ones are kept', async () => {
  // 0.001 and 1e7 mPa·s one kelvin apart fit an Andrade slope of about -2e6 K: the viscosity would
  // overflow or vanish a few kelvin away and the result would be NaN.
  const liquid = (mu1, T1, mu2, T2) => makeCustomLiquid({ label: 'x', rho: 900, cp: 2000, k: 0.13, mu1, T1, mu2, T2 });
  assert.throws(() => liquid(1e-6, 293.15, 1e4, 294.15), told(/두 점도 값의 온도에 따른 변화가 비현실적으로 큽니다/));
  assert.throws(() => liquid(1e4, 293.15, 1e-6, 294.15), told(/비현실적으로 큽니다/));
  await assert.rejects(buildCase(customCase({ mu1: 0.001, T1: 20, mu2: 1e7, T2: 21 }), base), told(/비현실적으로 큽니다/));
  // glycerol (1412 mPa·s at 20 °C, 14.8 at 100 °C) and a heavy oil are far inside the limit
  for (const [mu1, T1, mu2, T2] of [[1.412, 293.15, 0.0148, 373.15], [1, 293.15, 0.05, 353.15], [0.001, 293.15, 0.00055, 323.15]]) {
    const f = liquid(mu1, T1, mu2, T2);
    // the table has a node every 10 K and is interpolated between them: within 1 % of the two points
    assert.ok(Math.abs(f.props(T1).mu / mu1 - 1) < 0.01 && Math.abs(f.props(T2).mu / mu2 - 1) < 0.01, 'the curve passes through both points');
    for (const T of [173.15, 250, 400, 600]) assert.ok(Number.isFinite(f.props(T).mu) && f.props(T).mu > 0, `viscosity at ${T} K`);
  }
  // values that are not finite never make a fluid, whoever calls
  for (const bad of [{ rho: Infinity }, { cp: NaN }, { k: Infinity }, { mu1: Infinity }, { mu1: 0 }]) {
    assert.throws(() => makeCustomLiquid({ label: 'x', rho: 900, cp: 2000, k: 0.13, mu1: 0.01, T1: 293.15, ...bad }), RangeError);
  }
  // a second point that is unusable (missing, not finite, same temperature) leaves the viscosity constant
  for (const [mu2, T2] of [[undefined, undefined], [Infinity, 350], [NaN, 350], [0.02, NaN], [0.02, 293.15]]) {
    const f = liquid(0.01, 293.15, mu2, T2);
    assert.ok(Math.abs(f.props(250).mu / 0.01 - 1) < 1e-12 && f.props(250).mu === f.props(500).mu);
  }
});

// ── 3. charts ────────────────────────────────────────────────────────────────────────────────────

test('the value axis leaves out what is not a number', () => {
  assert.deepEqual(valueRange([NaN, 3, Infinity, 5, -Infinity]), valueRange([3, 5]));
  assert.deepEqual(valueRange([]), [0, 1]);
  assert.deepEqual(valueRange([Infinity, NaN], 0), [0, 1]);
  assert.deepEqual(valueRange([NaN], 5), [5, 6]);
});

test('a reference line far from the values is named at the edge instead of stretching the axis', () => {
  const near = valueAxis([10, 20], { refs: [{ y: 25, label: 'a' }] });
  assert.equal(near.refs[0].place, 'line');
  assert.ok(near.lo < 10 && near.hi > 25, 'a line close by is inside the axis');

  const far = valueAxis([10, 20], { floor: 0, include: [0], refs: [{ y: 9000, label: 'limit' }] });
  assert.deepEqual(far.refs, [{ y: 9000, label: 'limit', place: 'above' }]);
  assert.ok(far.hi < 25 && far.lo === 0, `the axis stays with the values: ${far.lo} .. ${far.hi}`);

  const low = valueAxis([10, 20], { refs: [{ y: -500, label: 'b' }] });
  assert.equal(low.refs[0].place, 'below');
  assert.ok(low.lo > 0);

  // exactly three spreads away is still drawn as a line, a little more is not
  assert.equal(valueAxis([10, 20], { refs: [{ y: 50 }] }).refs[0].place, 'line');
  assert.equal(valueAxis([10, 20], { refs: [{ y: 50.001 }] }).refs[0].place, 'above');
  assert.equal(valueAxis([10, 20], { refs: [{ y: -20 }] }).refs[0].place, 'line');
  assert.equal(valueAxis([10, 20], { refs: [{ y: -20.001 }] }).refs[0].place, 'below');

  // nothing that is not a number survives, and the axis is always one that can be drawn
  for (const axis of [
    valueAxis([10, 20], { refs: [{ y: Infinity }, { y: NaN }, { y: -Infinity }] }),
    valueAxis([], { refs: [{ y: 5 }] }),
    valueAxis([NaN, Infinity], { include: [NaN], floor: 0, refs: [{ y: 1e308 }] }),
    valueAxis([7, 7], { refs: [{ y: 7 }] }),
    valueAxis([0, 0], { floor: 0, refs: [{ y: 1e7 }] }),
  ]) {
    assert.ok(Number.isFinite(axis.lo) && Number.isFinite(axis.hi) && axis.hi > axis.lo, `${axis.lo} .. ${axis.hi}`);
    for (const r of axis.refs) {
      assert.ok(Number.isFinite(r.y));
      if (r.place === 'line') assert.ok(r.y >= axis.lo && r.y <= axis.hi);
    }
  }
  assert.equal(valueAxis([10, 20], { refs: [{ y: Infinity }, { y: NaN }] }).refs.length, 0);
});

/** The charts over the plate count for a form state, the way the page builds them. */
async function scanOf(state) {
  const c = await buildCase(state, base);
  const out = solveCase(c);
  const points = scanCounts(c, out.N).map((N) => ratePoint(c, out.prob, N));
  const spec = scanSpecs(c, out, points);
  const axis = (s) => valueAxis(s.series.flatMap((x) => x.points.filter(Boolean).map((p) => p[1])), { include: s.y.include, floor: s.y.floor, refs: s.hRefs });
  const top = (s) => Math.max(...s.series.flatMap((x) => x.points.filter(Boolean).map((p) => p[1])));
  return { c, out, spec, dp: axis(spec.dp), margin: axis(spec.margin), dpTop: top(spec.dp) };
}

test('a large allowed pressure drop does not flatten the pressure-drop chart over the plate count', async () => {
  const s = fresh();
  s.cases.evaporator.liq.dpMax = 9000;
  s.cases.evaporator.ref.dpMax = 10000;
  const { spec, dp, dpTop } = await scanOf(s);
  assert.deepEqual(spec.dp.hRefs.map((r) => r.label), ['고온측 허용 9,000 kPa', '저온측 허용 10,000 kPa']);
  assert.deepEqual(dp.refs.map((r) => r.place), ['above', 'above']);
  assert.ok(dp.hi < 1.2 * dpTop, `the axis ends at ${dp.hi} kPa for curves up to ${dpTop} kPa`);
  assert.equal(dp.lo, 0);

  // the limits of the example stay lines inside the axis, and equal limits share one line
  const usual = await scanOf(fresh());
  assert.ok(usual.dp.refs.length >= 1 && usual.dp.refs.every((r) => r.place === 'line'));
  assert.ok(usual.margin.refs.length === 1 && usual.margin.refs[0].place === 'line');
  const same = fresh();
  same.cases.evaporator.liq.dpMax = 60;
  same.cases.evaporator.ref.dpMax = 60;
  assert.deepEqual((await scanOf(same)).spec.dp.hRefs.map((r) => r.label), ['허용 60 kPa']);
  // no limit at all: no reference line
  const none = fresh();
  none.cases.evaporator.liq.dpMax = null;
  none.cases.evaporator.ref.dpMax = 0;
  assert.deepEqual((await scanOf(none)).spec.dp.hRefs, []);
});

test('an allowed pressure drop is shown with the decimals it was typed with', async () => {
  // 0.5 kPa used to be printed as "허용 1 kPa의 … %", with the percentage taken of 0.5 kPa
  const s = fresh({ mode: 'rating', N: 40 });
  s.cases.evaporator.liq.dpMax = 0.5;
  s.cases.evaporator.ref.dpMax = 12.25;
  const c = await buildCase(s, base);
  const out = solveCase(c);
  const notes = assess(c, out);
  const vm = describe(c, out, notes);
  const hot = vm.tiles.find((t) => t.label === '고온측 압력강하');
  const cold = vm.tiles.find((t) => t.label === '저온측 압력강하');
  assert.match(hot.sub, /^허용 0\.5 kPa의 /);
  assert.match(cold.sub, /^허용 12\.25 kPa의 /);
  const text = textReport(vm);
  assert.ok(/0\.5 kPa/.test(text) && /12\.25 kPa/.test(text), 'the limits are in the text report as typed');
  const spec = scanSpecs(c, out, [ratePoint(c, out.prob, out.N)]);
  assert.deepEqual(spec.dp.hRefs.map((r) => r.label), ['고온측 허용 0.5 kPa', '저온측 허용 12.25 kPa']);
  // whole numbers stay whole
  const whole = fresh({ mode: 'rating', N: 40 });
  const vm2 = await buildCase(whole, base).then((k) => {
    const o = solveCase(k);
    return describe(k, o, assess(k, o));
  });
  assert.match(vm2.tiles.find((t) => t.label === '고온측 압력강하').sub, /^허용 50 kPa의 /);
});

// ── 4. plate summary of the form ─────────────────────────────────────────────────────────────────

test('the plate summary of the form uses the dimension checks of the calculation', () => {
  // The summary used to compute from whatever was typed: a width of 1e308 mm gave an area of some
  // three hundred digits, which pushed the page sideways.
  const p = defaultState(base.plateRecords).plate;
  const dims = plateDims(p);
  assert.deepEqual(Object.keys(dims), ['id', 'name', 'W', 'Lp', 'Lht', 'Dport', 'b', 'pitch', 't', 'kPlate', 'areaPerPlate']);
  assert.deepEqual({ ...dims, Nmin: 6, Nmax: 250, pMax: null }, plateFrom(p), 'plateFrom() is the dimensions plus the count range and the design pressure');
  for (const [key, v] of [['W', 1e308], ['W', 2001], ['Lp', 1e308], ['area', 40], ['area', 1e308], ['b', 1e-320], ['pitch', 1e15], ['Dport', 0]]) {
    assert.throws(() => plateDims({ ...p, [key]: v }), SpecError, `${key} = ${v}`);
  }
  // a count range that is missing concerns the calculation, not the drawing of the plate
  assert.ok(plateDims({ ...p, Nmin: null, Nmax: null }));
  assert.throws(() => plateFrom({ ...p, Nmin: null }), refused(/최소 판 수 값을 입력하세요/));
});

// ── 5. every number field with the largest and smallest numbers ──────────────────────────────────

test('the sweep of extreme numbers reaches every number field of the form', () => {
  const seen = new Set();
  let n = 0;
  for (const { label } of extremeStates(base, { values: [1] })) {
    n++;
    seen.add(label.split(' ')[1]);
  }
  assert.ok(n > 900, `${n} field instances`);
  for (const field of ['liq.dpMax', 'ref.dpMax', 'hot.dpMax', 'cold.dpMax', 'hot.custom.cp', 'hot.custom.mu2', 'liq.custom.T2', 'plate.W', 'plate.area', 'adv.hHot', 'adv.xDryout', 'beta', 'N', 'margin', 'ref.Tsat', 'ref.mdot', 'liq.flow', 'Q']) {
    assert.ok(seen.has(field), `${field} is swept (${[...seen].slice(0, 12).join(', ')} …)`);
  }
  assert.ok(EXTREMES.includes(1e308) && EXTREMES.includes(5e-324) && EXTREMES.includes(1e-320) && EXTREMES.includes(1e15));
});

test('no field of the form lets a number through that breaks the result (rating, four extremes)', async () => {
  // The whole sweep (12 values, three modes: node tools/stress.mjs --extremes) takes minutes; this is
  // the slice of it that covers every defect it found: overflow after a change of unit (1e308), a
  // value that is finite but absurd (1e15), a denormal (1e-320) and a flow of 1e-6 kg/h.
  const res = await runExtremes(base, { values: [1e308, 1e15, 1e-6, 1e-320], modes: ['rating'] });
  assert.deepEqual(res.fails.map((f) => `${f.label}: ${f.failures[0]}`), []);
  assert.equal(res.tally.ok + res.tally.infeasible + res.tally.rejected, res.runs);
  assert.ok(res.tally.rejected > res.runs * 0.5 && res.tally.ok > 100, JSON.stringify(res.tally));
});
