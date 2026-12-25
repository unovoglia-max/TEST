// Segmented rating of a single-pass plate heat exchanger for a FIXED duty.
//
// The exchanger is described on a duty coordinate s (0 at the hot-stream
// inlet end, 1 at the hot-stream outlet end): at s the hot stream has given
// up s*Q. Both streams' enthalpies are linear in s, so temperatures follow
// from the property model, the mesh can be cut exactly at the phase-change
// points of either stream, and each segment needs the area
//     dA = dQ / (U * LMTD_segment).
// The sum is the required area A_req; the margin compares it with the
// installed area. Pressure drops are evaluated on the same mesh with each
// segment taking the share dA / A_req of the flow length, and the resulting
// pressure profiles are fed back (saturation temperatures follow the local
// pressure) until they stop changing.

import { G_ACC, clamp, logMean, bisect, interp1 } from './util.js';
import {
  singlePhase,
  amalfiBoiling,
  amalfiFriction,
  longoCondensation,
  webbSuperheatedFlux,
  silverBellGhaly,
} from './correlations.js';

const P_NOMINAL = 3e5; // pressure used for liquids (their properties do not depend on it)

export class InfeasibleError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'InfeasibleError';
    this.code = code;
    this.detail = detail;
  }
}

function setupStream(spec, side, flow, geom) {
  const isRef = spec.fluid.kind === 'refrigerant';
  if (isRef && !(spec.pRef > 0)) throw new Error('냉매측 기준 압력이 지정되지 않았습니다.');
  const sIn = side === 'hot' ? 0 : flow === 'parallel' ? 0 : 1;
  return {
    side,
    spec,
    fluid: spec.fluid,
    isRef,
    nCh: geom.channels[side],
    sIn,
    sOut: 1 - sIn,
    dir: sIn === 0 ? 1 : -1,
    pFlat: isRef ? spec.pRef : P_NOMINAL,
    prof: null,
    // dp: latest pressure-drop estimate (reported). port: the relaxed port losses that belong to the
    // pressure profile `prof` and place the nozzles (equal to dp.portIn/portOut once converged).
    dp: { friction: 0, accel: 0, static: 0, portIn: 0, portOut: 0, total: 0 },
    port: { in: 0, out: 0 },
  };
}

const keepPressure = (st) => ({ prof: st.prof, dp: st.dp, port: st.port });
function restorePressure(st, k) {
  st.prof = k.prof;
  st.dp = k.dp;
  st.port = k.port;
}

const pressureAt = (st, s) => (st.prof ? interp1(st.prof.s, st.prof.p, s) : st.pFlat);
const enthalpyAt = (st, s) => st.hIn + (st.hOut - st.hIn) * Math.abs(s - st.sIn);
const stateAt = (st, s) => st.fluid.state(pressureAt(st, s), enthalpyAt(st, s));

