// Calculation modes: duty resolution, design, rating, performance, selection, checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { plate, plates, water, refrigerant, evaporatorCase, condenserCase, secondary, C, rel } from './helpers.mjs';
import { plateFromRecord, makeGeometry } from '../js/core/geometry.js';
import { singlePhase } from '../js/core/correlations.js';
import { makeCustomLiquid, makeSolution } from '../js/core/fluids/liquid.js';
import {
  buildProblem,
  solveCase,
  designPlates,
  scanPlates,
  performance,
  autoSelect,
  assess,
  meets,
  candidateCounts,
  SpecError,
} from '../js/core/design.js';

const liquidCase = (over = {}) => ({
  duty: 'liquid',
  mode: 'design',
  flow: 'counter',
  plate: plate('G2-530'),
  beta: 65,
  N: 30,
  Q: 100e3,
  hot: { fluid: water(), Tin: C(60), Tout: C(45), mdot: null },
  cold: { fluid: water(), Tin: C(20), Tout: C(40), mdot: null },
  fouling: { hot: 0, cold: 0 },
  margin: 0.1,
  dpMax: { hot: null, cold: null },
  ...over,
});

test('duty resolution: every consistent combination gives the same heat balance', () => {
  const w = water();
  const mh = 100e3 / (w.h(C(60)) - w.h(C(45)));
  const mc = 100e3 / (w.h(C(40)) - w.h(C(20)));
  // Q + both outlet temperatures
  let p = buildProblem(liquidCase());
  assert.equal(p.Q, 100e3);
  assert.equal(p.hot.mdot, null);
  // Q + both flows
  p = buildProblem(liquidCase({ hot: { fluid: w, Tin: C(60), Tout: null, mdot: mh }, cold: { fluid: w, Tin: C(20), Tout: null, mdot: mc } }));
  assert.equal(p.hot.outSpec, null);
  // Q automatic: hot side fully given, cold side by its outlet temperature
  p = buildProblem(liquidCase({ Q: null, hot: { fluid: w, Tin: C(60), Tout: C(45), mdot: mh } }));
  assert.ok(rel(p.Q, 100e3) < 1e-12);
  // all three variants produce the same rating
  const cases = [
    liquidCase({ mode: 'rating' }),
    liquidCase({ mode: 'rating', hot: { fluid: w, Tin: C(60), Tout: null, mdot: mh }, cold: { fluid: w, Tin: C(20), Tout: null, mdot: mc } }),
    liquidCase({ mode: 'rating', Q: null, hot: { fluid: w, Tin: C(60), Tout: C(45), mdot: mh } }),
  ];
  const areas = cases.map((c) => solveCase(c).result.Areq);
  assert.ok(rel(areas[1], areas[0]) < 1e-9 && rel(areas[2], areas[0]) < 1e-9);
});

test('duty resolution: over- and under-specified cases are rejected with a reason', () => {
  const w = water();
  assert.throws(() => buildProblem(liquidCase({ hot: { fluid: w, Tin: C(60), Tout: C(45), mdot: 1 } })), /조건 과다/);
  assert.throws(() => buildProblem(liquidCase({ hot: { fluid: w, Tin: C(60), Tout: null, mdot: null } })), /하나는 입력/);
  assert.throws(() => buildProblem(liquidCase({ Q: null })), /조건 부족/);
  assert.throws(() => buildProblem(liquidCase({ hot: { fluid: w, Tin: C(60), Tout: C(70), mdot: null } })), /낮아야/);
  assert.throws(() => buildProblem(evaporatorCase({ cold: { ...evaporatorCase().cold, mdot: 0.3 } })), /냉매 유량/);
  assert.throws(() => buildProblem(liquidCase({ cold: evaporatorCase().cold })), /액체/);
  assert.ok(new SpecError('x') instanceof Error);
});

