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
  angleRow,
  sweepAngles,
  fewestPlates,
  ANGLE_SWEEP,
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

// ── chevron-angle comparison ─────────────────────────────────

test('angle comparison: the angles compared are the sweep and the angle of the case, ascending', () => {
  assert.deepEqual([...ANGLE_SWEEP], [30, 35, 40, 45, 47.5, 50, 55, 60, 65]);
  assert.deepEqual(sweepAngles(65), [...ANGLE_SWEEP], 'a preset is not listed twice');
  assert.deepEqual(sweepAngles(47.5), [...ANGLE_SWEEP]);
  assert.deepEqual(sweepAngles(42), [30, 35, 40, 42, 45, 47.5, 50, 55, 60, 65]);
  assert.deepEqual(sweepAngles(12.5)[0], 12.5);
  assert.deepEqual(sweepAngles(80).at(-1), 80);
  for (const odd of [NaN, Infinity, undefined, null]) assert.deepEqual(sweepAngles(odd), [...ANGLE_SWEEP]);
  assert.throws(() => ANGLE_SWEEP.push(70), TypeError, 'the sweep cannot be changed by a caller');
});

test('angle comparison: the row of the present angle repeats the result of the case', () => {
  for (const make of [evaporatorCase, condenserCase, liquidCase]) {
    for (const mode of ['design', 'rating']) {
      for (const beta of [65, 47.5, 30, 52.3]) {
        const c = make({ mode, beta, N: 40 });
        const out = solveCase(c);
        const r = out.result;
        for (const row of [angleRow(c, beta, out.prob), angleRow(c, beta)]) {
          const tag = `${c.duty}/${mode}/${beta}`;
          assert.equal(row.beta, beta);
          assert.equal(row.N, out.N, tag);
          assert.equal(row.feasible, r.feasible, tag);
          assert.equal(row.margin, r.margin, tag);
          assert.equal(row.area, r.Aavail, tag);
          assert.equal(row.dpHot, r.hot.dp.total, tag);
          assert.equal(row.dpCold, r.cold.dp.total, tag);
          assert.equal(row.U, r.Uavg, tag);
          assert.equal(row.found, mode === 'design' ? out.found : out.check.ok && r.converged, tag);
        }
      }
    }
  }
});

test('angle comparison: a harder plate needs fewer plates and costs more pressure drop', () => {
  // no pressure-drop limit: the area decides, and the area needed falls as the angle grows
  for (const make of [evaporatorCase, liquidCase]) {
    const c = make();
    const rows = sweepAngles(c.beta).map((b) => angleRow(c, b));
    assert.ok(rows.every((r) => r.found && r.margin >= c.margin - 1e-9), c.duty);
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i].N <= rows[i - 1].N, `${c.duty}: ${rows[i].beta} deg needs no more plates than ${rows[i - 1].beta} deg`);
    assert.ok(rows[0].N > rows.at(-1).N, `${c.duty}: L needs more plates than H`);
    assert.ok(fewestPlates(rows).includes(rows.at(-1)), 'H is among the angles with the fewest plates');
  }
  // the condenser example is beyond the soft angles of this plate: those rows say so and the others still fall
  const design = sweepAngles(65).map((b) => angleRow(condenserCase(), b));
  const done = design.filter((r) => r.found);
  const short = design.filter((r) => !r.found);
  assert.ok(done.length >= 4 && short.length >= 1);
  assert.ok(short.every((r) => r.limiting === 'thermal' && r.feasible && r.margin < 0.1 && r.beta < done[0].beta));
  for (let i = 1; i < done.length; i++) assert.ok(done[i].N <= done[i - 1].N);
  // one plate count for all angles: margin, U and both pressure drops rise with the angle
  const ratio = {};
  for (const [make, N] of [[evaporatorCase, 60], [liquidCase, 40], [condenserCase, 60]]) {
    const c = make({ mode: 'rating', N });
    const rows = sweepAngles(c.beta).map((b) => angleRow(c, b));
    assert.ok(rows.every((r) => r.feasible && r.N === N));
    for (let i = 1; i < rows.length; i++) {
      for (const k of ['margin', 'U', 'dpHot', 'dpCold']) assert.ok(rows[i][k] > rows[i - 1][k], `${c.duty}: ${k} at ${rows[i].beta} deg above ${rows[i - 1].beta} deg`);
    }
    ratio[c.duty] = rows.at(-1).U / rows[0].U;
  }
  // the equation of the condensing zone has no angle in it: mostly the water side changes, so U changes far less
  assert.ok(ratio.condenser < 1.3 && ratio.evaporator > 1.4 && ratio.liquid > 1.6, JSON.stringify(ratio));
});