/** Inlet/outlet enthalpies, duty and mass flows for the current pressure estimate. */
function resolveDuty(prob, hot, cold, geom) {
  // End states are specified at the nozzles; the port losses between nozzle
  // and channel are isenthalpic.
  for (const st of [hot, cold]) {
    st.pNozIn = pressureAt(st, st.sIn) + st.port.in;
    st.pNozOut = pressureAt(st, st.sOut) - st.port.out;
    st.hIn = st.fluid.hFromSpec(st.pNozIn, st.spec.inSpec);
    st.hOutSpec = st.spec.outSpec ? st.fluid.hFromSpec(st.pNozOut, st.spec.outSpec) : null;
  }
  let Q = prob.Q;
  if (Q == null) {
    const driver = [hot, cold].find((st) => st.spec.mdot != null && st.hOutSpec != null);
    if (!driver) throw new Error('열부하를 결정할 수 없습니다: 용량 또는 한쪽 유체의 유량과 출구 조건이 필요합니다.');
    Q = driver.spec.mdot * Math.abs(driver.hOutSpec - driver.hIn);
  }
  if (!(Q > 0)) throw new InfeasibleError('spec', '열부하가 0 이하입니다. 입·출구 조건을 확인하세요.');
  for (const st of [hot, cold]) {
    const sign = st.side === 'hot' ? -1 : 1;
    if (st.spec.mdot != null) {
      st.mdot = st.spec.mdot;
      st.hOut = st.hIn + (sign * Q) / st.mdot;
    } else {
      if (st.hOutSpec == null) throw new Error('유량과 출구 조건 중 하나는 지정되어야 합니다.');
      const dh = sign * (st.hOutSpec - st.hIn);
      if (!(dh > 0)) {
        throw new InfeasibleError(
          'spec',
          st.side === 'hot' ? '고온측 출구 엔탈피가 입구보다 높습니다 (냉각되지 않음).' : '저온측 출구 엔탈피가 입구보다 낮습니다 (가열되지 않음).'
        );
      }
      st.mdot = Q / dh;
      st.hOut = st.hOutSpec;
    }
    if (!(st.mdot > 0)) throw new InfeasibleError('spec', '유량이 0 이하입니다.');
    st.G = st.mdot / (st.nCh * geom.Ach);
  }
  return Q;
}

/** Mesh nodes on the duty coordinate, cut at the phase-change points of both streams. */
function buildMesh(hot, cold, nBase) {
  const cuts = [0, 1];
  for (const st of [hot, cold]) {
    if (!st.isRef) continue;
    for (const key of ['hl', 'hv']) {
      const g = (s) => enthalpyAt(st, s) - st.fluid.sat(pressureAt(st, s))[key];
      const g0 = g(0);
      const g1 = g(1);
      if (g0 === 0 || g1 === 0 || g0 > 0 === g1 > 0) continue;
      cuts.push(bisect(g, 0, 1, { tol: 1e-12, flo: g0, fhi: g1 }));
    }
  }
  cuts.sort((a, b) => a - b);
  const nodes = [0];
  for (let i = 1; i < cuts.length; i++) {
    const a = nodes[nodes.length - 1];
    const b = cuts[i];
    const w = b - a;
    if (w < 1e-9) continue; // degenerate zone (e.g. zero superheat)
    const n = w < 1e-4 ? 1 : Math.max(3, Math.ceil(w * nBase));
    for (let k = 1; k <= n; k++) nodes.push(k === n ? b : a + (w * k) / n);
  }
  nodes[nodes.length - 1] = 1;
  return nodes;
}

// ---------------------------------------------------------------------------
// Film coefficients as a function of the local heat flux
// ---------------------------------------------------------------------------

const satLiquid = (sat) => ({ rho: sat.rhol, mu: sat.mul, k: sat.kl, Pr: (sat.cpl * sat.mul) / sat.kl });
const satVapour = (sat) => ({ rho: sat.rhov, mu: sat.muv, k: sat.kv, Pr: (sat.cpv * sat.muv) / sat.kv });

