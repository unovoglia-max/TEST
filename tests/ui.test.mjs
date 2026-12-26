// The glue between the form and the calculation: state -> case -> result -> view model.
// (The DOM code itself is checked in a browser; these parts are plain functions.)
import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { refIndex, secondary, plates, loadAllRefrigerants, rel } from './helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { defaultState, restoreState, getPath, setPath, plateStateFromRecord } from '../js/ui/state.js';
import { buildCase, liquidFrom } from '../js/ui/case.js';
import { solveCase, assess, scanCounts, ratePoint, designRow, bestRow, angleRow, sweepAngles, fewestPlates, SpecError } from '../js/core/design.js';
import { describe, textReport, tqSpec, angleName, angleFinding, angleSpecs, angleTable, angleKey, VERDICTS, BEST } from '../js/ui/results.js';
import { niceTicks, wholeTicks, valueAxis } from '../js/ui/charts.js';
import { flowToKgs, kgsToFlow, capacityToW, roundSig, fx, sig, signed, convertKept, CAPACITY_UNITS } from '../js/ui/units.js';

loadAllRefrigerants();
const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };
const fresh = (edit) => {
  const s = defaultState(base.plateRecords);
  edit?.(s);
  return s;
};

async function run(state) {
  const c = await buildCase(state, base);
  const out = solveCase(c);
  const notes = assess(c, out);
  const vm = describe(c, out, notes);
  return { c, out, notes, vm };
}

test('every duty and mode opens with a feasible worked example', async () => {
  for (const duty of ['evaporator', 'condenser', 'liquid']) {
    for (const mode of ['design', 'rating', 'performance']) {
      const { c, out, vm } = await run(fresh((s) => Object.assign(s, { duty, mode })));
      const r = out.result;
      assert.ok(r.feasible, `${duty}/${mode}: ${r.message}`);
      assert.equal(vm.feasible, true);
      assert.equal(vm.tiles.length, 8, 'the tile grid is laid out for eight tiles');
      assert.ok(vm.streams.length > 15);
      assert.ok(vm.zones.length >= 1);
      assert.ok(Math.abs(vm.zones.reduce((a, z) => a + z.Qf, 0) - 1) < 1e-6, 'zone duties add up');
      assert.ok(Math.abs(vm.zones.reduce((a, z) => a + z.Af, 0) - 1) < 1e-6, 'zone areas add up');
      if (mode === 'design') assert.ok(out.found, `${duty}: design finds a plate count`);
      // the sheet records what it was calculated from
      const basis = Object.fromEntries(vm.basis);
      assert.equal(basis['판형'], 'G3-530');
      assert.equal(basis['유로 폭 W'], '236 mm');
      assert.equal(basis['판 수 · 유효 판'], `${out.N}매 · ${out.N - 2}매`);
      assert.equal('요구 여유율' in basis, mode !== 'performance');
      const text = textReport(vm);
      assert.match(text, /BPHE 설계 계산서/);
      assert.match(text, /\[계산 기준\]/);
      assert.ok(!text.includes('undefined') && !text.includes('NaN'), `${duty}/${mode}: report has no blanks`);
      const spec = tqSpec(c, r);
      assert.equal(spec.xs.length, r.profile.s.length);
      assert.ok(spec.series.every((s) => s.points.length === spec.xs.length));
      assert.ok(spec.pinch.y1 > spec.pinch.y0);
      assert.ok(spec.tooltip(0).rows.length >= 3);
    }
  }
});

test('the three ways of fixing the duty agree for the worked examples', async () => {
  for (const duty of ['evaporator', 'condenser', 'liquid']) {
    const q = [];
    for (const basis of ['Q', 'hot', 'cold']) {
      const { out } = await run(fresh((s) => Object.assign(s, { duty, mode: 'rating' }, (s.cases[duty].basis = basis) && {})));
      assert.ok(out.result.feasible, `${duty}/${basis}: ${out.result.message}`);
      q.push(out.result.Q);
    }
    // the example flows are rounded, so the three duties agree only to a few percent
    assert.ok(rel(q[1], q[0]) < 0.04, `${duty}: flow-and-temperature duty ${q[1]} vs ${q[0]}`);
    assert.ok(rel(q[2], q[0]) < 0.04, `${duty}: other-side duty ${q[2]} vs ${q[0]}`);
  }
});

