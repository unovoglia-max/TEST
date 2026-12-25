// Engineering layer on top of rateExchanger(): turns a user-level case into
// stream specifications and runs the three calculation modes
//   design       smallest plate count that meets margin and pressure-drop limits
//   rating       margin and pressure drops of a given plate count for a given duty
//   performance  duty actually reached by a given plate count (inlet states and flows fixed)
//
// A case (all SI: K, Pa, W, kg/s, m):
// {
//   duty: 'liquid' | 'evaporator' | 'condenser',
//   mode: 'design' | 'rating' | 'performance',
//   flow: 'counter' | 'parallel',
//   plate, beta, N,                       plate record (geometry.js), chevron angle, plate count
//   Q,                                    duty or null
//   hot, cold:                            one entry per stream
//     liquid       { fluid, Tin, Tout | null, mdot | null }
//     refrigerant  { fluid, Tsat, inlet: {kind, value}, outlet: {kind, value}, mdot | null }
//                  evaporator (cold side): Tsat = dew temperature at the OUTLET,
//                     inlet {kind:'x'} or {kind:'Tliq'} (liquid temperature before the expansion valve),
//                     outlet {kind:'SH'} or {kind:'x'}
//                  condenser (hot side): Tsat = dew temperature at the INLET,
//                     inlet {kind:'T'} | {kind:'SH'} | {kind:'x'}, outlet {kind:'SC'} | {kind:'x'}
//   fouling: { hot, cold }, margin, dpMax: { hot, cold }, mult, options, outerSide, evenOnly
// }

import { makeGeometry } from './geometry.js';
import { rateExchanger } from './exchanger.js';
import { AMALFI_BETA_MAX } from './correlations.js';
import { solveBracketed, K0 } from './util.js';

const fmt = (v, d = 1) => v.toFixed(d);

export class SpecError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SpecError';
  }
}

const isRef = (s) => s.fluid.kind === 'refrigerant';
const SIDE_KO = { hot: '고온측', cold: '저온측' };

function outerSideOf(c) {
  if (c.outerSide === 'hot' || c.outerSide === 'cold') return c.outerSide;
  // the secondary liquid surrounds the refrigerant; liquid/liquid: cold side outside
  return c.duty === 'evaporator' ? 'hot' : 'cold';
}

export function geometryFor(c, N) {
  return makeGeometry(c.plate, c.beta, N, outerSideOf(c));
}

function refrigerantStream(c, side) {
  const s = c[side];
  const f = s.fluid;
  if (!(s.Tsat > 0)) throw new SpecError('냉매 포화온도가 지정되지 않았습니다.');
  const pRef = f.pDew(s.Tsat);
  const evap = side === 'cold';
  let inSpec = s.inlet;
  if (evap && s.inlet.kind === 'Tliq') {
    // isenthalpic expansion of liquid at the given temperature
    const Tb = f.sat(pRef).Tbub;
    // equal temperatures (no flash gas) are allowed; the margin keeps rounding from deciding
    if (s.inlet.value < Tb - 1e-6) throw new SpecError('팽창밸브 전 액온도가 증발온도(기포점)보다 낮습니다.');
    const liq = f.liquidAtT(s.inlet.value);
    // Above the saturated-liquid table (a few kelvin below the critical point) the enthalpy would be
    // a constant-cp guess, and above the critical temperature it is not set by temperature at all.
    if (liq.extrapolated) {
      throw new SpecError(
        `팽창밸브 전 액온도 ${fmt(s.inlet.value - K0, 2)} °C 가 ${f.id} 물성 데이터의 액체 범위(최고 ${fmt(f.TbubMax - K0, 2)} °C)를 벗어났습니다.` +
          (f.id === 'R744' ? ' CO₂ 초임계(가스쿨러) 운전은 계산할 수 없습니다.' : ''),
      );
    }
    inSpec = { kind: 'h', value: liq.h };
  }
  if (!evap && s.inlet.kind === 'T') {
    // A discharge-gas temperature is the superheat above the condensing dew point as typed. Comparing
    // it with a dew point recomputed from the nozzle pressure would let rounding (1e-12 K) decide
    // between saturated vapour and saturated liquid when the two temperatures are equal.
    const sh = s.inlet.value - s.Tsat;
    if (sh < 0) throw new SpecError('응축기 냉매 입구온도가 응축온도(이슬점)보다 낮습니다. 과열 증기 온도를 입력하세요.');
    inSpec = { kind: 'SH', value: sh };
  }
  return { fluid: f, mdot: s.mdot ?? null, inSpec, outSpec: s.outlet, pRef, pRefAt: evap ? 'out' : 'in' };
}