function film(st, sm, q, geom, opts) {
  const G = st.G;
  const heated = st.side === 'cold';
  if (sm.phase === 'TP') {
    const sat = sm.sat;
    const x = clamp(sm.x, 0, 1);
    const xv = Math.max(x, 0.01);
    const hVapAlone = singlePhase(G * xv, geom, satVapour(sat)).h;
    if (heated) {
      // flow boiling, never below all-liquid convection
      const lo = singlePhase(G, geom, satLiquid(sat));
      const xb = clamp(x, 0.01, opts.xDryout);
      const boil = amalfiBoiling(G, xb, q, geom, sat);
      let h = Math.max(boil.h, lo.h);
      h = silverBellGhaly(h, hVapAlone, xv, sat.cpv, sat.glide, sat.hlv);
      let regime = boil.h >= lo.h ? 'boiling' : 'convective';
      if (x > opts.xDryout) {
        // dry-out: blend linearly towards single-phase vapour at x = 1
        const hv = singlePhase(G, geom, satVapour(sat)).h;
        const w = (x - opts.xDryout) / (1 - opts.xDryout);
        h = (1 - w) * h + w * hv;
        regime = 'dryout';
      }
      return { h, regime, Re: lo.Re, Bd: boil.Bd };
    }
    const c = longoCondensation(G, x, geom, sat, (sat.cpl * sat.mul) / sat.kl, { q });
    const h = silverBellGhaly(c.h, hVapAlone, xv, sat.cpv, sat.glide, sat.hlv);
    return { h, regime: c.regime === 'forced' ? 'cond-forced' : 'cond-gravity', Re: c.Reeq };
  }

  if (sm.phase === 'L') {
    // liquid: viscosity correction with the wall temperature (two substitutions suffice, exponent 1/6)
    let r = singlePhase(G, geom, sm);
    for (let k = 0; k < 2; k++) {
      const Tw = sm.T + ((heated ? 1 : -1) * q) / r.h;
      r = singlePhase(G, geom, sm, st.fluid.muLiquidAt(Tw));
    }
    return { h: r.h, regime: 'liquid', Re: r.Re };
  }

  // vapour
  const r = singlePhase(G, geom, sm);
  if (!heated && st.isRef) {
    const sat = sm.sat;
    const TwDry = sm.T - q / r.h;
    if (TwDry < sat.Tdew) {
      // wall below the dew point: condensation starts on the wall although the bulk is superheated (Webb)
      const prL = (sat.cpl * sat.mul) / sat.kl;
      const flux = (Tw) => {
        const c = longoCondensation(G, 1, geom, sat, prL, { dT: sat.Tdew - Tw });
        return webbSuperheatedFlux(c.h, r.h, sm.cp, sat.hlv, sm.T, sat.Tdew, Tw);
      };
      const f0 = flux(TwDry) - q;
      const f1 = flux(sat.Tdew) - q;
      if (f0 > 0 && f1 < 0) {
        const Tw = bisect((t) => flux(t) - q, TwDry, sat.Tdew, { tol: 1e-10, flo: f0, fhi: f1 });
        return { h: q / (sm.T - Tw), regime: 'wet-desuperheat', Re: r.Re };
      }
    }
  }
  return { h: r.h, regime: 'vapour', Re: r.Re };
}

/** Local heat flux and overall coefficient of one segment: the flux q with q = U(q) dT. */
function solveSegment(hot, cold, smH, smC, dT, Rfix, geom, opts, mult, qGuess) {
  let fh;
  let fc;
  const overall = (q) => {
    fh = film(hot, smH, q, geom, opts);
    fc = film(cold, smC, q, geom, opts);
    return 1 / (1 / (fh.h * mult.hHot) + Rfix + 1 / (fc.h * mult.hCold));
  };
  let q = qGuess > 0 ? qGuess : 2000 * dT;
  let U = 0;
  let converged = false;
  // successive substitution with a geometric-mean step: a few passes for almost every segment
  for (let it = 0; it < 60; it++) {
    U = overall(q);
    const qNew = U * dT;
    if (Math.abs(qNew - q) <= 1e-7 * qNew) {
      q = qNew;
      converged = true;
      break;
    }
    q = Math.sqrt(q * qNew);
  }
  if (!converged) {
    // The substitution crawls when a film coefficient is almost proportional to the flux (superheated
    // vapour on a wet wall at a very low mass flux). Bracket the root of U(q) dT - q, bisect on ln q.
    const g = (x) => overall(x) * dT - x;
    let a = q;
    let fa = g(a);
    if (fa !== 0) {
      const factor = fa > 0 ? 2 : 0.5;
      let b = a * factor;
      let fb = g(b);
      for (let k = 0; k < 80 && fb !== 0 && fb > 0 === fa > 0; k++) {
        a = b;
        fa = fb;
        b *= factor;
        fb = g(b);
      }
      if (fb === 0) q = b;
      else if (fb > 0 !== fa > 0) q = Math.exp(bisect((u) => g(Math.exp(u)), Math.log(a), Math.log(b), { tol: 1e-12, flo: fa, fhi: fb }));
    }
    U = overall(q);
    converged = Math.abs(U * dT - q) <= 1e-6 * q;
  }
  return { U, q, hh: fh.h * mult.hHot, hc: fc.h * mult.hCold, fh, fc, converged };
}