test('display units are converted to SI', async () => {
  const s = fresh((st) => {
    st.cases.evaporator.Q = 14.2;
    st.cases.evaporator.Qunit = 'RT';
    st.cases.evaporator.liq.dpMax = 35;
    st.cases.evaporator.liq.foul = 0.00005;
    st.margin = 15;
  });
  const c = await buildCase(s, base);
  assert.ok(rel(c.Q, 14.2 * 3516.853) < 1e-12);
  assert.equal(c.dpMax.hot, 35000);
  assert.equal(c.dpMax.cold, null);
  assert.equal(c.fouling.hot, 0.00005);
  assert.ok(Math.abs(c.margin - 0.15) < 1e-12);
  assert.ok(rel(c.plate.W, 0.236) < 1e-12);
  assert.ok(rel(c.hot.Tin, 285.15) < 1e-12);
  assert.ok(rel(c.cold.Tsat, 275.15) < 1e-12);

  // volume flow uses the density at the inlet temperature
  const p = fresh((st) => Object.assign(st, { mode: 'performance' }));
  const cp = await buildCase(p, base);
  const rho = liquidFrom(p.cases.evaporator.liq, secondary).props(285.15).rho;
  assert.ok(rel(cp.hot.mdot, (8.6 / 3600) * rho) < 1e-12);
  assert.equal(cp.Q, null);
  assert.equal(cp.cold.mdot, null);

  assert.ok(rel(kgsToFlow(flowToKgs(8.6, 'm3h', 998), 'lmin', 998), 8.6 * 1000 / 60) < 1e-12);
  assert.ok(rel(flowToKgs(3600, 'kgh', 1), 1) < 1e-12);
  assert.equal(capacityToW(1, 'kcalh'), 1.163);
  assert.equal(roundSig(123.456, 4), 123.5);
  assert.equal(fx(-1234.5, 1), '−1,234.5');
  assert.equal(sig(0.012345, 3), '0.0123');
  assert.equal(signed(3.14159, 1), '+3.1');
});

test('missing or impossible inputs are reported in words', async () => {
  await assert.rejects(buildCase(fresh((s) => (s.cases.evaporator.liq.Tin = null)), base), (e) => e instanceof SpecError && /입구 온도/.test(e.message));
  await assert.rejects(buildCase(fresh((s) => (s.plate.b = 0.1)), base), (e) => e instanceof SpecError && /프레스 깊이/.test(e.message));
  await assert.rejects(buildCase(fresh((s) => (s.beta = 89)), base), (e) => e instanceof SpecError && /쉐브론/.test(e.message));
  await assert.rejects(
    buildCase(fresh((s) => Object.assign(s.cases.evaporator.ref, { outlet: 'x', xOut: 0.2 })), base),
    (e) => e instanceof SpecError && /건도/.test(e.message),
  );
  // water below its freezing point
  await assert.rejects(buildCase(fresh((s) => (s.cases.evaporator.liq.Tin = -5)), base), (e) => e instanceof SpecError && /어는점/.test(e.message));
  // a temperature cross is a calculation result, not an exception
  const { out, vm } = await run(fresh((s) => (s.cases.evaporator.ref.Tsat = 9)));
  assert.equal(out.result.feasible, false);
  assert.equal(vm.status.state, 'critical');
  assert.ok(vm.hero.sub.length > 10);
  assert.match(textReport(vm), /계산 불가/);
});

test('brines, glycol and a user-defined liquid can be used on the liquid side', async () => {
  const glycol = await run(
    fresh((s) => {
      Object.assign(s.cases.evaporator.liq, { fluid: 'MEG', conc: 30, Tin: 0, Tout: -5 });
      s.cases.evaporator.ref.Tsat = -10;
    }),
  );
  assert.ok(glycol.out.result.feasible, glycol.out.result.message);
  assert.match(glycol.c.hot.fluid.label, /에틸렌글리콜/);
  assert.ok(glycol.c.hot.fluid.Tfreeze < 263);

  const oil = await run(
    fresh((s) => {
      s.duty = 'liquid';
      Object.assign(s.cases.liquid.hot, { fluid: 'custom', Tin: 80, Tout: 60 });
    }),
  );
  assert.ok(oil.out.result.feasible, oil.out.result.message);
  assert.equal(oil.c.hot.fluid.label, '열매체유');
  // the more viscous side has the lower film coefficient
  assert.ok(oil.out.result.hot.hAvg < oil.out.result.cold.hAvg);
});

