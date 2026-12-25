// Randomised whole-program check, without a browser: form state -> case -> solver -> notes ->
// view model -> text report, for thousands of generated input sets.
//
// Two kinds of input are generated from a seed:
//   plausible  conditions a user could reasonably enter (most of them solvable);
//   wild       a plausible set with one to three fields overwritten by junk
//              (0, negative, huge, empty, NaN, wrong option text) and passed through
//              restoreState() the way a saved form is when the page opens.
//
// Every run must end in one of three ways:
//   a result that satisfies the invariants below,
//   an "infeasible" result with a reason and a message for the user, or
//   a SpecError / RangeError carrying a message for the form.
// Anything else (TypeError, NaN in a result, a broken balance ...) is reported as a failure.
//
// A third, systematic kind (extremeStates) puts the largest and smallest numbers a number field can
// hold into every field in turn: what a random draw is unlikely to produce and a slip of the finger is not.
//
// Used by tests/stress.test.mjs (small, fixed seed) and tools/stress.mjs (large runs).

import { defaultState, restoreState, knownOptions, plateStateFromRecord, CHEVRON_PRESETS } from '../js/ui/state.js';
import { buildCase } from '../js/ui/case.js';
import { solveCase, assess, meets, candidateCounts, ratePoint, scanCounts, designRow, bestRow, angleRow, sweepAngles, fewestPlates } from '../js/core/design.js';
import { describe, textReport, tqSpec, scanSpecs, angleSpecs, angleFinding } from '../js/ui/results.js';
import { valueAxis } from '../js/ui/charts.js';
import { getRefrigerant } from '../js/core/fluids/refrigerant.js';
import { makeWater, makeSolution } from '../js/core/fluids/liquid.js';

// ── random numbers ───────────────────────────────────────────────────────────

export function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (r, list) => list[Math.floor(r() * list.length)];
const uni = (r, a, b) => a + (b - a) * r();
const logu = (r, a, b) => Math.exp(uni(r, Math.log(a), Math.log(b)));
const chance = (r, p) => r() < p;
/** A value the way a person types it: a few significant digits. */
const typed = (v, n = 4) => Number(v.toPrecision(n));
const C0 = 273.15;

const FLOW_UNITS = ['m3h', 'lmin', 'kgh', 'kgs'];
const flowIn = (kgs, unit, rho) => (unit === 'm3h' ? (kgs / rho) * 3600 : unit === 'lmin' ? (kgs / rho) * 60000 : unit === 'kgh' ? kgs * 3600 : kgs);
const CAP = { kW: 1000, RT: 3516.853, kcalh: 1.163 };

// ── plausible inputs ─────────────────────────────────────────────────────────

/** A secondary liquid that stays liquid down to tMinC (degC). */
function liquidChoice(r, base, tMinC) {
  const sec = base.secondary;
  if (chance(r, 0.08)) {
    return { fluid: 'custom', conc: 30, custom: { label: '열매체유', rho: typed(uni(r, 780, 1100)), cp: typed(uni(r, 1.6, 3.2)), k: typed(uni(r, 0.1, 0.4)), mu1: typed(logu(r, 0.6, 60)), T1: 40, mu2: chance(r, 0.7) ? typed(logu(r, 0.3, 8)) : null, T2: 100 } };
  }
  if (tMinC > 2 && chance(r, 0.6)) return { fluid: 'water', conc: 30 };
  for (let k = 0; k < 12; k++) {
    const id = pick(r, ['MEG', 'MPG', 'MEA', 'MCA']);
    const conc = Math.round(uni(r, 10, id === 'MCA' ? 29 : 55));
    let f;
    try {
      f = makeSolution(sec, id, conc / 100);
    } catch {
      continue;
    }
    if (f.Tfreeze == null || f.Tfreeze - C0 < tMinC - 2) return { fluid: id, conc };
  }
  return { fluid: 'MEG', conc: 50 };
}

function liquidObject(block, base) {
  if (block.fluid === 'water') return makeWater(base.secondary);
  if (block.fluid === 'custom') return null;
  return makeSolution(base.secondary, block.fluid, block.conc / 100);
}

/** Density and specific heat of the chosen liquid near T (degC), for consistent flows. */
function liquidProps(block, base, TC) {
  if (block.fluid === 'custom') return { rho: block.custom.rho, cp: block.custom.cp * 1000 };
  const f = liquidObject(block, base);
  const p = f.props(TC + C0);
  return { rho: p.rho, cp: p.cp };
}

function plateState(r, base) {
  if (chance(r, 0.8)) return plateStateFromRecord(pick(r, base.plateRecords));
  const W = typed(uni(r, 60, 480), 3);
  const Lp = typed(Math.max(W * uni(r, 1.3, 4.5), 160), 3);
  const Dport = typed(Math.min(uni(r, 14, 0.36 * W), 150), 3);
  return {
    id: 'custom',
    W,
    Lp,
    Dport,
    b: typed(uni(r, 1.2, 4), 3),
    pitch: typed(uni(r, 5, 12), 3),
    t: typed(uni(r, 0.25, 0.6), 2),
    k: pick(r, [15, 16.3, 21]),
    pMax: pick(r, [null, 30, 45]),
    Lht: chance(r, 0.3) ? typed(Lp - Dport * uni(r, 0.8, 1.4), 3) : null,
    area: chance(r, 0.15) ? typed(1.17 * (W / 1000) * ((Lp - Dport) / 1000), 3) : null,
    Nmin: 4,
    Nmax: Math.round(uni(r, 40, 400)),
  };
}

function setFlow(block, kgs, rho, r) {
  block.flowUnit = pick(r, FLOW_UNITS);
  block.flow = typed(flowIn(kgs, block.flowUnit, rho));
}