function solveMesh(Q, nodes, hot, cold, geom, opts, mult, Rfix, prev) {
  const n = nodes.length - 1;
  const nodeH = new Array(n + 1);
  const nodeC = new Array(n + 1);
  const dT = new Float64Array(n + 1);
  let minDT = Infinity;
  let minAt = 0;
  for (let j = 0; j <= n; j++) {
    nodeH[j] = stateAt(hot, nodes[j]);
    nodeC[j] = stateAt(cold, nodes[j]);
    dT[j] = nodeH[j].T - nodeC[j].T;
    if (dT[j] < minDT) {
      minDT = dT[j];
      minAt = nodes[j];
    }
  }
  if (!(minDT > 1e-6)) {
    throw new InfeasibleError('pinch', '두 유체의 온도가 교차합니다 (온도차 ≤ 0). 주어진 조건으로는 열교환이 불가능합니다.', {
      s: minAt,
      dT: minDT,
    });
  }
  const segs = new Array(n);
  let Areq = 0;
  let allConverged = true;
  for (let i = 0; i < n; i++) {
    const sm = 0.5 * (nodes[i] + nodes[i + 1]);
    const smH = stateAt(hot, sm);
    const smC = stateAt(cold, sm);
    const lm = logMean(dT[i], dT[i + 1]);
    const guess = prev && prev.segs.length === n ? prev.segs[i].q : 0;
    const r = solveSegment(hot, cold, smH, smC, lm, Rfix, geom, opts, mult, guess);
    if (!r.converged) allConverged = false;
    const dQ = Q * (nodes[i + 1] - nodes[i]);
    const dA = dQ / (r.U * lm);
    Areq += dA;
    segs[i] = { s0: nodes[i], s1: nodes[i + 1], dQ, dA, lm, U: r.U, q: r.q, hh: r.hh, hc: r.hc, fh: r.fh, fc: r.fc, smH, smC };
  }
  return { nodes, nodeH, nodeC, dT, segs, Areq, minDT, minAt, allConverged };
}

/**
 * Pressure drops of one stream on the solved mesh and the pressure profile they imply, with the
 * reference nozzle of a refrigerant at its specified pressure. `res` is the distance of that
 * profile from the one the mesh was solved with (at the nodes, then the two port losses).
 */