test('angle comparison: under a pressure-drop limit an angle in between needs the fewest plates', () => {
  // 30 kPa allowed on the water side: soft plates are short of area, hard plates of pressure drop
  const c = evaporatorCase({ dpMax: { hot: 30e3, cold: null } });
  const rows = sweepAngles(c.beta).map((b) => angleRow(c, b));
  assert.ok(rows.every((r) => r.found && r.dpHot <= 30e3));
  const best = fewestPlates(rows);
  assert.deepEqual(best.map((r) => r.beta), [50]);
  assert.ok(rows[0].N > best[0].N + 20, 'L needs many more plates: its area is short');
  assert.ok(rows.at(-1).N > best[0].N + 20, 'H needs many more plates: its pressure drop is too high');
  const at = rows.indexOf(best[0]);
  for (let i = 1; i <= at; i++) assert.ok(rows[i].N < rows[i - 1].N);
  for (let i = at + 1; i < rows.length; i++) assert.ok(rows[i].N > rows[i - 1].N);
  // angles that tie in plate count: the smaller angle has the lower pressure drop, the larger the higher margin
  const tie = fewestPlates(sweepAngles(65).map((b) => angleRow(liquidCase({ dpMax: { hot: 150e3, cold: 150e3 } }), b)));
  assert.deepEqual(tie.map((r) => r.beta), [40, 45, 47.5]);
  assert.ok(tie.every((r) => r.N === tie[0].N));
  for (let i = 1; i < tie.length; i++) assert.ok(tie[i].dpHot > tie[i - 1].dpHot && tie[i].dpCold > tie[i - 1].dpCold && tie[i].margin > tie[i - 1].margin);
  assert.deepEqual(fewestPlates([]), []);
  assert.deepEqual(fewestPlates([{ found: false, N: 4 }, { found: false, N: 6 }]), []);
});

test('angle comparison: a rating says which requirement an angle fails, and an impossible case gives rows, not an error', () => {
  // 60 plates and 40 kPa allowed on the water side: too little area at soft angles, too much pressure drop at 65 deg
  const thin = evaporatorCase({ mode: 'rating', N: 60, dpMax: { hot: 40e3, cold: null } });
  const rows = sweepAngles(65).map((b) => angleRow(thin, b));
  assert.equal(rows[0].limiting, 'thermal');
  assert.equal(rows.at(-1).limiting, 'pressure-drop');
  assert.deepEqual(rows.filter((r) => r.found).map((r) => r.beta), [60]);
  assert.ok(rows.every((r) => r.found === (r.limiting === null)));
  assert.ok(rows.every((r) => r.N === 60 && r.feasible));
  // a design that no plate count of this plate can do
  const big = angleRow(evaporatorCase({ Q: 5e6 }), 30);
  assert.equal(big.found, false);
  assert.ok(big.limiting);
  // conditions that cannot be resolved at all: a row with the message
  const bad = angleRow(evaporatorCase({ hot: { fluid: water(), Tin: C(7), Tout: C(12), mdot: null } }), 65);
  assert.deepEqual([bad.found, bad.feasible, bad.limiting, bad.N], [false, false, 'spec', null]);
  assert.match(bad.message, /출구온도/);
  // a temperature cross: infeasible, with the reason of the calculation
  const cross = angleRow(evaporatorCase({ mode: 'rating', cold: { ...evaporatorCase().cold, Tsat: C(9) } }), 65);
  assert.equal(cross.feasible, false);
  assert.equal(cross.found, false);
  assert.ok(cross.limiting && cross.message);
  // an angle outside the range of the correlations is refused in words
  const out = angleRow(evaporatorCase(), 85);
  assert.equal(out.limiting, 'spec');
  assert.match(out.message, /쉐브론/);
});