function liquidStream(s, mdot, Tout) {
  return {
    fluid: s.fluid,
    mdot,
    inSpec: { kind: 'T', value: s.Tin },
    outSpec: Tout != null ? { kind: 'T', value: Tout } : null,
    pRef: null,
    pRefAt: 'in',
  };
}

function checkLiquidInputs(s, side) {
  if (!(s.Tin > 0)) throw new SpecError(`${SIDE_KO[side]} 입구온도가 지정되지 않았습니다.`);
  if (s.Tout != null) {
    if (side === 'hot' && !(s.Tout < s.Tin)) throw new SpecError('고온측 출구온도는 입구온도보다 낮아야 합니다.');
    if (side === 'cold' && !(s.Tout > s.Tin)) throw new SpecError('저온측 출구온도는 입구온도보다 높아야 합니다.');
  }
  if (s.mdot != null && !(s.mdot > 0)) throw new SpecError(`${SIDE_KO[side]} 유량은 0보다 커야 합니다.`);
}

/**
 * Resolve the duty specification of a design / rating case into the two
 * stream specifications and the duty for rateExchanger().
 * Exactly as many values must be given as the heat balance needs.
 */
export function buildProblem(c) {
  if (c.duty === 'liquid' && (isRef(c.hot) || isRef(c.cold))) throw new SpecError('액-액 계산에는 양쪽 모두 액체를 선택해야 합니다.');
  if (c.duty === 'evaporator' && (!isRef(c.cold) || isRef(c.hot))) throw new SpecError('증발기: 저온측이 냉매, 고온측이 2차 유체여야 합니다.');
  if (c.duty === 'condenser' && (!isRef(c.hot) || isRef(c.cold))) throw new SpecError('응축기: 고온측이 냉매, 저온측이 2차 유체여야 합니다.');
  let Q = c.Q != null && c.Q > 0 ? c.Q : null;
  const spec = {};
  const liquids = ['hot', 'cold'].filter((k) => !isRef(c[k]));
  const refs = ['hot', 'cold'].filter((k) => isRef(c[k]));
  for (const k of liquids) checkLiquidInputs(c[k], k);
  for (const k of refs) spec[k] = refrigerantStream(c, k);

  const full = liquids.filter((k) => c[k].Tout != null && c[k].mdot != null);
  const none = liquids.filter((k) => c[k].Tout == null && c[k].mdot == null);
  if (none.length) {
    throw new SpecError(`${SIDE_KO[none[0]]}: 출구온도와 유량 중 하나는 입력해야 합니다.`);
  }
  const refWithFlow = refs.filter((k) => c[k].mdot != null);

  if (Q != null) {
    if (full.length) {
      throw new SpecError(`조건 과다: 용량을 입력했다면 ${SIDE_KO[full[0]]}의 출구온도와 유량 중 하나는 '자동'으로 두어야 합니다.`);
    }
    if (refWithFlow.length) throw new SpecError("조건 과다: 용량을 입력했다면 냉매 유량은 '자동'으로 두어야 합니다.");
    for (const k of liquids) spec[k] = liquidStream(c[k], c[k].mdot ?? null, c[k].Tout ?? null);
  } else {
    const drivers = full.length + refWithFlow.length;
    if (drivers === 0) {
      throw new SpecError("조건 부족: 용량이 '자동'이면 한쪽 유체의 유량과 출구온도(냉매는 유량)를 모두 입력해야 합니다.");
    }
    if (drivers > 1) {
      throw new SpecError("조건 과다: 용량이 '자동'일 때 유량과 출구 조건을 모두 입력할 수 있는 쪽은 하나뿐입니다.");
    }
    if (full.length) {
      const k = full[0];
      const s = c[k];
      Q = s.mdot * Math.abs(s.fluid.h(s.Tin) - s.fluid.h(s.Tout));
      spec[k] = liquidStream(s, s.mdot, null);
      for (const o of liquids) if (o !== k) spec[o] = liquidStream(c[o], c[o].mdot ?? null, c[o].Tout ?? null);
    } else {
      // the refrigerant mass flow fixes the duty inside the solver (enthalpies depend on pressure)
      for (const k of liquids) spec[k] = liquidStream(c[k], c[k].mdot ?? null, c[k].Tout ?? null);
    }
  }
  return { Q, hot: spec.hot, cold: spec.cold };
}

function rate(c, N, prob) {
  const geom = geometryFor(c, N);
  return rateExchanger({
    geom,
    flow: c.flow,
    Q: prob.Q,
    hot: prob.hot,
    cold: prob.cold,
    fouling: c.fouling,
    mult: c.mult,
    options: c.options,
  });
}