/** Conditions a user could reasonably enter. */
export function plausibleState(r, base) {
  const s = defaultState(base.plateRecords);
  s.duty = pick(r, ['evaporator', 'condenser', 'liquid']);
  s.mode = pick(r, ['design', 'design', 'rating', 'performance']);
  s.flow = chance(r, 0.8) ? 'counter' : 'parallel';
  s.plate = plateState(r, base);
  s.betaSel = pick(r, ['H', 'H', 'M', 'L', 'custom']);
  s.beta = s.betaSel === 'custom' ? typed(uni(r, 10, 80), 3) : CHEVRON_PRESETS[s.betaSel];
  s.margin = chance(r, 0.7) ? pick(r, [0, 5, 10, 15, 20, 30]) : typed(uni(r, -20, 60), 3);
  s.evenOnly = chance(r, 0.8);
  const m = () => (chance(r, 0.75) ? 1 : typed(logu(r, 0.5, 2), 3));
  s.adv = { hHot: m(), hCold: m(), dpHot: m(), dpCold: m(), xDryout: chance(r, 0.6) ? 0.9 : typed(uni(r, 0.6, 1), 3), outer: pick(r, ['auto', 'auto', 'hot', 'cold']) };

  // a duty that suits the plate: target plate count and heat flux
  const p = s.plate;
  const aPlate = p.area ?? 1.17 * (p.W / 1000) * (((p.Lht ?? p.Lp - p.Dport)) / 1000);
  const nTarget = Math.round(uni(r, 8, Math.max(12, Math.min(p.Nmax, 200) * 0.8)));
  s.N = chance(r, 0.85) ? Math.max(4, nTarget + Math.round(uni(r, -4, 12))) : Math.round(uni(r, 3, p.Nmax));
  const Qw = (nTarget - 2) * aPlate * logu(r, 2500, s.duty === 'liquid' ? 45000 : 22000);
  const d = s.cases[s.duty];
  d.Qunit = pick(r, ['kW', 'kW', 'RT', 'kcalh']);
  d.Q = typed(Qw / CAP[d.Qunit]);
  d.basis = pick(r, ['Q', 'Q', 'hot', 'cold']);
  const foul = () => (chance(r, 0.75) ? 0 : typed(logu(r, 1e-5, 4e-4), 2));
  const dpMax = () => (chance(r, 0.4) ? null : typed(logu(r, 8, 150), 3));

  if (s.duty === 'evaporator') {
    const ref = d.ref;
    ref.fluid = pick(r, base.index).id;
    const f = getRefrigerant(ref.fluid);
    const lo = Math.max(-30, f.TdewMin - C0 + 3);
    const hi = Math.min(20, f.meta.Tcrit - C0 - 20, f.TdewMax - C0 - 3);
    ref.Tsat = typed(lo < hi ? uni(r, lo, hi) : lo, 3);
    const liq = d.liq;
    const tinC = ref.Tsat + uni(r, 4, 20);
    Object.assign(liq, liquidChoice(r, base, ref.Tsat - 1));
    liq.Tin = typed(tinC, 3);
    liq.Tout = typed(ref.Tsat + uni(r, 1.5, Math.max(1.6, liq.Tin - ref.Tsat - 1)), 3);
    if (!(liq.Tout < liq.Tin - 0.3)) liq.Tout = typed(liq.Tin - 0.5, 3);
    liq.given = pick(r, ['Tout', 'flow']);
    liq.foul = foul();
    liq.dpMax = dpMax();
    const lp = liquidProps(liq, base, liq.Tin);
    setFlow(liq, Qw / (lp.cp * (liq.Tin - liq.Tout)), lp.rho, r);
    ref.inlet = pick(r, ['x', 'x', 'Tliq']);
    ref.xIn = typed(uni(r, 0, 0.45), 2);
    ref.Tliq = typed(Math.min(ref.Tsat + uni(r, 8, 45), f.meta.Tcrit - C0 - 6), 3);
    ref.outlet = pick(r, ['SH', 'SH', 'SH', 'x']);
    ref.SH = typed(Math.max(0, Math.min(pick(r, [0, 3, 5, 8, uni(r, 0, 12)]), liq.Tin - ref.Tsat - 1.5)), 2);
    ref.xOut = typed(uni(r, Math.max(ref.xIn + 0.2, 0.5), 1), 2);
    ref.foul = foul();
    ref.dpMax = chance(r, 0.7) ? null : typed(logu(r, 10, 150), 3);
    const sat = f.sat(f.pDew(ref.Tsat + C0));
    const dh = sat.hlv * ((ref.outlet === 'x' ? ref.xOut : 1) - (ref.inlet === 'x' ? ref.xIn : 0.25)) + (ref.outlet === 'SH' ? sat.cpv * ref.SH : 0);
    ref.mdotUnit = pick(r, ['kgh', 'kgs']);
    ref.mdot = typed(flowIn(Qw / Math.max(dh, 1e3), ref.mdotUnit, 1));
  } else if (s.duty === 'condenser') {
    const ref = d.ref;
    ref.fluid = pick(r, base.index).id;
    const f = getRefrigerant(ref.fluid);
    const lo = Math.max(20, f.TdewMin - C0 + 3);
    const hi = Math.min(65, f.meta.Tcrit - C0 - 12, f.TdewMax - C0 - 3);
    ref.Tsat = typed(lo < hi ? uni(r, lo, hi) : Math.min(lo, hi), 3);
    ref.inlet = pick(r, ['T', 'T', 'SH', 'sat']);
    ref.SHin = typed(uni(r, 0, 50), 3);
    ref.Tgas = typed(ref.Tsat + uni(r, 0, 50), 3);
    const tGas = ref.inlet === 'T' ? ref.Tgas : ref.inlet === 'SH' ? ref.Tsat + ref.SHin : ref.Tsat;
    const liq = d.liq;
    const tinC = ref.Tsat - uni(r, 4, 25);
    Object.assign(liq, liquidChoice(r, base, tinC));
    liq.Tin = typed(tinC, 3);
    const top = chance(r, 0.15) ? Math.max(tGas - 2, ref.Tsat - 1) : ref.Tsat - 1;
    liq.Tout = typed(liq.Tin + uni(r, 1.5, Math.max(1.6, top - liq.Tin)), 3);
    liq.given = pick(r, ['Tout', 'flow']);
    liq.foul = foul();
    liq.dpMax = dpMax();
    const lp = liquidProps(liq, base, liq.Tin);
    setFlow(liq, Qw / (lp.cp * (liq.Tout - liq.Tin)), lp.rho, r);
    ref.outlet = pick(r, ['SC', 'SC', 'SC', 'x']);
    ref.SC = typed(Math.max(0, Math.min(pick(r, [0, 2, 3, 5, uni(r, 0, 10)]), ref.Tsat - liq.Tin - 1.5)), 2);
    ref.xOut = typed(uni(r, 0, 0.5), 2);
    ref.foul = foul();
    ref.dpMax = chance(r, 0.7) ? null : typed(logu(r, 10, 150), 3);
    const sat = f.sat(f.pDew(ref.Tsat + C0));
    const dh = sat.hlv * (1 - (ref.outlet === 'x' ? ref.xOut : 0)) + sat.cpv * (tGas - ref.Tsat) + (ref.outlet === 'SC' ? sat.cpl * ref.SC : 0);
    ref.mdotUnit = pick(r, ['kgh', 'kgs']);
    ref.mdot = typed(flowIn(Qw / Math.max(dh, 1e3), ref.mdotUnit, 1));
  } else {
    const hot = d.hot;
    const cold = d.cold;
    const thIn = uni(r, 15, 140);
    const tcIn = uni(r, Math.max(-20, thIn - 90), thIn - 6);
    Object.assign(hot, liquidChoice(r, base, tcIn));
    Object.assign(cold, liquidChoice(r, base, tcIn));
    hot.Tin = typed(thIn, 3);
    cold.Tin = typed(tcIn, 3);
    const span = hot.Tin - cold.Tin;
    if (s.flow === 'parallel' || chance(r, 0.5)) {
      // outlets on their own side of a dividing temperature (always possible in either arrangement)
      const mid = cold.Tin + uni(r, 0.3, 0.7) * span;
      hot.Tout = typed(mid + uni(r, 0.4, Math.max(0.5, hot.Tin - mid - 0.5)), 3);
      cold.Tout = typed(mid - uni(r, 0.4, Math.max(0.5, mid - cold.Tin - 0.5)), 3);
    } else {
      hot.Tout = typed(uni(r, cold.Tin + 1.5, hot.Tin - 1), 3);
      cold.Tout = typed(uni(r, cold.Tin + 1, hot.Tin - 1.5), 3);
    }
    if (!(hot.Tout < hot.Tin - 0.3)) hot.Tout = typed(hot.Tin - 0.5, 3);
    if (!(cold.Tout > cold.Tin + 0.3)) cold.Tout = typed(cold.Tin + 0.5, 3);
    for (const [b, dT] of [[hot, hot.Tin - hot.Tout], [cold, cold.Tout - cold.Tin]]) {
      b.given = pick(r, ['Tout', 'flow']);
      b.foul = foul();
      b.dpMax = dpMax();
      const lp = liquidProps(b, base, b.Tin);
      setFlow(b, Qw / (lp.cp * dT), lp.rho, r);
    }
  }
  return s;
}