function pressureEstimate(st, sol, geom, multDp) {
  const n = sol.segs.length;
  const node = st.side === 'hot' ? sol.nodeH : sol.nodeC;
  const G = st.G;
  const drop = new Float64Array(n);
  let friction = 0;
  let accel = 0;
  let stat = 0;
  for (let i = 0; i < n; i++) {
    const seg = sol.segs[i];
    const sm = st.side === 'hot' ? seg.smH : seg.smC;
    const dL = (geom.Lp * seg.dA) / sol.Areq;
    const dpdz = sm.phase === 'TP' ? amalfiFriction(G, clamp(sm.x, 1e-3, 1), geom, sm.sat).dpdz : singlePhase(G, geom, sm).dpdz;
    const f = dpdz * dL * multDp;
    const up = st.dir === 1 ? i : i + 1;
    const dn = st.dir === 1 ? i + 1 : i;
    const a = G * G * (1 / node[dn].rho - 1 / node[up].rho);
    // static head: evaporating refrigerant flows upwards, condensing refrigerant downwards
    const g = st.isRef ? (st.side === 'cold' ? 1 : -1) * sm.rho * G_ACC * dL : 0;
    drop[i] = f + a + g;
    friction += f;
    accel += a;
    stat += g;
  }
  const iIn = st.dir === 1 ? 0 : n;
  const iOut = st.dir === 1 ? n : 0;
  const Gp = st.mdot / geom.Aport;
  const portIn = (0.75 * Gp * Gp) / (2 * node[iIn].rho);
  const portOut = (0.75 * Gp * Gp) / (2 * node[iOut].rho);
  const channel = friction + accel + stat;
  let pIn;
  if (!st.isRef) pIn = P_NOMINAL;
  else if (st.spec.pRefAt === 'in') pIn = st.spec.pRef - portIn;
  else pIn = st.spec.pRef + portOut + channel;

  const p = new Float64Array(n + 1);
  p[iIn] = pIn;
  if (st.dir === 1) for (let i = 0; i < n; i++) p[i + 1] = p[i] - drop[i];
  else for (let i = n - 1; i >= 0; i--) p[i] = p[i + 1] - drop[i];
  const res = new Float64Array(n + 3);
  for (let j = 0; j <= n; j++) res[j] = p[j] - pressureAt(st, sol.nodes[j]);
  res[n + 1] = portIn - st.port.in;
  res[n + 2] = portOut - st.port.out;
  return {
    p,
    res,
    iIn,
    iOut,
    port: { in: portIn, out: portOut },
    dp: { friction, accel, static: stat, portIn, portOut, total: channel + portIn + portOut },
  };
}

/**
 * Moves the stream's pressure profile and port losses the fraction `relax` of the way from their
 * present values to the estimate `est` made on the mesh of `sol`.
 * Returns how far the stream still is from a fixed point [Pa]: the change of the total pressure
 * drop since the last estimate, or the distance of the new profile from the estimate if larger.
 */
function applyPressure(st, sol, est, relax) {
  const n = sol.segs.length;
  const p = Float64Array.from(est.p);
  const port = { ...est.port };
  let lag = 0;
  if (relax !== 1) {
    port.in = st.port.in + relax * est.res[n + 1];
    port.out = st.port.out + relax * est.res[n + 2];
    for (let j = 0; j <= n; j++) {
      p[j] = est.p[j] - (1 - relax) * est.res[j];
      lag = Math.max(lag, Math.abs(est.p[j] - p[j]));
    }
    // keep the reference nozzle exactly at its specified pressure
    const shift = st.isRef ? (st.spec.pRefAt === 'in' ? st.spec.pRef - port.in - p[est.iIn] : st.spec.pRef + port.out - p[est.iOut]) : 0;
    if (shift !== 0) for (let j = 0; j <= n; j++) p[j] += shift;
  }
  if (st.isRef) {
    for (let j = 0; j <= n; j++) {
      if (!(p[j] >= st.fluid.pMin && p[j] <= st.fluid.pMax)) {
        throw new InfeasibleError(
          'pressure',
          `${st.fluid.id}: 압력강하를 반영하면 냉매 압력이 물성 데이터 범위(${(st.fluid.pMin / 1e5).toFixed(2)}~${(st.fluid.pMax / 1e5).toFixed(1)} bar)를 벗어납니다. 포화온도가 데이터 범위의 끝에 가깝거나 압력강하가 너무 큰 조건입니다.`
        );
      }
    }
  }
  const change = Math.abs(est.dp.total - st.dp.total);
  st.prof = { s: Array.from(sol.nodes), p: Array.from(p) };
  st.dp = est.dp;
  st.port = port;
  return Math.max(change, lag);
}

/**
 * Aitken's dynamic relaxation for the pressure iteration: the step along the residual that would
 * have removed it, judged from how the residual changed over the last update (which used the
 * relaxation prev.relax). prev and cur hold, per stream, the mesh nodes and the residuals there.
 */