/** Does a rating result satisfy the margin and pressure-drop requirements of the case? */
export function meets(c, r) {
  if (!r.feasible) return { ok: false, thermal: false, dpHot: true, dpCold: true };
  const thermal = r.margin >= (c.margin ?? 0) - 1e-9;
  const dpHot = !(c.dpMax?.hot > 0) || r.hot.dp.total <= c.dpMax.hot;
  const dpCold = !(c.dpMax?.cold > 0) || r.cold.dp.total <= c.dpMax.cold;
  return { ok: thermal && dpHot && dpCold, thermal, dpHot, dpCold };
}

/**
 * Plate counts considered in design mode: the plate's own range (never fewer than 3 plates, which
 * make one channel a side), even counts only unless the case says otherwise. Can be empty: an odd
 * range of one count with even counts asked for.
 */
export function candidateCounts(c) {
  const lo = Math.max(Math.ceil(c.plate.Nmin ?? 4), 3);
  const hi = Math.floor(c.plate.Nmax ?? 200);
  const out = [];
  const even = c.evenOnly !== false;
  for (let N = lo; N <= hi; N++) if (!even || N % 2 === 0) out.push(N);
  return out;
}

/** A plate count is accepted only when its calculation settled: an unsettled iteration can show a margin it does not have. */
const accepted = (r, check) => check.ok && r.converged === true;

function summarise(N, r, check) {
  if (!r.feasible) return { N, feasible: false, ok: false, reason: r.reason, message: r.message };
  return {
    N,
    feasible: true,
    ok: accepted(r, check),
    converged: r.converged,
    thermal: check.thermal,
    dpHotOk: check.dpHot,
    dpColdOk: check.dpCold,
    margin: r.margin,
    Areq: r.Areq,
    Aavail: r.Aavail,
    U: r.Uavg,
    dpHot: r.hot.dp.total,
    dpCold: r.cold.dp.total,
    Q: r.Q,
  };
}

/**
 * Design: smallest plate count that satisfies the case with a converged
 * calculation. Margin grows and pressure drop falls with the plate count, so
 * a binary search is used and the neighbourhood of the result is checked
 * afterwards.
 */
export function designPlates(c, prob = buildProblem(c)) {
  const Ns = candidateCounts(c);
  if (!Ns.length) {
    throw new SpecError(
      `판 수 범위 ${c.plate.Nmin ?? 4}~${c.plate.Nmax ?? 200}매 안에 ${c.evenOnly !== false ? '짝수 ' : ''}판 수가 없습니다. 판 수 범위를 넓히거나 "짝수 판 수만" 설정을 끄세요.`,
    );
  }
  const cache = new Map();
  const evalAt = (i) => {
    if (!cache.has(i)) {
      const r = rate(c, Ns[i], prob);
      const check = meets(c, r);
      cache.set(i, { r, check, pass: accepted(r, check) });
    }
    return cache.get(i);
  };
  let lo = 0;
  let hi = Ns.length - 1;
  let found = -1;
  if (evalAt(hi).pass) {
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (evalAt(mid).pass) hi = mid;
      else lo = mid + 1;
    }
    found = lo;
    // guard against small non-monotonic steps (regime changes)
    while (found > 0 && evalAt(found - 1).pass) found--;
  } else {
    // not monotonic or simply impossible: look for any passing count from the top
    for (let i = Ns.length - 2; i >= 0 && i >= Ns.length - 12; i--) {
      if (evalAt(i).pass) found = i;
    }
  }
  const idx = found >= 0 ? found : Ns.length - 1;
  const { r, check } = evalAt(idx);
  let limiting = null;
  if (found < 0) {
    if (!r.feasible) limiting = r.reason;
    else if (!check.thermal) limiting = 'thermal';
    else if (!check.ok) limiting = 'pressure-drop';
    else limiting = 'convergence';
  }
  // what rules out the next smaller count: tells whether area or pressure drop sets the size
  let below = null;
  if (found > 0) {
    const prev = evalAt(found - 1);
    below = { N: Ns[found - 1], feasible: prev.r.feasible, ...prev.check };
  }
  return { found: found >= 0, N: Ns[idx], result: r, check, limiting, below, evaluated: cache.size };
}

/** Plate counts sampled for the N-scan chart: a window around `centre`, at most maxPoints values. */
export function scanCounts(c, centre, maxPoints = 36) {
  const Ns = candidateCounts(c);
  let i0 = 0;
  let i1 = Ns.length - 1;
  if (centre) {
    let ic = Ns.findIndex((n) => n >= centre);
    if (ic < 0) ic = Ns.length - 1;
    i0 = Math.max(0, Math.floor(ic * 0.4));
    i1 = Math.min(Ns.length - 1, Math.max(ic + 4, Math.ceil(ic * 2.2)));
  }
  const step = Math.max(1, Math.ceil((i1 - i0 + 1) / maxPoints));
  const out = [];
  for (let i = i0; i <= i1; i += step) out.push(Ns[i]);
  // the count under discussion is always part of the scan
  if (centre && Number.isInteger(centre) && centre >= 3 && !out.includes(centre)) {
    out.push(centre);
    out.sort((a, b) => a - b);
  }
  return out;
}