// ── wild inputs ──────────────────────────────────────────────────────────────

function leafPaths(o, prefix, out) {
  for (const k of Object.keys(o)) {
    const v = o[k];
    const p = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object') leafPaths(v, p, out);
    else out.push(p);
  }
  return out;
}

const JUNK_TEXT = ['', 'bogus', 'water', 'R410A', 'x', 'T', 'SH', 'kW', 'kgs', 'null', '12,5', '１２', '__proto__', 'constructor'];

/** A plausible state with a few fields overwritten by junk, restored the way a saved form is. */
export function wildState(r, base) {
  const s = plausibleState(r, base);
  const active = [`cases.${s.duty}`, 'plate', 'adv', 'beta', 'N', 'margin', 'betaSel', 'flow', 'mode', 'evenOnly'];
  const paths = leafPaths(s, '', []).filter((p) => active.some((a) => p === a || p.startsWith(a + '.')));
  const n = 1 + Math.floor(r() * 3);
  const changed = [];
  let choiceTouched = false;
  for (let i = 0; i < n; i++) {
    const path = pick(r, paths);
    const keys = path.split('.');
    const last = keys.pop();
    const target = keys.reduce((o, k) => o[k], s);
    const v = target[last];
    let nv;
    if (typeof v === 'number' || v === null) {
      const x = v ?? 1;
      nv = pick(r, [0, -x, x * 1000, x / 1000, -1, 1e-12, 1e12, null, NaN, Infinity, -Infinity, x * uni(r, 0.2, 5), 0.5, 99, 273.15, x + 0.001, '5', undefined]);
    } else {
      // option lists and switches cannot hold junk in the form itself, only in a saved one
      choiceTouched = true;
      nv = typeof v === 'string' ? pick(r, JUNK_TEXT) : pick(r, [!v, null, 0, 'true']);
    }
    target[last] = nv;
    changed.push(`${path}=${String(nv)}`);
  }
  // what the page does with a saved form: unknown keys and wrong types fall back to defaults
  const restored = restoreState(JSON.parse(JSON.stringify(s, (k, val) => (typeof val === 'number' && !Number.isFinite(val) ? null : val))), base.plateRecords, knownOptions(base));
  // numbers typed into the form reach the calculation as they are; half of those runs skip the restore
  return { state: choiceTouched || chance(r, 0.5) ? restored : s, changed };
}