function aitkenRelaxation(prev, cur) {
  let num = 0;
  let den = 0;
  for (const side of ['hot', 'cold']) {
    const a = prev[side];
    const b = cur[side];
    const na = a.s.length;
    const nb = b.s.length;
    for (let j = 0; j < nb + 2; j++) {
      // nodes first (the meshes differ between passes), then the two port losses
      const r0 = j < nb ? interp1(a.s, a.res, b.s[j]) : a.res[na + (j - nb)];
      const d = b.res[j] - r0;
      num += r0 * d;
      den += d * d;
    }
  }
  if (!(den > 0)) return prev.relax;
  return clamp((-prev.relax * num) / den, 0.1, 1);
}

function streamReport(st, sol, geom) {
  const n = sol.segs.length;
  const node = st.side === 'hot' ? sol.nodeH : sol.nodeC;
  const chIn = node[st.dir === 1 ? 0 : n];
  const chOut = node[st.dir === 1 ? n : 0];
  // nozzle states (after / before the port losses)
  const pNozIn = st.prof.p[st.dir === 1 ? 0 : n] + st.port.in;
  const pNozOut = st.prof.p[st.dir === 1 ? n : 0] - st.port.out;
  const a = st.isRef ? st.fluid.state(pNozIn, st.hIn) : chIn;
  const b = st.isRef ? st.fluid.state(pNozOut, st.hOut) : chOut;
  let hA = 0;
  let twMin = Infinity;
  let twMax = -Infinity;
  let reMin = Infinity;
  let reMax = -Infinity;
  let extrap = a.extrapolated || b.extrapolated;
  const regimes = new Set();
  for (const seg of sol.segs) {
    const hot = st.side === 'hot';
    const sm = hot ? seg.smH : seg.smC;
    const h = hot ? seg.hh : seg.hc;
    const f = hot ? seg.fh : seg.fc;
    hA += h * seg.dA;
    const tw = hot ? sm.T - seg.q / h : sm.T + seg.q / h;
    twMin = Math.min(twMin, tw);
    twMax = Math.max(twMax, tw);
    reMin = Math.min(reMin, f.Re);
    reMax = Math.max(reMax, f.Re);
    regimes.add(f.regime);
    if (sm.extrapolated) extrap = true;
  }
  const Gp = st.mdot / geom.Aport;
  const out = {
    fluid: st.fluid.label,
    mdot: st.mdot,
    nCh: st.nCh,
    G: st.G,
    Tin: a.T,
    Tout: b.T,
    hIn: st.hIn,
    hOut: st.hOut,
    phaseIn: a.phase,
    phaseOut: b.phase,
    xIn: st.isRef ? a.x : null,
    xOut: st.isRef ? b.x : null,
    rhoIn: chIn.rho,
    rhoOut: chOut.rho,
    uChIn: st.G / chIn.rho,
    uChOut: st.G / chOut.rho,
    uPortIn: Gp / chIn.rho,
    uPortOut: Gp / chOut.rho,
    dp: { ...st.dp, port: st.dp.portIn + st.dp.portOut },
    hAvg: hA / sol.Areq,
    TwallMin: twMin,
    TwallMax: twMax,
    ReMin: reMin,
    ReMax: reMax,
    regimes: [...regimes],
    extrapolated: extrap,
    holdUp: st.nCh * geom.volumePerChannel,
  };
  if (st.isRef) {
    out.pIn = pNozIn;
    out.pOut = pNozOut;
    out.TdewIn = a.sat.Tdew;
    out.TbubIn = a.sat.Tbub;
    out.TdewOut = b.sat.Tdew;
    out.TbubOut = b.sat.Tbub;
    out.superheatOut = b.phase === 'V' ? b.superheat : 0;
    out.subcoolOut = b.phase === 'L' ? b.subcooling : 0;
    out.superheatIn = a.phase === 'V' ? a.superheat : 0;
    out.glide = a.sat.glide;
  }
  return out;
}