test('design: smallest even plate count that meets the margin', () => {
  const c = evaporatorCase();
  const out = solveCase(c);
  assert.ok(out.found);
  assert.equal(out.N % 2, 0);
  assert.ok(out.result.margin >= 0.1);
  // two plates fewer no longer satisfy the requirement
  const fewer = solveCase({ ...c, mode: 'rating', N: out.N - 2 });
  assert.ok(fewer.result.margin < 0.1);
  assert.equal(fewer.check.ok, false);
  // rating the selected count reproduces the design result
  const same = solveCase({ ...c, mode: 'rating', N: out.N });
  assert.ok(rel(same.result.Areq, out.result.Areq) < 1e-12);
  assert.ok(same.check.ok);
});

test('design: a pressure-drop limit can govern the plate count', () => {
  const free = solveCase(liquidCase());
  const limited = solveCase(liquidCase({ dpMax: { hot: 30e3, cold: 30e3 } }));
  assert.ok(limited.found);
  assert.ok(limited.N > free.N);
  assert.ok(limited.result.hot.dp.total <= 30e3 && limited.result.cold.dp.total <= 30e3);
  const fewer = solveCase(liquidCase({ mode: 'rating', N: limited.N - 2, dpMax: { hot: 30e3, cold: 30e3 } }));
  assert.equal(fewer.check.ok, false);
  assert.equal(fewer.check.thermal, true, 'thermally the smaller unit would do');
  // the design result says what ruled out the next smaller count, and the notes explain the large margin
  assert.equal(limited.below.N, limited.N - 2);
  assert.equal(limited.below.thermal, true);
  assert.equal(limited.below.dpHot && limited.below.dpCold, false);
  assert.ok(assess(liquidCase({ dpMax: { hot: 30e3, cold: 30e3 } }), limited).some((n) => n.code === 'dp-governed' && n.level === 'info'));
  // an area-governed design carries no such note
  assert.equal(free.below.thermal, false);
  assert.ok(!assess(liquidCase(), free).some((n) => n.code === 'dp-governed'));
});

test('design: reports when the plate type cannot do the duty', () => {
  const out = solveCase(evaporatorCase({ plate: plate('G1-190'), Q: 80e3, hot: { fluid: water(), Tin: C(12), Tout: C(7), mdot: null } }));
  assert.equal(out.found, false);
  assert.ok(['thermal', 'pressure-drop', 'pressure', 'pinch'].includes(out.limiting));
  const notes = assess(evaporatorCase({ plate: plate('G1-190'), Q: 80e3 }), out);
  assert.ok(notes.some((n) => n.level === 'error'));
});

test('candidate plate counts follow the plate limits', () => {
  const c = evaporatorCase();
  const Ns = candidateCounts(c);
  assert.equal(Ns[0], 4);
  assert.equal(Ns[Ns.length - 1], 140);
  assert.ok(Ns.every((n) => n % 2 === 0));
  assert.ok(candidateCounts({ ...c, evenOnly: false }).includes(5));
});

test('performance: constant properties reproduce the effectiveness-NTU solution', () => {
  const hot = makeCustomLiquid({ rho: 870, cp: 2000, k: 0.13, mu1: 0.004 });
  const cold = makeCustomLiquid({ rho: 1030, cp: 3800, k: 0.5, mu1: 0.002 });
  for (const flow of ['counter', 'parallel']) {
    const c = liquidCase({
      mode: 'performance',
      flow,
      N: 30,
      beta: 60,
      Q: null,
      hot: { fluid: hot, Tin: C(80), Tout: null, mdot: 1.2 },
      cold: { fluid: cold, Tin: C(20), Tout: null, mdot: 0.9 },
    });
    const out = solveCase(c);
    assert.ok(out.found);
    const geom = makeGeometry(c.plate, 60, 30, 'cold');
    const U =
      1 /
      (1 / singlePhase(1.2 / (geom.channels.hot * geom.Ach), geom, hot.props(300)).h +
        geom.Rwall +
        1 / singlePhase(0.9 / (geom.channels.cold * geom.Ach), geom, cold.props(300)).h);
    const Ch = 1.2 * 2000;
    const Cc = 0.9 * 3800;
    const Cmin = Math.min(Ch, Cc);
    const Cr = Cmin / Math.max(Ch, Cc);
    const ntu = (U * geom.Atotal) / Cmin;
    const eff =
      flow === 'counter'
        ? (1 - Math.exp(-ntu * (1 - Cr))) / (1 - Cr * Math.exp(-ntu * (1 - Cr)))
        : (1 - Math.exp(-ntu * (1 + Cr))) / (1 + Cr);
    assert.ok(rel(out.result.Q, eff * Cmin * 60) < 1e-6, `${flow}: ${out.result.Q} vs ${eff * Cmin * 60}`);
    assert.ok(Math.abs(out.result.margin) < 1e-6);
  }
});