test('a design set by a pressure-drop limit is told that the angle changes the count, not that a smaller angle saves plates', () => {
  // water to water under tight limits: the count is set by the pressure drop, and 35 deg is already the best angle
  const c = liquidCase({ plate: plate('G3-530'), beta: 35, dpMax: { hot: 7500, cold: 7500 } });
  const out = solveCase(c);
  const note = assess(c, out).find((n) => n.code === 'dp-governed');
  assert.ok(out.found && note, 'the count is set by the pressure drop');
  const rows = sweepAngles(c.beta).map((b) => angleRow(c, b, out.prob));
  assert.deepEqual(fewestPlates(rows).map((r) => r.beta), [35]);
  assert.ok(rows.find((r) => r.beta === 30).N > out.N, 'the smaller angle needs more plates here');
  assert.ok(!/줄일 수 있습니다/.test(note.text), note.text);
  assert.ok(/판 수가 줄 수도 늘 수도 있습니다/.test(note.text) && note.text.includes("'쉐브론 각 비교'와 '판형 비교'"), note.text);
  // elsewhere a smaller angle does save plates: the same sentence holds
  const c2 = liquidCase({ plate: plate('G3-530'), beta: 65, dpMax: { hot: 30000, cold: 30000 } });
  const out2 = solveCase(c2);
  const rows2 = sweepAngles(c2.beta).map((b) => angleRow(c2, b, out2.prob));
  assert.ok(assess(c2, out2).some((n) => n.code === 'dp-governed') && Math.min(...rows2.filter((r) => r.found).map((r) => r.N)) < out2.N);

  // no count meets the limit: a smaller angle is suggested only where the comparison has one
  const tight = (beta) => {
    const cc = liquidCase({ plate: plate('G3-530'), beta, dpMax: { hot: 50, cold: 50 } });
    const o = solveCase(cc);
    assert.ok(!o.found && o.limiting === 'pressure-drop');
    return assess(cc, o).find((n) => n.code === 'no-solution').text;
  };
  assert.ok(/더 작은 쉐브론 각/.test(tight(45)) && tight(45).includes("'쉐브론 각 비교'"));
  assert.ok(!/쉐브론 각/.test(tight(30)) && /더 큰 판형을 선택하세요/.test(tight(30)), tight(30));
});

test('a condenser over the chevron angle: the condensing zone keeps its coefficient, the single-phase zones and the water side do not', () => {
  // the numbers of docs/theory.md, section 2.6
  const zones = (name, beta) => {
    const c = condenserCase({ mode: 'rating', N: 80, beta });
    if (name) c.hot = { ...c.hot, fluid: refrigerant(name) };
    const r = solveCase(c).result;
    assert.ok(r.feasible && r.converged, `${name ?? 'R410A'} ${beta}`);
    assert.deepEqual(r.zones.map((z) => z.hot), ['V', 'TP', 'L']);
    return r.zones;
  };
  const [lo, hi] = [zones(null, 30), zones(null, 65)];
  const round = (zs, k) => zs.map((z) => Math.round(z[k]));
  assert.deepEqual(round(lo, 'hHot'), [826, 1604, 481]);
  assert.deepEqual(round(hi, 'hHot'), [1101, 1605, 909]);
  assert.ok(rel(hi[1].hHot, lo[1].hHot) < 0.002, 'condensing zone: the same coefficient at both angles');
  assert.ok(hi[0].hHot / lo[0].hHot > 1.3 && hi[2].hHot / lo[2].hHot > 1.8, 'vapour and liquid zones follow the single-phase equation');
  const waterSide = hi[1].hCold / lo[1].hCold;
  assert.ok(waterSide > 1.85 && waterSide < 1.95, `water side ${waterSide}`);
  assert.ok(lo[1].Q / lo.reduce((s, z) => s + z.Q, 0) > 0.7, 'the condensing zone carries most of the heat');
  // a zeotropic blend: the correction for the vapour film brings the angle into the condensing zone as well
  const blend = zones('R407C', 65)[1].hHot / zones('R407C', 30)[1].hHot;
  assert.ok(blend > 1.04 && blend < 1.08, `R407C ${blend}`);
});

test('an angle beyond the reference angle of the two-phase equations is flagged on refrigerant duties only', () => {
  const codes = (c) => assess(c, solveCase(c)).filter((n) => n.code === 'beta-range');
  for (const make of [evaporatorCase, condenserCase]) {
    const [note] = codes(make({ beta: 72.5 }));
    assert.equal(note.level, 'warn');
    assert.match(note.text, /쉐브론 각 72\.5°.*70°/);
    assert.equal(codes(make({ beta: 80 })).length, 1, 'said once');
    assert.equal(codes(make({ beta: 70 })).length, 0, 'the reference angle itself is inside');
    assert.equal(codes(make({ beta: 65 })).length, 0);
  }
  assert.equal(codes(liquidCase({ beta: 80 })).length, 0, 'the single-phase equation covers the whole range of the form');
});