test('a design sized by a pressure-drop limit says so', async () => {
  // the liquid example is limited by the hot-side 50 kPa allowance, which leaves a large area margin
  const { out, notes, vm } = await run(fresh((s) => (s.duty = 'liquid')));
  assert.ok(out.found);
  assert.ok(out.result.margin > 0.3);
  assert.ok(notes.some((n) => n.code === 'dp-governed'));
  assert.equal(vm.status.state, 'good', 'an explanatory note is not a warning');
  // without the allowance the area requirement decides and the note goes
  const free = await run(
    fresh((s) => {
      s.duty = 'liquid';
      s.cases.liquid.hot.dpMax = null;
      s.cases.liquid.cold.dpMax = null;
    }),
  );
  assert.ok(free.out.N < out.N);
  assert.ok(!free.notes.some((n) => n.code === 'dp-governed'));
});

test('the plate-count scan and the plate comparison run from a form case', async () => {
  const { c, out } = await run(fresh());
  const Ns = scanCounts(c, out.N);
  assert.ok(Ns.includes(out.N));
  assert.ok(Ns.length >= 8 && Ns.length <= 37);
  const pts = Ns.map((N) => ratePoint(c, out.prob, N));
  const feasible = pts.filter((p) => p.feasible);
  assert.ok(feasible.length >= 6);
  // more plates: more margin, less pressure drop
  for (let i = 1; i < feasible.length; i++) {
    assert.ok(feasible[i].margin > feasible[i - 1].margin - 1e-6);
    assert.ok(feasible[i].dpHot < feasible[i - 1].dpHot + 1e-6);
  }
  const rows = base.plates.map((p) => designRow(c, p));
  const best = bestRow(rows);
  assert.ok(best && best.found);
  assert.ok(rows.filter((r) => r.found).every((r) => r.area >= best.area - 1e-9));
  const current = rows.find((r) => r.plate.id === c.plate.id);
  assert.equal(current.N, out.N);
});