test('performance: evaporator and condenser close the area balance', () => {
  const e = solveCase(evaporatorCase({ mode: 'performance', N: 40, Q: null, hot: { fluid: water(), Tin: C(12), Tout: null, mdot: 2.39 } }));
  assert.ok(e.found);
  assert.ok(Math.abs(e.result.margin) < 1e-5);
  assert.ok(e.result.Q > 20e3 && e.result.Q < e.Qmax);
  assert.ok(e.result.hot.Tout > C(2) && e.result.hot.Tout < C(12));
  // rating at that duty gives zero margin, and a larger unit transfers more
  const more = solveCase(evaporatorCase({ mode: 'performance', N: 60, Q: null, hot: { fluid: water(), Tin: C(12), Tout: null, mdot: 2.39 } }));
  assert.ok(more.result.Q > e.result.Q);
  const k = solveCase(condenserCase({ mode: 'performance', N: 40, Q: null, cold: { fluid: water(), Tin: C(30), Tout: null, mdot: 2.87 } }));
  assert.ok(k.found);
  assert.ok(Math.abs(k.result.margin) < 1e-5);
  assert.ok(k.result.cold.Tout < C(40));
  assert.throws(() => performance(evaporatorCase({ mode: 'performance', hot: { fluid: water(), Tin: C(12), Tout: C(7), mdot: null } })), /유량/);
});

test('scan and automatic selection', () => {
  const c = evaporatorCase();
  const d = designPlates(c);
  const scan = scanPlates(c, buildProblem(c), d.N);
  assert.ok(scan.length >= 8 && scan.length <= 37);
  const ok = scan.filter((p) => p.feasible);
  for (let i = 1; i < ok.length; i++) assert.ok(ok[i].margin > ok[i - 1].margin);
  assert.ok(scan.some((p) => p.ok) && scan.some((p) => !p.ok));

  const lib = plates.plates.map(plateFromRecord);
  const sel = autoSelect(c, lib);
  assert.equal(sel.rows.length, lib.length);
  assert.ok(sel.best && sel.best.found);
  const feasible = sel.rows.filter((r) => r.found);
  assert.ok(feasible.length >= 2);
  assert.ok(feasible.every((r) => r.area >= sel.best.area - 1e-12), 'best = smallest heat-transfer area');
  assert.ok(sel.rows.some((r) => !r.found), 'the smallest plate cannot do 50 kW');
});