// ── invariants ───────────────────────────────────────────────────────────────

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const relErr = (a, b) => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-300);

/** Every number in an object tree must be finite; `allowNull` lists keys that may hold null. */
function finiteTree(o, path, bad, skip) {
  if (o === null || o === undefined) return;
  if (typeof o === 'number') {
    if (!Number.isFinite(o)) bad.push(`${path} = ${o}`);
    return;
  }
  if (typeof o !== 'object') return;
  if (ArrayBuffer.isView(o) || Array.isArray(o)) {
    for (let i = 0; i < o.length; i++) {
      const v = o[i];
      if (typeof v === 'number' && !Number.isFinite(v)) {
        bad.push(`${path}[${i}] = ${v}`);
        break;
      }
      if (v !== null && typeof v === 'object') finiteTree(v, `${path}[${i}]`, bad, skip);
    }
    return;
  }
  for (const k of Object.keys(o)) {
    if (skip.has(k)) continue;
    finiteTree(o[k], path ? `${path}.${k}` : k, bad, skip);
  }
}

const BAD_TEXT = /NaN|undefined|Infinity|∞|\[object|null/;

function textTree(o, path, bad) {
  if (typeof o === 'string') {
    if (BAD_TEXT.test(o)) bad.push(`${path}: "${o.slice(0, 80)}"`);
    return;
  }
  if (o === null || typeof o !== 'object') return;
  if (Array.isArray(o)) o.forEach((v, i) => textTree(v, `${path}[${i}]`, bad));
  else for (const k of Object.keys(o)) textTree(o[k], path ? `${path}.${k}` : k, bad);
}

/** Checks on a feasible rating result. Returns a list of violated invariants. */
export function checkResult(c, out) {
  const r = out.result;
  const bad = [];
  const fail = (msg) => bad.push(msg);
  const nonFinite = [];
  finiteTree(r, 'result', nonFinite, new Set(['geom', 'xIn', 'xOut', 'xh', 'xc']));
  if (nonFinite.length) fail(`non-finite numbers: ${nonFinite.slice(0, 4).join('; ')}`);
  for (const k of ['Q', 'Areq', 'Aavail', 'Uavg', 'mtd', 'qAvg']) if (!(r[k] > 0)) fail(`${k} is not positive: ${r[k]}`);
  if (bad.length) return bad;

  // definitions
  if (relErr(r.margin, r.Aavail / r.Areq - 1) > 1e-9 && Math.abs(r.margin - (r.Aavail / r.Areq - 1)) > 1e-9) fail('margin is not Aavail/Areq - 1');
  if (relErr(r.Q, r.Uavg * r.mtd * r.Areq) > 1e-9) fail(`Q != U·ΔT·A (${r.Q} vs ${r.Uavg * r.mtd * r.Areq})`);
  if (relErr(r.qAvg, r.Q / r.Areq) > 1e-9) fail('qAvg is not Q/Areq');
  const g = r.geom;
  if (relErr(r.Aavail, g.Atotal) > 1e-12) fail('Aavail differs from the geometry');
  if (g.channels.hot + g.channels.cold !== g.N - 1) fail(`channels ${g.channels.hot}+${g.channels.cold} != N-1 (${g.N - 1})`);
  if (Math.abs(g.channels.hot - g.channels.cold) > 1) fail('channel split differs by more than one');

  // zones
  const zQ = r.zones.reduce((a, z) => a + z.Q, 0);
  const zA = r.zones.reduce((a, z) => a + z.A, 0);
  if (relErr(zQ, r.Q) > 1e-9) fail(`zone duties sum to ${zQ}, Q = ${r.Q}`);
  if (relErr(zA, r.Areq) > 1e-9) fail(`zone areas sum to ${zA}, Areq = ${r.Areq}`);
  for (const z of r.zones) {
    if (!(z.Q > 0 && z.A > 0 && z.U > 0 && z.mtd > 0 && z.hHot > 0 && z.hCold > 0)) fail(`zone ${z.hot}/${z.cold} has a non-positive value`);
    if (z.U > Math.min(z.hHot, z.hCold) * (1 + 1e-9)) fail(`zone ${z.hot}/${z.cold}: U ${z.U} exceeds a film coefficient`);
  }

  // temperature profile: the hot stream is hotter everywhere, the closest approach is reported
  const pr = r.profile;
  let minDT = Infinity;
  for (let i = 0; i < pr.s.length; i++) minDT = Math.min(minDT, pr.Th[i] - pr.Tc[i]);
  if (!(minDT > 0)) fail(`temperatures cross: min(Th - Tc) = ${minDT}`);
  if (Math.abs(minDT - r.minApproach.dT) > 1e-9) fail(`minApproach ${r.minApproach.dT} differs from the profile ${minDT}`);
  for (let i = 1; i < pr.s.length; i++) if (!(pr.s[i] > pr.s[i - 1])) fail('mesh is not increasing');
  if (pr.s[0] !== 0 || pr.s[pr.s.length - 1] !== 1) fail('mesh does not span 0..1');
  if (Math.abs(pr.z[pr.z.length - 1] - 1) > 1e-9) fail('area coordinate does not end at 1');
  for (let i = 0; i < pr.q.length; i++) {
    if (!(pr.q[i] > 0 && pr.U[i] > 0)) fail('non-positive local flux or U');
    // wall temperatures lie between the two streams
    if (!(pr.Twh[i] >= pr.Twc[i] - 1e-9)) fail(`wall temperatures are inverted at segment ${i}`);
  }

  // each stream: heat balance, direction of change, pressure-drop bookkeeping
  for (const side of ['hot', 'cold']) {
    const st = r[side];
    const ref = c[side].fluid.kind === 'refrigerant';
    if (!(st.mdot > 0)) fail(`${side}: mass flow ${st.mdot}`);
    const dh = side === 'hot' ? st.hIn - st.hOut : st.hOut - st.hIn;
    // a stream that hardly changes (a duty tiny against its capacity) has an enthalpy difference of
    // only a few of the last digits of a double: the balance cannot close better than that
    const lost = (8 * Number.EPSILON * Math.max(Math.abs(st.hIn), Math.abs(st.hOut), 1)) / Math.max(Math.abs(dh), 1e-300);
    if (relErr(st.mdot * dh, r.Q) > 1e-9 + lost) fail(`${side}: m·Δh = ${st.mdot * dh}, Q = ${r.Q}`);
    if (!ref) {
      const f = c[side].fluid;
      const lostT = (8 * Number.EPSILON * Math.max(st.Tin, st.Tout)) / Math.max(Math.abs(st.Tin - st.Tout), 1e-300);
      if (relErr(st.mdot * Math.abs(f.h(st.Tin) - f.h(st.Tout)), r.Q) > 1e-7 + lost + lostT) fail(`${side}: liquid heat balance from temperatures is off`);
      if (side === 'hot' ? !(st.Tout < st.Tin) : !(st.Tout > st.Tin)) fail(`${side}: liquid temperature changes the wrong way`);
    } else {
      if (!(st.pIn > 0 && st.pOut > 0)) fail(`${side}: refrigerant pressure`);
      if (Math.abs(st.pIn - st.pOut - st.dp.total) > Math.max(2, 1e-4 * Math.abs(st.dp.total)) && r.converged) fail(`${side}: pIn - pOut = ${st.pIn - st.pOut}, Δp total = ${st.dp.total}`);
    }
    const d = st.dp;
    if (Math.abs(d.friction + d.accel + d.static + d.portIn + d.portOut - d.total) > 1e-6 * Math.max(1, Math.abs(d.total))) fail(`${side}: Δp parts do not add up`);
    if (Math.abs(d.port - d.portIn - d.portOut) > 1e-9 * Math.max(1, d.port)) fail(`${side}: port Δp parts do not add up`);
    if (!(d.friction > 0 && d.portIn > 0 && d.portOut > 0)) fail(`${side}: friction or port loss is not positive`);
    if (!ref && Math.abs(d.accel) > 0.02 * d.friction + 1) fail(`${side}: liquid acceleration term ${d.accel} is not negligible`);
    if (!ref && d.static !== 0) fail(`${side}: static head counted for a liquid`);
    if (!(st.hAvg > 0 && st.G > 0 && st.ReMin > 0 && st.ReMax >= st.ReMin)) fail(`${side}: film coefficient / G / Re`);
    if (!(st.TwallMax >= st.TwallMin)) fail(`${side}: wall temperature range`);
    if (st.nCh !== g.channels[side]) fail(`${side}: channel count`);
    if (relErr(st.G, st.mdot / (st.nCh * g.Ach)) > 1e-12) fail(`${side}: G is not m/(n·A)`);
  }
  // quality moves one way along a refrigerant stream
  for (const [key, side] of [['xh', 'hot'], ['xc', 'cold']]) {
    if (c[side].fluid.kind !== 'refrigerant') continue;
    const xs = pr[key];
    const dirn = side === 'hot' ? -1 : c.flow === 'parallel' ? 1 : -1; // change of x with s
    for (let i = 1; i < xs.length; i++) {
      if (xs[i] == null || xs[i - 1] == null) continue;
      if ((xs[i] - xs[i - 1]) * dirn < -1e-9) {
        fail(`${side}: quality is not monotonic along the exchanger`);
        break;
      }
    }
  }
  return bad;
}

/** Numbers of a built case that are not finite (the calculation must never be handed one). */
function caseNumbers(c) {
  const bad = [];
  const chk = (name, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) bad.push(`${name} = ${v}`);
  };
  for (const [k, v] of Object.entries(c.plate)) chk(`plate.${k}`, v);
  for (const k of ['beta', 'N', 'Q', 'margin']) chk(k, c[k]);
  for (const side of ['hot', 'cold']) {
    chk(`fouling.${side}`, c.fouling[side]);
    chk(`dpMax.${side}`, c.dpMax[side]);
    for (const k of ['Tin', 'Tout', 'mdot', 'Tsat']) chk(`${side}.${k}`, c[side][k]);
    chk(`${side}.inlet`, c[side].inlet?.value);
    chk(`${side}.outlet`, c[side].outlet?.value);
  }
  for (const [k, v] of Object.entries(c.mult)) chk(`mult.${k}`, v);
  for (const [k, v] of Object.entries(c.options)) chk(`options.${k}`, v);
  return bad;
}

