// Segmented solver: analytic limits, balances and sanity of the sample duties.
import test from 'node:test';
import assert from 'node:assert/strict';
import { plate, water, refrigerant, evaporatorCase, condenserCase, C, rel } from './helpers.mjs';
import { makeGeometry } from '../js/core/geometry.js';
import { rateExchanger } from '../js/core/exchanger.js';
import { singlePhase } from '../js/core/correlations.js';
import { makeCustomLiquid } from '../js/core/fluids/liquid.js';
import { logMean } from '../js/core/util.js';
import { buildProblem, geometryFor } from '../js/core/design.js';

const oil = () => makeCustomLiquid({ rho: 870, cp: 2000, k: 0.13, mu1: 0.004 });
const brine = () => makeCustomLiquid({ rho: 1030, cp: 3800, k: 0.5, mu1: 0.002 });

function constantPropertyCase(flow) {
  const geom = makeGeometry(plate('G2-530'), 60, 30, 'cold');
  const hot = oil();
  const cold = brine();
  const mh = 1.2;
  const mc = 0.9;
  const Q = 40e3;
  const prob = {
    geom,
    flow,
    Q,
    hot: { fluid: hot, mdot: mh, inSpec: { kind: 'T', value: C(80) }, outSpec: null },
    cold: { fluid: cold, mdot: mc, inSpec: { kind: 'T', value: C(20) }, outSpec: null },
    fouling: { hot: 1e-4, cold: 5e-5 },
  };
  return { geom, prob, hot, cold, mh, mc, Q };
}

test('constant properties, counterflow: required area equals Q / (U LMTD)', () => {
  const { geom, prob, hot, cold, mh, mc, Q } = constantPropertyCase('counter');
  const r = rateExchanger(prob);
  assert.ok(r.feasible && r.converged);
  const Gh = mh / (geom.channels.hot * geom.Ach);
  const Gc = mc / (geom.channels.cold * geom.Ach);
  const fh = singlePhase(Gh, geom, hot.props(350));
  const fc = singlePhase(Gc, geom, cold.props(300));
  const U = 1 / (1 / fh.h + 1e-4 + geom.Rwall + 5e-5 + 1 / fc.h);
  const Tho = C(80) - Q / (mh * 2000);
  const Tco = C(20) + Q / (mc * 3800);
  const lmtd = logMean(C(80) - Tco, Tho - C(20));
  assert.ok(rel(r.Areq, Q / (U * lmtd)) < 1e-9, `Areq ${r.Areq} vs ${Q / (U * lmtd)}`);
  assert.ok(rel(r.Uavg, U) < 1e-9);
  assert.ok(rel(r.mtd, lmtd) < 1e-9);
  assert.ok(Math.abs(r.hot.Tout - Tho) < 1e-9 && Math.abs(r.cold.Tout - Tco) < 1e-9);
  assert.ok(rel(r.margin, geom.Atotal / r.Areq - 1) < 1e-12);
  // pressure drop: Darcy friction over the port distance plus 1.5 port velocity heads
  const dpF = fh.dpdz * geom.Lp;
  const Gp = mh / geom.Aport;
  assert.ok(rel(r.hot.dp.friction, dpF) < 1e-9);
  assert.ok(rel(r.hot.dp.port, (1.5 * Gp * Gp) / (2 * 870)) < 1e-9);
  assert.ok(rel(r.hot.dp.total, dpF + (1.5 * Gp * Gp) / (2 * 870)) < 1e-9);
  assert.equal(r.hot.dp.static, 0);
});

test('constant properties, parallel flow uses the co-current temperature profile', () => {
  const { geom, prob, hot, cold, mh, mc, Q } = constantPropertyCase('parallel');
  const r = rateExchanger(prob);
  assert.ok(r.feasible);
  const Tho = C(80) - Q / (mh * 2000);
  const Tco = C(20) + Q / (mc * 3800);
  const lmtd = logMean(C(80) - C(20), Tho - Tco);
  const Gh = mh / (geom.channels.hot * geom.Ach);
  const Gc = mc / (geom.channels.cold * geom.Ach);
  const U = 1 / (1 / singlePhase(Gh, geom, hot.props(350)).h + 1.5e-4 + geom.Rwall + 1 / singlePhase(Gc, geom, cold.props(300)).h);
  assert.ok(rel(r.Areq, Q / (U * lmtd)) < 1e-9);
  // parallel flow needs more area than counterflow for the same duty
  assert.ok(r.Areq > rateExchanger({ ...prob, flow: 'counter' }).Areq);
});