function zoneReport(sol) {
  const zones = [];
  let cur = null;
  for (const seg of sol.segs) {
    const key = seg.smH.phase + '/' + seg.smC.phase;
    if (!cur || cur.key !== key) {
      cur = { key, hot: seg.smH.phase, cold: seg.smC.phase, s0: seg.s0, s1: seg.s1, Q: 0, A: 0, UA: 0, hhA: 0, hcA: 0 };
      zones.push(cur);
    }
    cur.s1 = seg.s1;
    cur.Q += seg.dQ;
    cur.A += seg.dA;
    cur.UA += seg.U * seg.dA;
    cur.hhA += seg.hh * seg.dA;
    cur.hcA += seg.hc * seg.dA;
  }
  return zones.map((z) => ({
    hot: z.hot,
    cold: z.cold,
    s0: z.s0,
    s1: z.s1,
    Q: z.Q,
    A: z.A,
    U: z.UA / z.A,
    mtd: z.Q / z.UA,
    hHot: z.hhA / z.A,
    hCold: z.hcA / z.A,
  }));
}

/**
 * Rate the exchanger for a fixed duty.
 *
 * prob = {
 *   geom,                       from makeGeometry()
 *   flow: 'counter' | 'parallel',
 *   Q: duty [W] or null (then one stream must give mdot and outSpec),
 *   hot, cold: { fluid, mdot | null, inSpec, outSpec | null, pRef, pRefAt: 'in' | 'out' },
 *   fouling: { hot, cold }      [m2 K / W]
 *   mult: { hHot, hCold, dpHot, dpCold }   correction factors on the correlations
 *   options: { xDryout, nBase }
 * }
 * Each stream needs an inlet state and either a mass flow or an outlet state.
 * Refrigerant streams carry the pressure pRef at their inlet or outlet nozzle.
 *
 * Returns { feasible: true, Areq, Aavail, margin, ... } or
 *         { feasible: false, reason, message }.
 */