const hashResult = (r) =>
  r.feasible ? [r.Q, r.Areq, r.Uavg, r.margin, r.hot.dp.total, r.cold.dp.total, r.hot.Tout, r.cold.Tout, r.iterations].map((v) => v.toPrecision(15)).join('|') : `infeasible:${r.reason}`;

/**
 * Run one state through the whole pipeline and check it.
 * Returns { kind: 'ok' | 'infeasible' | 'rejected' | 'FAIL', failures: [...], ... }.
 * opts.deep adds the slower cross-checks (brute-force minimality, scan, chevron-angle comparison);
 * opts.compare adds every angle of the angle comparison and the plate comparison.
 */
export async function runState(state, base, opts = {}) {
  const failures = [];
  const fail = (m) => failures.push(m);
  let c;
  let out;
  try {
    c = await buildCase(state, base);
    const strange = caseNumbers(c);
    if (strange.length) return { kind: 'FAIL', failures: [`the form passed a number that is not finite on to the calculation: ${strange.join(', ')}`] };
    out = solveCase(c);
  } catch (e) {
    const known = e instanceof RangeError || e?.name === 'SpecError';
    if (known && typeof e.message === 'string' && e.message.length > 3 && /[가-힣]/.test(e.message) && !BAD_TEXT.test(e.message)) return { kind: 'rejected', message: e.message, failures };
    return { kind: 'FAIL', failures: [`${known ? 'bad message' : 'unexpected ' + (e?.name ?? typeof e)}: ${e?.message}\n${String(e?.stack ?? '').split('\n').slice(1, 4).join('\n')}`] };
  }
  let notes;
  let vm;
  let text;
  try {
    notes = assess(c, out);
    vm = describe(c, out, notes);
    text = textReport(vm);
  } catch (e) {
    return { kind: 'FAIL', failures: [`report stage threw ${e?.name}: ${e?.message}\n${String(e?.stack ?? '').split('\n').slice(1, 4).join('\n')}`] };
  }
  const r = out.result;
  const badText = [];
  textTree(vm, 'vm', badText);
  if (BAD_TEXT.test(text)) badText.push(`text report: ${text.split('\n').find((l) => BAD_TEXT.test(l))}`);
  if (badText.length) fail(`blank or broken text: ${badText.slice(0, 3).join('; ')}`);
  for (const n of notes) if (!['error', 'warn', 'info'].includes(n.level) || !n.text) fail(`bad note ${JSON.stringify(n)}`);

  if (!r.feasible) {
    if (!r.reason || !r.message || !/[가-힣]/.test(r.message)) fail(`infeasible result without a proper message: ${JSON.stringify({ reason: r.reason, message: r.message })}`);
    if (vm.feasible !== false) fail('view model calls an infeasible result feasible');
    if (!notes.some((n) => n.level === 'error')) fail('infeasible result without an error note');
    return { kind: failures.length ? 'FAIL' : 'infeasible', reason: r.reason, failures, c, out };
  }

  failures.push(...checkResult(c, out));
  try {
    const spec = tqSpec(c, r);
    if (spec.xs.length !== r.profile.s.length) fail('T-Q chart: wrong number of points');
    let badPoint = false;
    for (const sr of spec.series) for (const p of sr.points) if (p && !(isNum(p[0]) && isNum(p[1]))) badPoint = true;
    if (badPoint) fail('T-Q chart: non-finite point');
    if (!(isNum(spec.pinch.x) && isNum(spec.pinch.y0) && spec.pinch.y1 > spec.pinch.y0)) fail('T-Q chart: closest approach marker');
    const tipText = [];
    for (const i of [0, spec.xs.length >> 1, spec.xs.length - 1]) textTree(spec.tooltip(i), `tooltip(${i})`, tipText);
    textTree(spec.table.rows, 'table', tipText);
    textTree([spec.label, spec.legend, spec.bands], 'labels', tipText);
    if (tipText.length) fail(`T-Q chart text: ${tipText.slice(0, 2).join('; ')}`);
  } catch (e) {
    fail(`T-Q chart spec threw ${e?.name}: ${e?.message}`);
  }

  // mode-specific
  if (out.mode === 'design') {
    const Ns = candidateCounts(c);
    if (!Ns.includes(out.N)) fail(`design returned N=${out.N}, not a candidate`);
    const ok = meets(c, r).ok && r.converged === true;
    if (out.found !== ok) fail(`design: found=${out.found} but the result ${ok ? 'meets the requirements and converged' : 'does not meet the requirements or did not converge'}`);
    if (!out.found && r.feasible && !['thermal', 'pressure-drop', 'convergence'].includes(out.limiting)) fail(`design: no solution, limiting=${out.limiting}`);
    if (!out.found && r.feasible && !notes.some((n) => n.code === 'no-solution')) fail('design: no solution but no note says so');
    if (out.found && c.evenOnly && out.N % 2 !== 0) fail('design returned an odd count with even-only set');
    if (opts.deep) {
      // brute force: the smallest passing count over the whole range
      let first = null;
      let anyPass = false;
      for (const N of Ns) {
        const p = ratePoint(c, out.prob, N);
        if (p.ok) {
          anyPass = true;
          if (first == null) first = N;
          if (!out.found) break;
          if (N >= out.N) break;
        }
      }
      if (out.found && first !== out.N) fail(`design is not minimal: returned ${out.N}, smallest passing count is ${first}`);
      if (!out.found && anyPass) fail(`design reports no solution but N=${first} passes`);
    }
  } else if (out.mode === 'rating') {
    if (out.N !== c.N) fail('rating changed the plate count');
    const chk = meets(c, r);
    if (chk.ok !== out.check.ok) fail('rating check is inconsistent');
  } else {
    if (out.found) {
      // the duty ends where the area is used up (margin 0), or earlier where the temperatures meet
      const areaLimited = Math.abs(r.margin) <= 2e-4;
      const temperatureLimited = r.margin > 0 && r.minApproach.dT < 0.3;
      if (!areaLimited && !temperatureLimited) fail(`performance: margin at the solution is ${r.margin} with a closest approach of ${r.minApproach.dT} K`);
      if (temperatureLimited && !areaLimited && !notes.some((n) => n.code === 'temperature-limited')) fail('performance: temperature-limited duty is not explained in the notes');
      if (!(r.Q <= out.Qmax * (1 + 1e-9))) fail(`performance: Q ${r.Q} above the bound ${out.Qmax}`);
    }
  }

  // the same case again gives the same numbers (nothing is carried over between runs)
  try {
    const again = solveCase(c);
    if (hashResult(again.result) !== hashResult(r) || again.N !== out.N) fail('second run of the same case gives different numbers');
  } catch (e) {
    fail(`second run threw ${e?.name}: ${e?.message}`);
  }

  if (opts.deep && out.mode !== 'performance') {
    try {
      const counts = scanCounts(c, out.N);
      if (!counts.includes(out.N) && candidateCounts(c).includes(out.N)) fail('scan does not contain the selected count');
      for (let i = 1; i < counts.length; i++) if (!(counts[i] > counts[i - 1])) fail('scan counts are not increasing');
      const at = ratePoint(c, out.prob, out.N);
      if (at.feasible && relErr(at.margin, r.margin) > 1e-9) fail('scan point at the selected count differs from the result');
      // the two charts over the plate count: an axis that can be drawn, whatever the limits are
      const few = [counts[0], out.N, counts[counts.length - 1]].filter((N, i, a) => a.indexOf(N) === i).sort((a, b) => a - b);
      const points = few.map((N) => (N === out.N ? at : ratePoint(c, out.prob, N)));
      // a chart specification: an axis that can be drawn, whatever the limits are, and text that can be shown
      const chartOk = (what, spec, texts) => {
        const ys = spec.series.flatMap((sr) => sr.points.filter(Boolean).map((p) => p[1]));
        if (!ys.every(isNum)) fail(`${what}: a point is not finite`);
        const axis = valueAxis(ys, { include: spec.y.include, floor: spec.y.floor, refs: spec.hRefs });
        if (!(isNum(axis.lo) && isNum(axis.hi) && axis.hi > axis.lo)) fail(`${what}: axis ${axis.lo} .. ${axis.hi}`);
        if (ys.length && !(axis.lo <= Math.min(...ys) && axis.hi >= Math.max(...ys))) fail(`${what}: the axis cuts off a point`);
        for (const ref of axis.refs) if (ref.place === 'line' && !(ref.y >= axis.lo && ref.y <= axis.hi)) fail(`${what}: reference line ${ref.y} is outside the axis`);
        const chartText = [];
        textTree(texts, what, chartText);
        if (chartText.length) fail(`${what} text: ${chartText.slice(0, 2).join('; ')}`);
      };
      for (const [name, spec] of Object.entries(scanSpecs(c, out, points))) chartOk(`${name} chart over the plate count`, spec, [spec.hRefs, spec.table.rows, spec.tooltip(0)]);

      // The chevron-angle comparison: the row of the case's own angle repeats the result, every row is
      // complete or says why not, and the sentence and the two charts made of the rows can be shown.
      const angles = opts.compare ? sweepAngles(c.beta) : [...new Set([30, 47.5, 65, c.beta])].sort((a, b) => a - b);
      const arows = angles.map((b) => angleRow(c, b, out.prob));
      const own = arows.find((x) => x.beta === c.beta);
      if (!own) fail('angle comparison: the angle of the case is not among the rows');
      else {
        const same = own.feasible === r.feasible && own.N === out.N && (!r.feasible || (own.margin === r.margin && own.area === r.Aavail && own.dpHot === r.hot.dp.total && own.dpCold === r.cold.dp.total && own.U === r.Uavg));
        if (!same) fail(`angle comparison: the row of the present angle (${own.N} plates, margin ${own.margin}) differs from the result (${out.N} plates, margin ${r.margin})`);
        const meetsCase = out.mode === 'design' ? out.found : out.check.ok && r.converged === true;
        if (own.found !== meetsCase) fail(`angle comparison: the row of the present angle says ${own.found}, the result ${meetsCase}`);
      }
      for (const row of arows) {
        if (row.feasible && !(isNum(row.margin) && isNum(row.dpHot) && isNum(row.dpCold) && row.U > 0 && row.area > 0 && Number.isInteger(row.N) && row.N >= 3)) fail(`angle row ${row.beta} is incomplete`);
        if (row.found && !row.feasible) fail(`angle row ${row.beta} is marked as a solution without a result`);
        if (!row.found && !row.limiting) fail(`angle row ${row.beta} gives no reason`);
        if (out.mode === 'rating' && row.N !== c.N && row.limiting !== 'spec') fail(`angle row ${row.beta}: a rating changed the plate count`);
      }
      const fewest = fewestPlates(arows);
      const solved = arows.filter((x) => x.found);
      if (fewest.some((x) => !x.found) || (solved.length > 0) !== (fewest.length > 0) || solved.some((x) => x.N < fewest[0].N)) fail('angle comparison: the rows with the fewest plates are not the fewest');
      const sentence = angleFinding(c, arows);
      if (!(typeof sentence === 'string' && sentence.length > 8 && /[가-힣]/.test(sentence)) || BAD_TEXT.test(sentence)) fail(`angle comparison: finding "${sentence}"`);
      for (const [name, spec] of Object.entries(angleSpecs(c, arows))) chartOk(`${name} chart over the chevron angle`, spec, [spec.hRefs ?? [], arows.map((_, i) => spec.tooltip(i)), spec.marks, spec.empty]);
      if (opts.compare) {
        const rows = base.plates.map((p) => designRow(c, p));
        const best = bestRow(rows);
        for (const row of rows) {
          if (row.found && !(row.area > 0 && isNum(row.margin) && isNum(row.dpHot) && isNum(row.dpCold) && row.N >= 4)) fail(`comparison row ${row.plate.id} is incomplete`);
          if (!row.found && !row.limiting) fail(`comparison row ${row.plate.id} gives no reason`);
        }
        if (best && rows.some((x) => x.found && x.area < best.area)) fail('comparison: best row is not the smallest area');
      }
    } catch (e) {
      fail(`scan / comparison threw ${e?.name}: ${e?.message}\n${String(e?.stack ?? '').split('\n').slice(1, 4).join('\n')}`);
    }
  }
  return { kind: failures.length ? 'FAIL' : 'ok', failures, c, out, notes };
}