test('temperature cross is reported as infeasible', () => {
  const { prob } = constantPropertyCase('parallel');
  // in parallel flow the outlets cannot cross: ask for more than that
  const r = rateExchanger({ ...prob, Q: 100e3 });
  assert.equal(r.feasible, false);
  assert.equal(r.reason, 'pinch');
  assert.equal(r.margin, -Infinity);
});

test('wall viscosity correction: cooled viscous liquid transfers less heat than a heated one', () => {
  const geom = makeGeometry(plate('G2-530'), 60, 30, 'cold');
  const visc = makeCustomLiquid({ rho: 870, cp: 2000, k: 0.13, mu1: 0.05, T1: C(40), mu2: 0.008, T2: C(100) });
  const r = rateExchanger({
    geom,
    Q: 20e3,
    hot: { fluid: visc, mdot: 1.0, inSpec: { kind: 'T', value: C(90) }, outSpec: null },
    cold: { fluid: water(), mdot: 1.0, inSpec: { kind: 'T', value: C(20) }, outSpec: null },
  });
  assert.ok(r.feasible && r.converged);
  const Gh = 1.0 / (geom.channels.hot * geom.Ach);
  const noCorrection = singlePhase(Gh, geom, visc.props(C(85))).h;
  assert.ok(r.hot.hAvg < noCorrection, 'the colder wall raises the viscosity and lowers h');
  assert.ok(r.hot.TwallMax < C(90) && r.hot.TwallMin > C(20));
});

test('evaporator: balances, zones and plausible magnitudes', () => {
  const c = evaporatorCase({ mode: 'rating', N: 60 });
  const geom = geometryFor(c, 60);
  const prob = buildProblem(c);
  const r = rateExchanger({ geom, flow: 'counter', ...prob });
  assert.ok(r.feasible && r.converged);
  // energy balance on both streams
  assert.ok(rel(r.hot.mdot * (r.hot.hIn - r.hot.hOut), 50e3) < 1e-9);
  assert.ok(rel(r.cold.mdot * (r.cold.hOut - r.cold.hIn), 50e3) < 1e-9);
  assert.ok(Math.abs(r.hot.Tout - C(7)) < 1e-6);
  // evaporating temperature is the dew point at the outlet nozzle, superheat is measured there
  const f = refrigerant('R410A');
  assert.ok(rel(r.cold.pOut, f.pDew(C(2))) < 1e-9);
  assert.ok(Math.abs(r.cold.superheatOut - 5) < 1e-6);
  assert.ok(Math.abs(r.cold.Tout - C(7)) < 1e-6);
  assert.ok(Math.abs(r.cold.xIn - 0.25) < 1e-5);
  assert.ok(r.cold.pIn > r.cold.pOut);
  // zones from the hot end: superheating, then evaporation
  assert.deepEqual(r.zones.map((z) => z.hot + '/' + z.cold), ['L/V', 'L/TP']);
  assert.ok(rel(r.zones.reduce((a, z) => a + z.Q, 0), r.Q) < 1e-9);
  assert.ok(rel(r.zones.reduce((a, z) => a + z.A, 0), r.Areq) < 1e-9);
  // magnitudes typical of a brazed-plate chiller evaporator
  assert.ok(r.Uavg > 1200 && r.Uavg < 5000, `U = ${r.Uavg}`);
  assert.ok(r.zones[1].hCold > 2000 && r.zones[1].hCold < 9000, `h_boiling = ${r.zones[1].hCold}`);
  assert.ok(r.zones[0].hCold < 0.4 * r.zones[1].hCold, 'vapour superheating is much poorer than boiling');
  assert.ok(r.cold.dp.total > 2e3 && r.cold.dp.total < 80e3);
  assert.ok(r.cold.dp.static > 0, 'upward evaporating flow loses static head');
  assert.ok(r.cold.dp.accel > 0, 'evaporation accelerates the flow');
  // temperatures along the exchanger: profiles never cross
  for (let j = 0; j < r.profile.s.length; j++) assert.ok(r.profile.Th[j] > r.profile.Tc[j]);
  assert.ok(Math.abs(r.profile.z[r.profile.z.length - 1] - 1) < 1e-12);
});

test('evaporator: more plates give more margin and less pressure drop', () => {
  const c = evaporatorCase({ mode: 'rating' });
  const prob = buildProblem(c);
  let last = null;
  for (const N of [30, 40, 60, 80, 120]) {
    const r = rateExchanger({ geom: geometryFor(c, N), flow: 'counter', ...prob });
    assert.ok(r.feasible);
    if (last) {
      assert.ok(r.margin > last.margin, `margin at N=${N}`);
      assert.ok(r.hot.dp.total < last.hot.dp.total && r.cold.dp.total < last.cold.dp.total, `dp at N=${N}`);
    }
    last = r;
  }
});