/** One point of the N-scan: rating summary of N plates for an already resolved problem. */
export function ratePoint(c, prob, N) {
  const r = rate(c, N, prob);
  return summarise(N, r, meets(c, r));
}

/** Margin and pressure drops over a range of plate counts (for the N-scan chart). */
export function scanPlates(c, prob, centre, maxPoints = 36) {
  return scanCounts(c, centre, maxPoints).map((N) => ratePoint(c, prob, N));
}

/** Largest duty the heat balance allows in performance mode (upper bracket). */
function dutyBounds(c) {
  const ref = ['hot', 'cold'].find((k) => isRef(c[k]));
  if (!ref) {
    const qh = c.hot.mdot * (c.hot.fluid.h(c.hot.Tin) - c.hot.fluid.h(c.cold.Tin));
    const qc = c.cold.mdot * (c.cold.fluid.h(c.hot.Tin) - c.cold.fluid.h(c.cold.Tin));
    return Math.min(qh, qc);
  }
  const liq = ref === 'hot' ? c.cold : c.hot;
  const r = c[ref];
  const sat = r.fluid.sat(r.fluid.pDew(r.Tsat));
  if (ref === 'cold') return liq.mdot * (liq.fluid.h(liq.Tin) - liq.fluid.h(sat.Tbub));
  const Tin = r.inlet.kind === 'T' ? r.inlet.value : r.inlet.kind === 'SH' ? r.Tsat + r.inlet.value : r.Tsat;
  return liq.mdot * (liq.fluid.h(Tin) - liq.fluid.h(liq.Tin));
}

/**
 * Performance: duty reached by N plates when both inlet states, the liquid
 * flows and the refrigerant saturation temperature are fixed. The refrigerant
 * mass flow follows from the duty.
 */
export function performance(c) {
  for (const k of ['hot', 'cold']) {
    if (isRef(c[k])) continue;
    if (!(c[k].Tin > 0) || !(c[k].mdot > 0)) throw new SpecError(`성능 계산에는 ${SIDE_KO[k]} 입구온도와 유량이 필요합니다.`);
  }
  if (!isRef(c.hot) && !isRef(c.cold) && !(c.hot.Tin > c.cold.Tin)) throw new SpecError('고온측 입구온도가 저온측 입구온도보다 높아야 합니다.');
  const spec = {};
  for (const k of ['hot', 'cold']) {
    spec[k] = isRef(c[k]) ? { ...refrigerantStream(c, k), mdot: null } : liquidStream(c[k], c[k].mdot, null);
  }
  const Qmax = dutyBounds(c);
  if (!(Qmax > 0)) throw new SpecError('입구 온도 조건으로는 열교환이 일어나지 않습니다 (온도차 없음).');
  const geom = geometryFor(c, c.N);
  const run = (Q) =>
    rateExchanger({ geom, flow: c.flow, Q, hot: spec.hot, cold: spec.cold, fouling: c.fouling, mult: c.mult, options: c.options });
  // duties at which the calculation was impossible, with the reason
  const refused = [];
  const f = (Q) => {
    const r = run(Q);
    if (r.feasible) return r.margin;
    refused.push({ Q, reason: r.reason, message: r.message });
    return -Infinity;
  };
  const lo = 1e-4 * Qmax;
  const flo = f(lo);
  if (!(flo > 0)) {
    // refused even at next to no duty: pass on the reason (property range, pressure range)
    if (refused.length) throw new SpecError(`성능 계산을 시작하지 못했습니다. ${refused[0].message}`);
    throw new SpecError('성능 계산의 초기 구간을 찾지 못했습니다. 입력 조건을 확인하세요.');
  }
  const sol = solveBracketed(f, lo, Qmax * (1 - 1e-9), { xtol: 1e-8, ftol: 1e-7, maxIter: 200, flo });
  if (!Number.isFinite(sol.x)) throw new SpecError('성능 계산의 해 구간을 찾지 못했습니다. 입력 조건을 확인하세요.');
  let Q = sol.x;
  let result = run(Q);
  // Next to a temperature cross the margin falls from positive to negative within the tolerance on
  // the duty. Report the side on which the installed area is sufficient.
  if (!(result.feasible && result.margin >= -1e-6) && sol.pos !== Q) {
    const safe = run(sol.pos);
    if (safe.feasible) {
      Q = sol.pos;
      result = safe;
    }
  }
  // Area left over at the answer means the search did not end where the area is used up but where
  // the calculation stopped being possible. The refusal just above the answer says why: the
  // temperatures met (a real limit of the exchanger), or the property tables or the pressure range
  // ran out (a limit of this program, so the duty found is not the exchanger's performance).
  let limit = null;
  if (result.feasible && result.margin > 1e-3) {
    const above = refused.filter((x) => x.Q > Q).sort((a, b) => a.Q - b.Q)[0];
    if (above) limit = { reason: above.reason, message: above.message };
  }
  return { Q, Qmax, result, converged: sol.converged && result.feasible, limit };
}