// ── extreme numbers, field by field ──────────────────────────────────────────

/** What a number field can be made to hold: the ends of the double range, and large and small ordinary numbers. */
export const EXTREMES = [1e308, -1e308, Number.MAX_VALUE, 1e300, 1e-300, 5e-324, 1e-320, 1e15, -1e15, 1e6, 1e-6, 1e-12];

/** Form states in which every number field is in use at least once: three per refrigerant duty, two for liquid–liquid, for each mode. */
function variantStates(base, duties, modes) {
  const list = [];
  for (const duty of duties) {
    for (const mode of modes) {
      for (const v of duty === 'liquid' ? ['a', 'b'] : ['a', 'b', 'c']) {
        const s = defaultState(base.plateRecords);
        s.duty = duty;
        s.mode = mode;
        const d = s.cases[duty];
        if (duty === 'liquid') {
          if (v === 'b') {
            Object.assign(d.hot, { fluid: 'custom', given: 'flow' });
            d.cold.fluid = 'MEG';
            d.basis = 'hot';
            s.plate.id = 'custom';
          }
        } else if (v === 'b') {
          Object.assign(d.liq, { fluid: 'custom', given: 'flow' });
          d.basis = duty === 'evaporator' ? 'cold' : 'hot';
          Object.assign(d.ref, { inlet: duty === 'evaporator' ? 'Tliq' : 'SH', outlet: 'x' });
          s.plate.id = 'custom';
        } else if (v === 'c') {
          d.liq.fluid = 'MPG';
          d.basis = duty === 'evaporator' ? 'hot' : 'cold';
          Object.assign(d.ref, { inlet: duty === 'evaporator' ? 'x' : 'sat', dpMax: 30 });
          s.betaSel = 'custom';
        }
        list.push({ name: `${duty}/${mode}/${v}`, state: s });
      }
    }
  }
  return list;
}