test('evaporator: outlet water colder than the refrigerant is infeasible', () => {
  const c = evaporatorCase({ mode: 'rating', N: 60 });
  c.hot = { ...c.hot, Tout: C(1.5) };
  const r = rateExchanger({ geom: geometryFor(c, 60), flow: 'counter', ...buildProblem(c) });
  assert.equal(r.feasible, false);
  assert.equal(r.reason, 'pinch');
});

test('condenser: balances, three zones, wet desuperheating', () => {
  const c = condenserCase({ mode: 'rating', N: 80 });
  const r = rateExchanger({ geom: geometryFor(c, 80), flow: 'counter', ...buildProblem(c) });
  assert.ok(r.feasible && r.converged);
  assert.ok(rel(r.hot.mdot * (r.hot.hIn - r.hot.hOut), 60e3) < 1e-9);
  assert.ok(rel(r.cold.mdot * (r.cold.hOut - r.cold.hIn), 60e3) < 1e-9);
  const f = refrigerant('R410A');
  assert.ok(rel(r.hot.pIn, f.pDew(C(40))) < 1e-9, 'condensing temperature is the dew point at the inlet nozzle');
  assert.ok(Math.abs(r.hot.Tin - C(80)) < 1e-6);
  assert.ok(Math.abs(r.hot.subcoolOut - 3) < 1e-4);
  assert.deepEqual(r.zones.map((z) => z.hot + '/' + z.cold), ['V/L', 'TP/L', 'L/L']);
  assert.ok(r.hot.regimes.includes('wet-desuperheat'), 'the wall is below the dew point in the desuperheating zone');
  assert.ok(r.zones[1].hHot > 800 && r.zones[1].hHot < 6000, `h_cond = ${r.zones[1].hHot}`);
  assert.ok(r.Uavg > 600 && r.Uavg < 4000, `U = ${r.Uavg}`);
  assert.ok(r.hot.dp.static < 0, 'downward condensing flow gains static head');
  assert.ok(r.hot.dp.accel < 0, 'condensation decelerates the flow');
  assert.ok(r.hot.dp.friction > 0);
});

test('zeotropic blend: glide is followed and the mixture resistance lowers the coefficient', () => {
  const base = evaporatorCase({ mode: 'rating', N: 60 });
  const c = { ...base, cold: { ...base.cold, fluid: refrigerant('R407C'), Tsat: C(4) } };
  const r = rateExchanger({ geom: geometryFor(c, 60), flow: 'counter', ...buildProblem(c) });
  assert.ok(r.feasible && r.converged);
  assert.ok(r.cold.glide > 4, 'R407C has several kelvin of glide');
  // the refrigerant enters well below its outlet dew point
  assert.ok(r.cold.Tin < C(4) - 2);
  assert.ok(Math.abs(r.cold.TdewOut - C(4)) < 1e-6);
});

test('refrigerant mass flow can drive the duty', () => {
  const base = evaporatorCase({ mode: 'rating', N: 60 });
  const ref = rateExchanger({ geom: geometryFor(base, 60), flow: 'counter', ...buildProblem(base) });
  const c = { ...base, Q: null, cold: { ...base.cold, mdot: ref.cold.mdot } };
  const r = rateExchanger({ geom: geometryFor(c, 60), flow: 'counter', ...buildProblem(c) });
  assert.ok(r.feasible);
  assert.ok(rel(r.Q, 50e3) < 1e-6);
  assert.ok(rel(r.Areq, ref.Areq) < 1e-5);
});

test('correction factors scale the correlations', () => {
  const c = evaporatorCase({ mode: 'rating', N: 60 });
  const prob = buildProblem(c);
  const geom = geometryFor(c, 60);
  const a = rateExchanger({ geom, ...prob });
  const b = rateExchanger({ geom, ...prob, mult: { hCold: 0.8 } });
  assert.ok(b.Areq > a.Areq * 1.05, 'a lower boiling coefficient needs more area');
  const d = rateExchanger({ geom, ...prob, mult: { dpHot: 1.5 } });
  assert.ok(rel(d.hot.dp.friction, 1.5 * a.hot.dp.friction) < 1e-6);
  assert.ok(rel(d.hot.dp.port, a.hot.dp.port) < 1e-9, 'port losses are not scaled');
  assert.ok(rel(d.Areq, a.Areq) < 1e-9, 'liquid pressure drop does not change the thermal result');
  const f = rateExchanger({ geom, ...prob, fouling: { hot: 2e-4, cold: 0 } });
  assert.ok(f.Areq > a.Areq);
});