/** Run the calculation mode of the case. */
export function solveCase(c) {
  if (c.mode === 'performance') {
    const p = performance(c);
    return { mode: 'performance', N: c.N, result: p.result, Qmax: p.Qmax, found: p.converged, limit: p.limit };
  }
  const prob = buildProblem(c);
  if (c.mode === 'rating') {
    const r = rate(c, c.N, prob);
    return { mode: 'rating', N: c.N, result: r, check: meets(c, r), found: r.feasible, prob };
  }
  const d = designPlates(c, prob);
  return { mode: 'design', N: d.N, result: d.result, check: d.check, found: d.found, limiting: d.limiting, below: d.below, prob };
}

/** What a comparison row shows of one outcome: { found, N, limiting, result }. */
function rowFields({ found, N, limiting, result: r }) {
  return {
    found,
    N,
    limiting,
    feasible: r.feasible,
    margin: r.feasible ? r.margin : null,
    area: r.feasible ? r.Aavail : null,
    dpHot: r.feasible ? r.hot.dp.total : null,
    dpCold: r.feasible ? r.cold.dp.total : null,
    U: r.feasible ? r.Uavg : null,
    message: r.feasible ? null : r.message,
  };
}

/** Design one plate type for the duty of the case (one row of the plate comparison). */
export function designRow(c, plate) {
  const cc = { ...c, plate, mode: 'design' };
  try {
    return { plate, ...rowFields(designPlates(cc)) };
  } catch (e) {
    if (!(e instanceof SpecError) && !(e instanceof RangeError)) throw e;
    return { plate, found: false, N: null, limiting: 'spec', feasible: false, message: e.message };
  }
}

/** Among comparison rows, the feasible one with the smallest heat-transfer area. */
export function bestRow(rows) {
  const ok = rows.filter((r) => r.found).sort((a, b) => a.area - b.area);
  return ok[0] ?? null;
}

/** Design every plate of a library and rank the feasible ones by heat-transfer area. */
export function autoSelect(c, plates) {
  const rows = plates.map((plate) => designRow(c, plate));
  return { rows, best: bestRow(rows) };
}

// ---------------------------------------------------------------------------
// Chevron-angle comparison
// ---------------------------------------------------------------------------

/**
 * Chevron angles of the comparison: from the soft plate (L, 30 deg) to the hard plate (H, 65 deg)
 * in steps of 5 deg, and 47.5 deg, the mean angle of a mixed channel (one H and one L plate).
 */
export const ANGLE_SWEEP = Object.freeze([30, 35, 40, 45, 47.5, 50, 55, 60, 65]);

/** The angles compared for a case, ascending: the sweep and the angle of the case itself. */
export function sweepAngles(beta) {
  const out = [...ANGLE_SWEEP];
  if (Number.isFinite(beta) && !out.includes(beta)) out.push(beta);
  return out.sort((a, b) => a - b);
}

/**
 * One row of the chevron-angle comparison: the case with chevron angle `beta` and nothing else
 * changed. A rating case keeps its plate count; any other case is designed (smallest plate count).
 * `prob` is the resolved duty of the case, which does not depend on the angle (buildProblem).
 * The row of the case's own angle repeats the result of solveCase().
 */
export function angleRow(c, beta, prob) {
  const cc = { ...c, beta };
  try {
    const p = prob ?? buildProblem(cc);
    if (c.mode !== 'rating') return { beta, ...rowFields(designPlates(cc, p)) };
    const result = rate(cc, c.N, p);
    const check = meets(cc, result);
    const found = accepted(result, check);
    const limiting = found ? null : !result.feasible ? result.reason : !check.thermal ? 'thermal' : !check.ok ? 'pressure-drop' : 'convergence';
    return { beta, ...rowFields({ found, N: c.N, limiting, result }) };
  } catch (e) {
    if (!(e instanceof SpecError) && !(e instanceof RangeError)) throw e;
    return { beta, found: false, N: null, limiting: 'spec', feasible: false, message: e.message };
  }
}