test('engineering checks: freezing, ammonia, mixing-rule notice, port share', () => {
  // water chilled to 2 C with -10 C evaporation: the water-side wall is below 0 C
  let c = evaporatorCase({ mode: 'rating', N: 60, hot: { fluid: water(), Tin: C(6), Tout: C(2), mdot: null }, cold: { ...evaporatorCase().cold, Tsat: C(-10) } });
  let out = solveCase(c);
  assert.ok(out.result.hot.TwallMin < C(0));
  let notes = assess(c, out);
  assert.ok(notes.some((n) => n.code === 'freeze' && n.level === 'warn'));
  // evaporation slightly below 0 C: the wall stays above freezing at design flow, but the risk is flagged
  c = evaporatorCase({ mode: 'rating', N: 60, hot: { fluid: water(), Tin: C(8), Tout: C(4), mdot: null }, cold: { ...evaporatorCase().cold, Tsat: C(-2) } });
  out = solveCase(c);
  assert.ok(out.result.hot.TwallMin > C(0.5));
  notes = assess(c, out);
  assert.ok(notes.some((n) => n.code === 'freeze-low-load') && !notes.some((n) => n.code === 'freeze'));
  // the same duty with 30 % glycol does not freeze
  c = { ...c, hot: { fluid: makeSolution(secondary, 'MEG', 0.3), Tin: C(8), Tout: C(4), mdot: null } };
  notes = assess(c, solveCase(c));
  assert.ok(!notes.some((n) => n.code.startsWith('freeze')));
  // ammonia and a mixing-rule blend raise their notices
  c = evaporatorCase({ mode: 'rating', N: 60, cold: { ...evaporatorCase().cold, fluid: refrigerant('R717') } });
  assert.ok(assess(c, solveCase(c)).some((n) => n.code === 'nh3'));
  c = evaporatorCase({ mode: 'rating', N: 60, cold: { ...evaporatorCase().cold, fluid: refrigerant('R454B') } });
  assert.ok(assess(c, solveCase(c)).some((n) => n.code === 'mix-cold'));
  // undersized rating is an error
  c = evaporatorCase({ mode: 'rating', N: 20 });
  out = solveCase(c);
  assert.equal(meets(c, out.result).thermal, false);
  assert.ok(assess(c, out).some((n) => n.code === 'undersized'));
  // infeasible specification
  c = evaporatorCase({ mode: 'rating', N: 60, hot: { fluid: water(), Tin: C(12), Tout: C(1), mdot: null } });
  notes = assess(c, solveCase(c));
  assert.deepEqual(notes.map((n) => n.code), ['infeasible']);
});

test('high-glide blend: dew-point condensing temperature too close to the water inlet is infeasible', () => {
  const c = condenserCase({ mode: 'rating', N: 60, hot: { ...condenserCase().hot, fluid: refrigerant('R454C'), inlet: { kind: 'SH', value: 30 } } });
  const out = solveCase(c);
  assert.equal(out.result.feasible, false);
  assert.equal(out.result.reason, 'pinch');
});

test('all refrigerants run through a standard evaporator and condenser duty', () => {
  for (const id of ['R134a', 'R32', 'R410A', 'R407C', 'R404A', 'R507A', 'R290', 'R600a', 'R1270', 'R1234yf', 'R1234ze(E)', 'R22', 'R152a', 'R245fa', 'R717', 'R454B', 'R452B', 'R513A', 'R448A', 'R449A', 'R454C']) {
    const f = refrigerant(id);
    const e = solveCase(evaporatorCase({ plate: plate('G3-530'), cold: { ...evaporatorCase().cold, fluid: f } }));
    assert.ok(e.result.feasible, `${id} evaporator: ${e.result.message}`);
    assert.ok(e.result.converged, `${id} evaporator converged`);
    assert.ok(e.result.Uavg > 300 && e.result.Uavg < 8000, `${id} evaporator U = ${e.result.Uavg}`);
    // the condensing temperature is the DEW point: high-glide blends leave several kelvin colder,
    // so they need a higher dew temperature to stay above the 30 C water inlet
    const Tsat = f.meta.glideMax > 3 ? C(46) : C(40);
    const k = solveCase(condenserCase({ plate: plate('G3-530'), hot: { ...condenserCase().hot, fluid: f, Tsat, inlet: { kind: 'SH', value: 30 } } }));
    assert.ok(k.result.feasible, `${id} condenser: ${k.result.message}`);
    assert.ok(k.result.converged, `${id} condenser converged`);
    assert.ok(k.result.Uavg > 300 && k.result.Uavg < 8000, `${id} condenser U = ${k.result.Uavg}`);
  }
  // CO2: subcritical evaporation only
  const co2 = solveCase(evaporatorCase({ plate: plate('G3-530'), hot: { fluid: makeSolution(secondary, 'MEG', 0.35), Tin: C(-2), Tout: C(-7), mdot: null }, cold: { ...evaporatorCase().cold, fluid: refrigerant('R744'), Tsat: C(-12) } }));
  assert.ok(co2.result.feasible && co2.result.converged);
});