test('the chevron-angle comparison of the worked examples: rows, finding and charts', async () => {
  const BAD = /NaN|undefined|Infinity|∞|\[object|null/;
  const expected = {
    'evaporator/design': '현재 각 H 65°에서 판 수가 가장 적습니다(36매).',
    'condenser/design': '현재 각 H 65°에서 판 수가 가장 적습니다(74매).',
    'liquid/design': '판 수가 가장 적은 각은 45°~50°(10매)입니다. 현재 각 H 65°(14매)보다 4매 적습니다.',
    'evaporator/rating': '40매로 요구 조건을 만족하는 각은 60°, H 65°입니다.',
    'condenser/rating': '40매로는 비교한 각 가운데 요구 조건을 만족하는 것이 없습니다.',
    'liquid/rating': '40매로 비교한 모든 각이 요구 조건을 만족합니다.',
  };
  for (const duty of ['evaporator', 'condenser', 'liquid']) {
    for (const mode of ['design', 'rating']) {
      const tag = `${duty}/${mode}`;
      const { c, out } = await run(fresh((s) => Object.assign(s, { duty, mode })));
      const rows = sweepAngles(c.beta).map((b) => angleRow(c, b, out.prob));
      assert.equal(rows.length, 9, tag);
      const own = rows.find((r) => r.beta === c.beta);
      assert.equal(own.N, out.N, tag);
      assert.equal(own.margin, out.result.margin, tag);
      assert.equal(angleFinding(c, rows), expected[tag], tag);

      const spec = angleSpecs(c, rows);
      assert.deepEqual(Object.keys(spec), ['main', 'dp']);
      for (const [name, sp] of Object.entries(spec)) {
        assert.deepEqual(sp.xs, rows.map((r) => r.beta), `${tag} ${name}`);
        assert.ok(sp.series.every((sr) => sr.points.length === rows.length));
        const ys = sp.series.flatMap((sr) => sr.points.filter(Boolean).map((p) => p[1]));
        assert.ok(ys.every(Number.isFinite));
        const axis = valueAxis(ys, { include: sp.y.include, floor: sp.y.floor, refs: sp.hRefs });
        assert.ok(axis.hi > axis.lo && (!ys.length || (axis.lo <= Math.min(...ys) && axis.hi >= Math.max(...ys))), `${tag} ${name}: axis`);
        for (let i = 0; i < rows.length; i++) {
          const tip = sp.tooltip(i);
          assert.ok(tip.title.includes(angleName(rows[i].beta)));
          assert.ok(!BAD.test(JSON.stringify(tip)), `${tag} ${name}: tooltip ${i}`);
        }
        assert.ok(!BAD.test(JSON.stringify(sp.hRefs ?? [])));
        // the example angle is H 65°, at the right end: a chart with reference lines names them at the left
        if (sp.hRefs) assert.equal(sp.refSide, 'left', `${tag} ${name}`);
        else assert.ok(name === 'main' && mode === 'design' && !('refSide' in sp), `${tag} ${name}: only the plate-count chart has no reference line`);
      }
      // a design plots the angles that have a solution, a rating every angle that could be calculated
      const plotted = rows.filter((r) => (mode === 'design' ? r.found : r.feasible)).length;
      assert.equal(spec.main.series[0].points.filter(Boolean).length, plotted, tag);
      assert.equal(spec.dp.series[0].points.filter(Boolean).length, plotted, tag);
      if (mode === 'design') {
        assert.equal(spec.main.y.whole, true, 'plate counts are whole numbers');
        assert.deepEqual(spec.main.series[0].points.filter(Boolean).map((p) => p[1]), rows.filter((r) => r.found).map((r) => r.N));
        assert.equal(spec.main.marks[0].label, `현재 ${out.N}매`);
      } else {
        assert.equal(spec.main.hRefs[0].y, c.margin * 100);
        assert.equal(spec.main.marks.length, own.feasible ? 1 : 0);
      }
      assert.equal(spec.dp.marks.length, (mode === 'design' ? own.found : own.feasible) ? 2 : 0);
    }
  }
});

test('the finding of an angle comparison names the angles in words', () => {
  assert.deepEqual([65, 47.5, 30, 40, 52.25].map(angleName), ['H 65°', 'M 47.5°', 'L 30°', '40°', '52.25°']);
  const row = (beta, N, found = true) => ({ beta, N, found, feasible: true, margin: 0.2, area: 1, dpHot: 1e3, dpCold: 1e3, U: 1000, limiting: found ? null : 'thermal' });
  const design = (beta) => ({ mode: 'design', beta, N: 40, margin: 0.1, dpMax: {} });
  const rating = (beta) => ({ mode: 'rating', beta, N: 24, margin: 0.1, dpMax: {} });
  const angles = [30, 35, 40, 45, 47.5, 50, 55, 60, 65];
  const rows = (Ns, miss = []) => angles.map((b, i) => row(b, Ns[i], !miss.includes(b)));

  // design
  assert.equal(angleFinding(design(65), rows([20, 18, 16, 14, 14, 12, 12, 10, 10])), '판 수가 가장 적은 각은 현재 각 H 65°를 포함한 60°, H 65°입니다(10매).');
  assert.equal(angleFinding(design(65), rows([20, 18, 16, 14, 14, 12, 12, 12, 10])), '현재 각 H 65°에서 판 수가 가장 적습니다(10매).');
  assert.equal(angleFinding(design(30), rows([10, 10, 10, 12, 12, 12, 14, 14, 16])), '판 수가 가장 적은 각은 현재 각 L 30°를 포함한 L 30°~40°입니다(10매).');
  assert.equal(angleFinding(design(65), rows([12, 10, 10, 10, 12, 10, 12, 14, 16])), '판 수가 가장 적은 각은 35°~45°, 50°(10매)입니다. 현재 각 H 65°(16매)보다 6매 적습니다.');
  assert.equal(angleFinding(design(65), rows(Array(9).fill(8))), '비교한 모든 각에서 판 수가 8매로 같습니다.');
  assert.equal(angleFinding(design(65), rows([10, 10, 12, 12, 14, 14, 16, 16, 140], [65])), '현재 각 H 65°로는 요구 조건을 만족하지 못하지만 L 30°, 35°로는 10매로 만족합니다.');
  assert.equal(angleFinding(design(65), rows(Array(9).fill(140), angles)), '비교한 각 가운데 요구 조건을 만족하는 것이 없습니다.');
  // an angle typed in is one more row
  const custom = [...rows([20, 18, 16, 14, 14, 12, 12, 10, 10]), row(42, 14)].sort((a, b) => a.beta - b.beta);
  assert.equal(angleFinding(design(42), custom), '판 수가 가장 적은 각은 60°, H 65°(10매)입니다. 현재 각 42°(14매)보다 4매 적습니다.');

  // rating: one plate count, so the angles either meet the case or not
  const all = rows(Array(9).fill(24));
  assert.equal(angleFinding(rating(65), all), '24매로 비교한 모든 각이 요구 조건을 만족합니다.');
  assert.equal(angleFinding(rating(65), rows(Array(9).fill(24), [30, 35, 40])), '24매로 요구 조건을 만족하는 각은 45°~H 65°입니다.');
  assert.equal(angleFinding(rating(30), rows(Array(9).fill(24), [30, 35, 40])), '24매로 요구 조건을 만족하는 각은 45°~H 65°입니다. 현재 각 L 30°는 만족하지 못합니다.');
  assert.equal(angleFinding(rating(65), rows(Array(9).fill(24), [30, 35, 65])), '24매로 요구 조건을 만족하는 각은 40°~60°입니다. 현재 각 H 65°는 만족하지 못합니다.');
  assert.equal(angleFinding(rating(65), rows(Array(9).fill(24), angles)), '24매로는 비교한 각 가운데 요구 조건을 만족하는 것이 없습니다.');
  assert.deepEqual(fewestPlates(all), all, 'in a rating every angle that meets the case has the same plate count');

  // a range is named only where the angles in it lie as close as those of the comparison: an angle typed in far outside stands by itself
  const upper = (extra) => [...rows(Array(9).fill(24), [30, 35, 40, 45, 47.5, 50, 55]), row(extra, 24)];
  assert.equal(angleFinding(rating(80), upper(80)), '24매로 요구 조건을 만족하는 각은 60°, H 65°, 80°입니다.');
  assert.equal(angleFinding(rating(70), upper(70)), '24매로 요구 조건을 만족하는 각은 60°~70°입니다.');
  assert.equal(angleFinding(rating(70.5), upper(70.5)), '24매로 요구 조건을 만족하는 각은 60°, H 65°, 70.5°입니다.');
  const lower = [row(20, 24), ...rows(Array(9).fill(24), [45, 47.5, 50, 55, 60, 65])];
  assert.equal(angleFinding(rating(20), lower), '24매로 요구 조건을 만족하는 각은 20°, L 30°~40°입니다.');
  const between = [...rows(Array(9).fill(24), [30, 35, 55, 60, 65]), row(46, 24)].sort((a, b) => a.beta - b.beta);
  assert.equal(angleFinding(rating(46), between), '24매로 요구 조건을 만족하는 각은 40°~50°입니다.');
  const far = [...rows([20, 18, 16, 14, 14, 12, 10, 10, 10]), row(80, 10)];
  assert.equal(angleFinding(design(80), far), '판 수가 가장 적은 각은 현재 각 80°를 포함한 55°~H 65°, 80°입니다(10매).');
  // a rating whose own angle did not converge is not said to fail the case
  const stuck = rows(Array(9).fill(24), [65]);
  stuck[8].limiting = 'convergence';
  assert.equal(angleFinding(rating(65), stuck), '24매로 요구 조건을 만족하는 각은 L 30°~60°입니다. 현재 각 H 65°는 반복 계산이 수렴하지 않아 판정하지 못했습니다.');

  // the reference lines of the charts are named away from the marked angle
  assert.equal(angleSpecs(rating(30), all).main.refSide, 'right');
  assert.equal(angleSpecs(rating(47.5), all).dp.refSide, 'right');
  assert.equal(angleSpecs(rating(50), all).dp.refSide, 'left');
  // a row that could not be calculated is a gap in the charts and says why in its tooltip
  const gap = [...all];
  gap[0] = { beta: 30, found: false, N: 24, limiting: 'pinch', feasible: false, margin: null, area: null, dpHot: null, dpCold: null, U: null, message: 'x' };
  const spec = angleSpecs(rating(65), gap);
  assert.equal(spec.main.series[0].points[0], null);
  assert.deepEqual(spec.dp.tooltip(0), { title: 'L 30°', rows: [{ value: '계산 불가', name: '온도 조건 불가' }] });
  // nothing to plot: the charts say so instead
  const none = angleSpecs(design(65), rows(Array(9).fill(140), angles));
  assert.ok(none.main.series[0].points.every((p) => p === null) && none.main.empty.length > 5 && none.dp.empty === none.main.empty);
});

test('the table of an angle comparison: cells, marks and verdicts, written out', () => {
  const row = (beta, over = {}) => ({ beta, N: 20, found: true, feasible: true, margin: 0.123, area: 2.346, dpHot: 12340, dpCold: 5670, U: 2345.6, limiting: null, ...over });
  const rows = [
    row(30, { N: 24, found: false, limiting: 'thermal', margin: -0.05 }),
    row(47.5, { N: 18 }),
    row(52, { N: 18, margin: 0.2 }),
    row(60, { found: false, limiting: 'pressure-drop' }),
    row(65, { found: false, feasible: false, N: null, limiting: 'pinch' }),
  ];
  const numbers = ['12.3', '5.7', '2,346'];
  const design = angleTable({ mode: 'design', beta: 52 }, rows);
  assert.deepEqual(design.head, ['쉐브론 각', '판 수', '전열면적 m²', '여유율 %', '고온측 kPa', '저온측 kPa', 'U W/m²K', '판정']);
  assert.deepEqual(design.rows, [
    { key: '30', name: 'L 30°', current: false, dim: true, cells: ['24', '2.35', '−5.0', ...numbers], verdict: '면적 부족', best: false },
    { key: '47.5', name: 'M 47.5°', current: false, dim: false, cells: ['18', '2.35', '+12.3', ...numbers], verdict: '최소 판 수', best: true },
    { key: '52', name: '52°', current: true, dim: false, cells: ['18', '2.35', '+20.0', ...numbers], verdict: '최소 판 수', best: true },
    { key: '60', name: '60°', current: false, dim: true, cells: ['20', '2.35', '+12.3', ...numbers], verdict: '압력강하 초과', best: false },
    { key: '65', name: 'H 65°', current: false, dim: true, cells: Array(6).fill('–'), verdict: '온도 조건 불가', best: false },
  ]);
  // while angles are still being calculated no row is called the best
  assert.deepEqual(angleTable({ mode: 'design', beta: 52 }, rows.slice(0, 3), 2).rows.map((r) => [r.verdict, r.best]), [['면적 부족', false], ['가능', false], ['가능', false]]);
  // a rating has no plate count and no area of its own, and an angle either meets the case or says why not
  const rating = angleTable({ mode: 'rating', beta: 47.5, N: 20 }, rows);
  assert.deepEqual(rating.head, ['쉐브론 각', '여유율 %', '고온측 kPa', '저온측 kPa', 'U W/m²K', '판정']);
  assert.deepEqual(rating.rows.map((r) => [r.key, r.current, r.dim, r.cells[0], r.verdict, r.best]), [
    ['30', false, true, '−5.0', '면적 부족', false],
    ['47.5', true, false, '+12.3', '충족', false],
    ['52', false, false, '+20.0', '충족', false],
    ['60', false, true, '+12.3', '압력강하 초과', false],
    ['65', false, true, '–', '온도 조건 불가', false],
  ]);
  assert.ok(rating.rows.every((r) => r.cells.length === 4));
  // the key of a row is the angle as the page stores it
  assert.deepEqual([30, 47.5, 52.25, 65].map(angleKey), ['30', '47.5', '52.25', '65']);
});

test('the last column of a comparison keeps room for everything a row can say there', () => {
  // the list the column is sized by has every label of the angle table, also for a limit it does not know
  const row = (over) => ({ beta: 45, N: 20, found: true, feasible: true, margin: 0.1, area: 2, dpHot: 1e4, dpCold: 1e4, U: 2000, limiting: null, ...over });
  const limits = ['thermal', 'pressure-drop', 'convergence', 'pinch', 'pressure', 'range', 'spec', 'something new'];
  const said = new Set(['계산 중']);
  const bold = new Set();
  for (const mode of ['design', 'rating']) {
    for (const rows of [[row({}), ...limits.map((limiting) => row({ found: false, limiting }))], [row({}), row({ beta: 50, N: 18 }), row({ beta: 55, N: 18 })]]) {
      for (const r of angleTable({ mode, beta: 45 }, rows).rows) {
        said.add(r.verdict);
        if (r.best) bold.add(r.verdict);
      }
    }
    for (const r of angleTable({ mode, beta: 45 }, [row({})], 3).rows) said.add(r.verdict);
  }
  assert.ok(said.size >= 12, [...said].join(', '));
  for (const label of said) assert.ok(VERDICTS.includes(label), `${label} is not in the list`);
  assert.equal(new Set(VERDICTS).size, VERDICTS.length);
  // the labels that can be set in bold (the mark of the best row) are listed apart, for the room they need in bold
  assert.deepEqual([...bold], ['최소 판 수']);
  assert.deepEqual(BEST, ['최소 판 수', '최소 면적']);
  for (const label of BEST) assert.ok(VERDICTS.includes(label), label);
  // no row writes a label of its own beside the list (both tables take theirs from it) ...
  const source = readFileSync(new URL('../js/ui/results.js', import.meta.url), 'utf8');
  const lines = source.split('\n').filter((l) => /^\s*verdict: /.test(l));
  assert.equal(lines.length, 2);
  for (const l of lines) assert.ok(!/'[^']*[가-힣][^']*'/.test(l), l.trim());
  // ... no mark is bold unless its label is one of those listed for it ...
  assert.match(source, /verdict\.classList\.toggle\('best', !!row\.best && BEST\.includes\(row\.verdict\)\);/);
  assert.equal(source.split("classList.toggle('best'").length, 2);
  assert.equal(source.split("'tag best'").length + source.split('"tag best"').length, 2);
  // ... the heading cell of the column carries both lists, and the stylesheet lays them out unseen
  assert.match(source, /lastElementChild\.dataset\.room = VERDICTS\.join\('\\n'\)/);
  assert.match(source, /lastElementChild\.dataset\.best = BEST\.join\('\\n'\)/);
  const css = readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
  // every rule of the stylesheet, also those inside @media: [selectors, declarations]
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim().replace(/\s+/g, ' '), m[2]]);
  const ruleOf = (selector) => {
    const found = rules.filter(([name]) => name === selector);
    assert.equal(found.length, 1, `${selector}: one rule`);
    return found[0][1];
  };
  // The declarations of a rule, each as "property: value", sorted. The rules below are held to exactly these:
  // one more declaration in one of them (other padding for the bold list only, say) and the boxes are no longer alike.
  const declarations = (body) =>
    body
      .split(';')
      .map((d) => d.trim().replace(/\s+/g, ' '))
      .filter(Boolean)
      .sort();
  const both = ruleOf('table.data thead th[data-room]::after, table.data thead th[data-best]::before');
  assert.deepEqual(declarations(both), ['border-width: 0 1px', 'border: solid transparent', 'display: block', 'font-family: var(--font-body)', 'font-size: 11.5px', 'font-variant-numeric: tabular-nums', 'height: 0', 'overflow: hidden', 'padding: 0 7px', 'visibility: hidden', 'white-space: pre']);
  // (the shorthand comes before the widths it would otherwise reset)
  assert.ok(both.indexOf('border: solid transparent;') < both.indexOf('border-width: 0 1px;'));
  // the weight, and nothing else, is set for each list
  assert.deepEqual(declarations(ruleOf('table.data thead th[data-room]::after')), ['content: attr(data-room)', 'font-weight: 400']);
  assert.deepEqual(declarations(ruleOf('table.data thead th[data-best]::before')), ['content: attr(data-best)', 'font-weight: 600']);
  // the box they are laid out in is that of a mark in a cell: the same font, size and figures, padding and border, and the two weights
  assert.ok(ruleOf('table.data td').includes('font-variant-numeric: tabular-nums;'));
  assert.deepEqual(declarations(ruleOf('.tag')), ['border-radius: 999px', 'border: 1px solid var(--rule-strong)', 'display: inline-block', 'font-family: var(--font-body)', 'font-size: 11.5px', 'line-height: 18px', 'padding: 0 7px', 'white-space: nowrap']);
  // the mark of the best row differs in colours and in weight only: anything else (a size, a line height, a
  // place on the line) would make its row taller or shorter than the same row while it waits
  assert.deepEqual(declarations(ruleOf('.tag.best')), ['background: var(--ink)', 'border-color: var(--ink)', 'color: var(--on-ink)', 'font-weight: 600']);
  const bodies = rules.filter(([name]) => name === 'body').map(([, body]) => body);
  assert.ok(bodies.length >= 1 && bodies[0].includes('font-family: var(--font-body);') && bodies.every((body) => !body.includes('font-weight')), 'the weight of a cell is the plain one');
  // no other rule styles a mark or one of the two lists (in one table only, say): the two boxes would no longer be alike
  const known = ['.tag', '.tag.best', 'table.data thead th[data-room]::after, table.data thead th[data-best]::before', 'table.data thead th[data-room]::after', 'table.data thead th[data-best]::before'];
  for (const [name] of rules) if (/\.tag(?![\w-])|data-(room|best)/.test(name)) assert.ok(known.includes(name), name);
  // ... nor does one reach a mark without naming it: a mark is a span, and every rule for spans is for those of another part of the page
  const spans = rules.filter(([name]) => /(^|[\s>+~,(])span(?![\w-])/.test(name)).map(([name]) => name);
  assert.ok(spans.length >= 5);
  for (const name of spans) assert.match(name, /^\.(seg|meter|share|legend-item|tooltip-row)[\s>[]/, name);
  // ... and nothing is styled from outside the stylesheet: the page has no style attribute, the scripts set none on a mark
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!/\sstyle\s*=/i.test(html), 'index.html has a style attribute');
  assert.ok(!/verdict\.style|verdict\.setAttribute\('style'/.test(source));
  // a saved sheet carries neither list
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
  assert.match(main, /querySelectorAll\('\[data-room\], \[data-best\]'\)/);
  assert.ok(main.includes("n.removeAttribute('data-room');") && main.includes("n.removeAttribute('data-best');"));
});

test('an axis that counts plates has ticks at whole numbers only', () => {
  assert.deepEqual(wholeTicks(niceTicks(25.92, 27.08, 5)), [26, 27]);
  assert.deepEqual(wholeTicks(niceTicks(9.36, 18.64, 5)), [10, 12, 14, 16, 18]);
  assert.deepEqual(wholeTicks(niceTicks(34.84, 37.16, 5)), [35, 36, 37]);
  assert.deepEqual(wholeTicks([1, 1.0000000001, 1.5, 2, 2]), [1, 2]);
  assert.deepEqual(wholeTicks([]), []);
  // any spread of plate counts leaves at least the counts themselves on the axis
  for (let lo = 3; lo <= 40; lo += 7) {
    for (const span of [0, 1, 2, 3, 5, 9, 30, 137]) {
      const [a, b] = span === 0 ? [lo - 1.16, lo + 1.16] : [lo - span * 0.08, lo + span * 1.08];
      const t = wholeTicks(niceTicks(a, b, 5));
      assert.ok(t.length >= 2 && t.every((v) => Number.isInteger(v) && v >= a && v <= b), `${lo} + ${span}: ${t}`);
    }
  }
});

test('saved state is restored key by key and bad values fall back to defaults', () => {
  const def = defaultState(base.plateRecords);
  assert.deepEqual(restoreState(null, base.plateRecords), def);
  assert.deepEqual(restoreState({ v: 99, duty: 'condenser' }, base.plateRecords), def);
  const saved = JSON.parse(JSON.stringify(def));
  saved.duty = 'condenser';
  saved.mode = 'nonsense';
  saved.cases.condenser.liq.Tin = 28;
  saved.cases.condenser.liq.dpMax = null;
  saved.cases.condenser.liq.Tout = 'abc';
  saved.plate.id = 'no-such-plate';
  saved.extra = 1;
  const s = restoreState(saved, base.plateRecords);
  assert.equal(s.duty, 'condenser');
  assert.equal(s.mode, 'design');
  assert.equal(s.cases.condenser.liq.Tin, 28);
  assert.equal(s.cases.condenser.liq.dpMax, null);
  assert.equal(s.cases.condenser.liq.Tout, 35);
  assert.equal(s.plate.id, def.plate.id);
  assert.equal('extra' in s, false);

  setPath(s, 'cases.condenser.ref.SC', 4);
  assert.equal(getPath(s, 'cases.condenser.ref.SC'), 4);
  assert.equal(getPath(s, 'cases.nothing.here'), undefined);
  assert.equal(plateStateFromRecord(base.plateRecords[0]).W, base.plateRecords[0].W_mm);
});

test('axis ticks are round numbers inside the range', () => {
  assert.deepEqual(niceTicks(0, 100, 5), [0, 20, 40, 60, 80, 100]);
  assert.deepEqual(niceTicks(-3, 12.4, 5), [0, 5, 10]);
  assert.deepEqual(niceTicks(-3, 5.2, 5), [-2, 0, 2, 4]);
  const t = niceTicks(1.37, 1.52, 5);
  assert.ok(t.length >= 3 && t.every((v) => v >= 1.37 - 1e-9 && v <= 1.52 + 1e-9));
});

test('changing the unit and back returns the starting number', () => {
  const step = (kept, shown, from, to) => convertKept(kept, shown, (x) => (x * CAPACITY_UNITS[from].toW) / CAPACITY_UNITS[to].toW);
  for (const start of [50, 12.5, 0.75, 1234.56, 3.33333]) {
    let k = step(undefined, start, 'kW', 'RT');
    assert.equal(k.shown, roundSig(start / 3.516853, 6));
    k = step(k, k.shown, 'RT', 'kcalh');
    k = step(k, k.shown, 'kcalh', 'kW');
    assert.equal(k.shown, start, `${start} kW came back as ${k.shown}`);
    for (let i = 0; i < 20; i++) {
      k = step(k, k.shown, 'kW', 'kcalh');
      k = step(k, k.shown, 'kcalh', 'RT');
      k = step(k, k.shown, 'RT', 'kW');
    }
    assert.equal(k.shown, start, 'no drift after many changes');
  }
  // a number typed after a conversion is taken as typed
  const k = step(undefined, 50, 'kW', 'RT');
  assert.equal(step(k, 20, 'RT', 'kW').shown, roundSig(20 * 3.516853, 6));
  // flow: volume to mass and back at one density
  const rho = 999.4;
  let f = convertKept(undefined, 8.6, (x) => kgsToFlow(flowToKgs(x, 'm3h', rho), 'kgh', rho));
  f = convertKept(f, f.shown, (x) => kgsToFlow(flowToKgs(x, 'kgh', rho), 'lmin', rho));
  f = convertKept(f, f.shown, (x) => kgsToFlow(flowToKgs(x, 'lmin', rho), 'm3h', rho));
  assert.equal(f.shown, 8.6);
});