/** The rows of an angle comparison that meet the case with the fewest plates. Several angles can tie. */
export function fewestPlates(rows) {
  const ok = rows.filter((r) => r.found);
  const least = Math.min(...ok.map((r) => r.N));
  return ok.filter((r) => r.N === least);
}

// ---------------------------------------------------------------------------
// Engineering checks on a finished calculation
// ---------------------------------------------------------------------------

/**
 * Plain-language checks. Returns [{ level: 'error' | 'warn' | 'info', code, text }].
 */
export function assess(c, out) {
  const notes = [];
  const add = (level, code, text) => notes.push({ level, code, text });
  const r = out.result;
  if (!r.feasible) {
    add('error', 'infeasible', r.message);
    return notes;
  }
  if (out.mode === 'design' && !out.found) {
    const why =
      out.limiting === 'thermal'
        ? `최대 판 수(${out.N}매)에서도 여유율이 ${fmt(r.margin * 100)} % 로 요구값(${fmt((c.margin ?? 0) * 100)} %)에 못 미칩니다. ` +
          (c.beta < ANGLE_SWEEP[ANGLE_SWEEP.length - 1] ? "더 큰 판형이나 더 큰 쉐브론 각을 검토하세요. '쉐브론 각 비교'에 각도별 결과가 있습니다." : '더 큰 판형을 선택하세요.')
        : out.limiting === 'convergence'
          ? `최대 판 수(${out.N}매)까지 살폈지만, 요구 조건을 만족하면서 반복 계산이 수렴하는 판 수를 찾지 못했습니다. 두 유체의 온도가 거의 맞닿는 조건이므로 온도 조건을 완화하거나 다른 판형을 선택하세요.`
          : `최대 판 수(${out.N}매)에서도 압력강하 제한을 만족하지 못합니다. ` +
            (c.beta > ANGLE_SWEEP[0] ? "더 큰 판형이나 더 작은 쉐브론 각을 검토하세요. '쉐브론 각 비교'에 각도별 결과가 있습니다." : '더 큰 판형을 선택하세요.');
    add('error', 'no-solution', why);
  }
  if (out.mode === 'design' && out.found && out.N === candidateCounts(c)[0] && r.margin > 0.5) {
    add('info', 'oversized', `최소 판 수(${out.N}매)에서도 여유율이 ${fmt(r.margin * 100, 0)} % 입니다. 더 작은 판형이 경제적입니다.`);
  }
  // the count was set by a pressure-drop limit, not by area: say so, because the margin then looks oddly large
  const b = out.mode === 'design' && out.found ? out.below : null;
  if (b && b.feasible && b.thermal && !(b.dpHot && b.dpCold) && r.margin > (c.margin ?? 0) + 0.05) {
    const sides = [!b.dpHot && '고온측', !b.dpCold && '저온측'].filter(Boolean).join('과 ');
    add(
      'info',
      'dp-governed',
      `판 수는 전열면적이 아니라 압력강하 제한으로 정해졌습니다. ${b.N}매면 면적은 충분하지만 ${sides} 압력강하가 허용값을 넘습니다. 그래서 여유율이 ${fmt(r.margin * 100, 0)} % 로 요구값보다 큽니다. 쉐브론 각이나 판형을 바꾸면 필요한 판 수가 달라집니다. 각이 작으면 압력강하는 줄지만 열전달도 줄어, 판 수가 줄 수도 늘 수도 있습니다. '쉐브론 각 비교'와 '판형 비교'에서 확인하세요.`,
    );
  }
  if (out.mode === 'rating') {
    if (!out.check.thermal) {
      add('error', 'undersized', `전열면적 부족: 여유율 ${fmt(r.margin * 100)} % (요구 ${fmt((c.margin ?? 0) * 100)} %). 판 수를 늘리세요.`);
    }
    if (!out.check.dpHot) add('error', 'dp-hot', `고온측 압력강하 ${fmt(r.hot.dp.total / 1000)} kPa 가 허용값을 초과합니다.`);
    if (!out.check.dpCold) add('error', 'dp-cold', `저온측 압력강하 ${fmt(r.cold.dp.total / 1000)} kPa 가 허용값을 초과합니다.`);
  }
  if (out.mode !== 'design') {
    const lo = Math.max(c.plate.Nmin ?? 4, 3);
    const hi = c.plate.Nmax ?? 200;
    if (out.N < lo || out.N > hi) {
      add('warn', 'count-range', `판 수 ${out.N}매는 이 판형의 판 수 범위(${lo}~${hi}매) 밖입니다. 그 판 수로 제작되는지 확인하세요.`);
    }
  }
  if (!r.converged) add('warn', 'convergence', '반복 계산이 허용오차 안으로 수렴하지 않았습니다. 결과를 참고용으로만 사용하세요.');
  // performance: the duty normally ends where the installed area is just used up (margin 0). A margin
  // left over means the temperatures met first, so the duty is set by the conditions, not by the area.
  const tempLimited = out.mode === 'performance' && r.margin > 1e-3;
  if (tempLimited && out.limit && out.limit.reason !== 'pinch') {
    add(
      'error',
      'range-limited',
      `이 교환기의 성능을 구하지 못했습니다. 열량이 ${fmt(r.Q / 1000)} kW 를 넘으면 계산이 불가능합니다. 사유: ${out.limit.message} 표시된 열량은 교환기의 성능이 아니라 계산이 가능한 범위의 끝이며, 전열면적은 아직 ${fmt(r.margin * 100, 0)} % 남아 있습니다.`,
    );
  } else if (tempLimited) {
    add(
      'info',
      'temperature-limited',
      `교환 열량이 전열면적이 아니라 온도 조건으로 정해졌습니다. 두 유체의 온도가 ${fmt(r.minApproach.dT, 2)} K 까지 가까워져 더는 열을 주고받을 수 없습니다. 판 수를 늘려도 열량은 늘지 않으며, ` +
        (r.converged
          ? `전열면적은 ${fmt(r.margin * 100, 0)} % 남습니다.`
          : `남는 전열면적(약 ${fmt(r.margin * 100, 0)} %)과 압력강하는 계산이 수렴하지 않아 정확하지 않습니다.`),
    );
  } else if (r.minApproach.dT < 1.0) {
    add('warn', 'pinch', `최소 접근온도차가 ${fmt(r.minApproach.dT, 2)} K 로 매우 작습니다. 조건이 조금만 바뀌어도 필요 면적이 크게 변합니다.`);
  }

  for (const side of ['hot', 'cold']) {
    const s = r[side];
    const ko = SIDE_KO[side];
    const ref = isRef(c[side]);
    const Tf = ref ? null : c[side].fluid.Tfreeze;
    if (Tf != null && Math.min(s.Tin, s.Tout) < Tf - 1e-9) {
      add('error', 'frozen-' + side, `${ko}(${s.fluid}): 온도가 ${fmt(Math.min(s.Tin, s.Tout) - K0)} °C 까지 내려가 어는점(${fmt(Tf - K0)} °C)보다 낮습니다. 실제로는 얼어서 운전할 수 없습니다. 부동액을 쓰거나 온도 조건을 바꾸세요.`);
    }
    if (s.extrapolated) add('warn', 'range-' + side, `${ko}(${s.fluid}): 물성 데이터 범위를 벗어난 구간이 있어 외삽값을 사용했습니다.`);
    if (s.dp.total < 0) {
      add(
        'info',
        'dp-gain-' + side,
        `${ko}: 압력강하가 음수(${fmt(s.dp.total / 1000, 2)} kPa)입니다. 출구 압력이 입구보다 높다는 뜻으로, 아래로 흐르며 응축되는 냉매의 정수두 회복이 마찰 손실보다 큰 경우입니다. 질량유속이 매우 낮습니다.`,
      );
    }
    if (s.dp.total > 0 && s.dp.port / s.dp.total > 0.3) {
      add('warn', 'port-' + side, `${ko}: 포트 압력강하가 전체의 ${fmt((s.dp.port / s.dp.total) * 100, 0)} % 입니다. 채널 간 유량 분배가 불균일해질 수 있습니다 (포트가 큰 판형 권장).`);
    }
    if (!ref) {
      const uPort = Math.max(s.uPortIn, s.uPortOut);
      if (uPort > 6) add('warn', 'uport-' + side, `${ko}: 포트 유속 ${fmt(uPort)} m/s (권장 6 m/s 이하).`);
      const uCh = Math.min(s.uChIn, s.uChOut);
      if (uCh < 0.1) add('info', 'uch-' + side, `${ko}: 채널 유속이 ${fmt(uCh, 2)} m/s 로 낮습니다. 오염(파울링)과 분배 불균일에 주의하세요.`);
      if (s.ReMin < 50) add('info', 're-' + side, `${ko}: 레이놀즈수 ${fmt(s.ReMin, 0)} — 저Re 층류 영역에서는 단상 상관식(Martin)의 오차가 커집니다.`);
      if (s.ReMax > 30000) add('info', 're-' + side, `${ko}: 레이놀즈수 ${fmt(s.ReMax, 0)} — 상관식의 검증 범위를 넘습니다.`);
    } else {
      const f = c[side].fluid;
      if (s.G < 5 || s.G > 140) {
        add('info', 'g-' + side, `${ko}: 냉매 질량유속 ${fmt(s.G)} kg/m²s — 2상 상관식 데이터 범위(약 5~140 kg/m²s) 밖입니다.`);
      }
      const uVap = side === 'cold' ? s.uPortOut : s.uPortIn;
      if (uVap > 25) add('warn', 'uvap-' + side, `${ko}: 냉매 증기측 포트 유속 ${fmt(uVap)} m/s (권장 25 m/s 이하).`);
      if (f.meta.transport === 'mixing-rule') {
        add('info', 'mix-' + side, `${f.id}: 점도·열전도도·표면장력은 순수 성분 값에 혼합 규칙을 적용한 추정값입니다 (기준 모델 대비 평균 4~5 %, 임계점 부근 최대 약 20 % 편차).`);
      }
      if (f.id === 'R717') add('warn', 'nh3', '암모니아(R717)는 구리와 반응합니다. 구리 브레이징 제품은 사용할 수 없고 니켈 브레이징 또는 전(全)스테인리스 제품이 필요합니다.');
      const pMaxBar = Math.max(s.pIn, s.pOut) / 1e5;
      const limit = c.plate.pMax;
      if (limit && pMaxBar > limit) add('warn', 'pressure', `냉매 압력 ${fmt(pMaxBar)} bar(abs) 가 판형 설계압력 ${limit} bar 를 초과합니다.`);
      else if (!limit && pMaxBar > 30) add('info', 'pressure', `냉매 압력이 ${fmt(pMaxBar)} bar(abs) 입니다. 제품의 설계압력(일반형 30~45 bar)을 확인하세요.`);
      if (s.glide > 1 && c.flow === 'parallel') add('info', 'glide', '비공비 혼합냉매는 대향류에서 온도구배를 활용할 수 있습니다. 병류 배치는 불리합니다.');
      if (c.beta > AMALFI_BETA_MAX) {
        add(
          'warn',
          'beta-range',
          `쉐브론 각 ${Number(c.beta.toFixed(2))}°는 증발 열전달·2상 압력강하 식(Amalfi)의 기준각 ${AMALFI_BETA_MAX}°보다 큽니다. 이 범위의 냉매측 결과는 식을 외삽한 값이고, 2상 마찰 압력강하가 급격히 커집니다.`,
        );
      }
    }
  }

  if (c.duty === 'evaporator') {
    const sec = r.hot;
    const Tf = c.hot.fluid.Tfreeze;
    if (Tf != null) {
      if (sec.TwallMin < Tf + 0.5) {
        add('warn', 'freeze', `동결 위험: 2차 유체측 벽면 최저온도 ${fmt(sec.TwallMin - K0)} °C (어는점 ${fmt(Tf - K0)} °C). 증발온도를 높이거나 부동액 농도를 올리세요.`);
      } else {
        // lowest refrigerant temperature inside the exchanger (blends enter well below their dew point)
        const TrefMin = Math.min(...r.profile.Tc);
        if (TrefMin < Tf) {
          add('warn', 'freeze-low-load', `냉매 최저온도(${fmt(TrefMin - K0)} °C)가 2차 유체의 어는점(${fmt(Tf - K0)} °C)보다 낮습니다. 설계 유량에서는 벽면이 ${fmt(sec.TwallMin - K0)} °C 로 얼지 않지만, 유량 저하·부분부하 시 동결할 수 있으므로 유량 스위치/동결방지 제어가 필요합니다.`);
        }
      }
    }
    if (r.geom.N > 50) add('info', 'distribution', '판 수가 50매를 넘으면 냉매 분배가 불균일해지기 쉽습니다. 분배기(디스트리뷰터) 내장형 여부를 확인하세요. 분배기 압력강하는 계산에 포함되지 않습니다.');
    const sh = r.zones.filter((z) => z.cold === 'V');
    const aSh = sh.reduce((a, z) => a + z.A, 0) / r.Areq;
    if (aSh > 0.3) add('info', 'superheat-area', `과열 구간이 필요 면적의 ${fmt(aSh * 100, 0)} % 를 차지합니다. 과열도를 낮추면 면적이 크게 줄어듭니다.`);
  }
  if (c.duty === 'condenser') {
    const sc = r.zones.filter((z) => z.hot === 'L');
    const aSc = sc.reduce((a, z) => a + z.A, 0) / r.Areq;
    if (aSc > 0.3) add('info', 'subcool-area', `과냉 구간이 필요 면적의 ${fmt(aSc * 100, 0)} % 를 차지합니다.`);
  }
  return notes;
}