export function rateExchanger(prob) {
  const geom = prob.geom;
  const flow = prob.flow === 'parallel' ? 'parallel' : 'counter';
  const opts = { xDryout: 0.9, nBase: 36, maxOuter: 30, ...(prob.options ?? {}) };
  opts.xDryout = clamp(opts.xDryout, 0.5, 0.999);
  const mult = { hHot: 1, hCold: 1, dpHot: 1, dpCold: 1, ...(prob.mult ?? {}) };
  const fouling = { hot: 0, cold: 0, ...(prob.fouling ?? {}) };
  const Rfix = fouling.hot + fouling.cold + geom.Rwall;

  let hot;
  let cold;
  let sol = null;
  let Q = 0;
  let converged = false;
  let iterations = 0;
  try {
    hot = setupStream(prob.hot, 'hot', flow, geom);
    cold = setupStream(prob.cold, 'cold', flow, geom);
    // kept: pressure state behind the last pass that worked, the estimates made from that pass and
    // the relaxation with which they were applied
    let kept = null;
    let struggling = false;
    for (let it = 0; it < opts.maxOuter; it++) {
      iterations = it + 1;
      let next;
      for (let step = 1; ; step *= 0.5) {
        try {
          Q = resolveDuty(prob, hot, cold, geom);
          next = solveMesh(Q, buildMesh(hot, cold, opts.nBase), hot, cold, geom, opts, mult, Rfix, sol);
          break;
        } catch (e) {
          // A pressure update can overshoot and make the temperatures cross although the converged
          // state does not. Return to the pressures of the last pass that worked and repeat its
          // update with half the step. When the temperatures really cross, the steps shrink until
          // this gives up.
          if (!(e instanceof InfeasibleError) || e.code !== 'pinch' || !kept || step < 1 / 16) throw e;
          struggling = true;
          restorePressure(hot, kept.hot);
          restorePressure(cold, kept.cold);
          kept.used = kept.relax * step * 0.5;
          applyPressure(hot, sol, kept.estH, kept.used);
          applyPressure(cold, sol, kept.estC, kept.used);
        }
      }
      const dA = sol ? Math.abs(next.Areq - sol.Areq) / next.Areq : 1;
      sol = next;
      const estH = pressureEstimate(hot, sol, geom, mult.dpHot);
      const estC = pressureEstimate(cold, sol, geom, mult.dpCold);
      const res = { hot: { s: sol.nodes, res: estH.res }, cold: { s: sol.nodes, res: estC.res } };
      // Plain damped substitution settles almost every case within a few passes. When an update had
      // to be taken back, or the passes drag on, the step is chosen from the residuals instead.
      let relax = it === 0 ? 1 : 0.7;
      if (kept && (struggling || it >= 8)) relax = aitkenRelaxation({ ...kept.res, relax: kept.used }, res);
      kept = { hot: keepPressure(hot), cold: keepPressure(cold), relax, used: relax, estH, estC, res };
      const chH = applyPressure(hot, sol, estH, relax);
      const chC = applyPressure(cold, sol, estC, relax);
      const tolH = Math.max(0.5, 2e-5 * Math.abs(hot.dp.total));
      const tolC = Math.max(0.5, 2e-5 * Math.abs(cold.dp.total));
      if (it > 0 && dA < 1e-6 && chH < tolH && chC < tolC) {
        converged = true;
        break;
      }
    }
  } catch (e) {
    if (e instanceof InfeasibleError) return { feasible: false, reason: e.code, message: e.message, detail: e.detail, margin: -Infinity };
    if (e instanceof RangeError) return { feasible: false, reason: 'range', message: e.message, detail: {}, margin: -Infinity };
    throw e;
  }

  const n = sol.segs.length;
  let UA = 0;
  for (const seg of sol.segs) UA += seg.U * seg.dA;
  const Uavg = UA / sol.Areq;
  const profile = {
    s: Array.from(sol.nodes),
    Th: sol.nodeH.map((v) => v.T),
    Tc: sol.nodeC.map((v) => v.T),
    xh: sol.nodeH.map((v) => (hot.isRef ? v.x : null)),
    xc: sol.nodeC.map((v) => (cold.isRef ? v.x : null)),
    ph: hot.prof.p.slice(),
    pc: cold.prof.p.slice(),
    // segment-centred values
    sm: sol.segs.map((g) => 0.5 * (g.s0 + g.s1)),
    U: sol.segs.map((g) => g.U),
    q: sol.segs.map((g) => g.q),
    hh: sol.segs.map((g) => g.hh),
    hc: sol.segs.map((g) => g.hc),
    Twh: sol.segs.map((g) => g.smH.T - g.q / g.hh),
    Twc: sol.segs.map((g) => g.smC.T + g.q / g.hc),
    // cumulative area fraction at the nodes (position along the plate from the hot inlet end)
    z: (() => {
      const z = new Array(n + 1);
      z[0] = 0;
      let acc = 0;
      for (let i = 0; i < n; i++) {
        acc += sol.segs[i].dA;
        z[i + 1] = acc / sol.Areq;
      }
      return z;
    })(),
  };
  return {
    feasible: true,
    converged: converged && sol.allConverged,
    iterations,
    flow,
    Q,
    Areq: sol.Areq,
    Aavail: geom.Atotal,
    margin: geom.Atotal / sol.Areq - 1,
    Uavg,
    Ureq: Q / (geom.Atotal * (Q / UA)), // service coefficient that would just meet the duty with the installed area
    mtd: Q / UA,
    qAvg: Q / sol.Areq,
    minApproach: { dT: sol.minDT, s: sol.minAt },
    hot: streamReport(hot, sol, geom),
    cold: streamReport(cold, sol, geom),
    zones: zoneReport(sol),
    profile,
    geom,
  };
}