/**
 * Every number field of the form holding every value of `values` in turn, in the states of
 * variantStates(). Yields { label, state }: the state is restored the way the page restores a saved form.
 */
export function* extremeStates(base, { duties = ['evaporator', 'condenser', 'liquid'], modes = ['design', 'rating', 'performance'], values = EXTREMES } = {}) {
  const known = knownOptions(base);
  for (const { name, state } of variantStates(base, duties, modes)) {
    const live = [`cases.${state.duty}.`, 'plate.', 'adv.'];
    const paths = leafPaths(state, '', []).filter((p) => {
      const v = p.split('.').reduce((o, k) => o[k], state);
      return (typeof v === 'number' || v === null) && (live.some((a) => p.startsWith(a)) || ['beta', 'N', 'margin'].includes(p));
    });
    for (const path of paths) {
      for (const x of values) {
        const s = JSON.parse(JSON.stringify(state));
        const keys = path.split('.');
        const last = keys.pop();
        keys.reduce((o, k) => o[k], s)[last] = x;
        yield { label: `${name} ${path.replace(`cases.${state.duty}.`, '')} = ${x}`, state: restoreState(JSON.parse(JSON.stringify(s)), base.plateRecords, known) };
      }
    }
  }
}

/** Runs extremeStates() through runState(). Returns { runs, tally, fails: [{ label, failures }] }. */
export async function runExtremes(base, opts = {}) {
  const tally = { ok: 0, infeasible: 0, rejected: 0, FAIL: 0 };
  const fails = [];
  let runs = 0;
  for (const { label, state } of extremeStates(base, opts)) {
    runs++;
    let res;
    try {
      res = await runState(state, base, { deep: opts.deep === true });
    } catch (e) {
      res = { kind: 'FAIL', failures: [`threw ${e?.name}: ${e?.message}`] };
    }
    tally[res.kind]++;
    if (res.kind === 'FAIL') fails.push({ label, failures: res.failures });
  }
  return { runs, tally, fails };
}

/** The state that runBatch() generates at `index` for a seed (to reproduce a reported failure). */
export function stateAt(seed, index, base, wildShare = 0.4) {
  const r = makeRng(seed);
  for (let i = 0; ; i++) {
    const wild = r() < wildShare;
    const made = wild ? wildState(r, base) : { state: plausibleState(r, base), changed: null };
    if (i === index) return { ...made, wild };
  }
}

/** Run `count` generated states from a seed. onFail(info) is called for each failure. */
export async function runBatch({ seed, count, base, wildShare = 0.4, deepEvery = 6, compareEvery = 40, onFail }) {
  const r = makeRng(seed);
  const tally = { ok: 0, infeasible: 0, rejected: 0, FAIL: 0, byDuty: {}, notFound: 0, unconverged: 0, unconvergedAt: [], temperatureLimited: 0, reasons: {}, messages: {} };
  for (let i = 0; i < count; i++) {
    const wild = r() < wildShare;
    let state;
    let changed = null;
    if (wild) ({ state, changed } = wildState(r, base));
    else state = plausibleState(r, base);
    const res = await runState(state, base, { deep: i % deepEvery === 0, compare: i % compareEvery === 0 });
    tally[res.kind]++;
    if (res.kind === 'ok') {
      const key = `${state.duty}/${state.mode}`;
      tally.byDuty[key] = (tally.byDuty[key] ?? 0) + 1;
      if (res.out.mode === 'design' && !res.out.found) tally.notFound++;
      if (!res.out.result.converged) {
        tally.unconverged++;
        if (tally.unconvergedAt.length < 40) tally.unconvergedAt.push(i);
      }
      if (res.notes.some((n) => n.code === 'temperature-limited')) tally.temperatureLimited++;
    } else if (res.kind === 'infeasible') tally.reasons[res.reason] = (tally.reasons[res.reason] ?? 0) + 1;
    else if (res.kind === 'rejected') {
      const key = res.message.replace(/[-−]?\d[\d.,]*/g, '#').slice(0, 60);
      tally.messages[key] = (tally.messages[key] ?? 0) + 1;
    }
    if (res.kind === 'FAIL') onFail?.({ seed, index: i, wild, changed, state, failures: res.failures });
  }
  return tally;
}
