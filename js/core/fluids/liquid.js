// Single-phase liquids for the secondary side: water, aqueous glycols/brines
// (tables in data/secondary.json) and user-defined liquids.
//
// A Liquid holds 1-D tables over temperature. Enthalpy is the exact integral
// of the piecewise-linear cp table, so T(h) and h(T) are consistent.

import { clamp, K0 } from '../util.js';

export class Liquid {
  /**
   * @param {object} o  id, label, T[] (K, ascending), rho[], cp[], k[], mu[],
   *                    Tfreeze (K or null), Tmin/Tmax (validity limits, K)
   */
  constructor(o) {
    this.kind = 'liquid';
    this.id = o.id;
    this.label = o.label;
    this.conc = o.conc ?? null;
    this.T = Float64Array.from(o.T);
    this.rho = Float64Array.from(o.rho);
    this.cp = Float64Array.from(o.cp);
    this.k = Float64Array.from(o.k);
    this.lnMu = Float64Array.from(o.mu, Math.log);
    this.Tfreeze = o.Tfreeze ?? null;
    this.Tmin = o.Tmin ?? this.T[0];
    this.Tmax = o.Tmax ?? this.T[this.T.length - 1];
    const n = this.T.length;
    this.hTab = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      this.hTab[i] = this.hTab[i - 1] + 0.5 * (this.cp[i] + this.cp[i - 1]) * (this.T[i] - this.T[i - 1]);
    }
    // reference: h = 0 at 0 degC (only enthalpy differences are ever used)
    const h0 = this._hRaw(K0);
    for (let i = 0; i < n; i++) this.hTab[i] -= h0;
  }

  _locate(T) {
    const xs = this.T;
    const n = xs.length;
    let lo = 0;
    let hi = n - 1;
    if (T <= xs[0]) return { i: 0, t: (T - xs[0]) / (xs[1] - xs[0]) };
    if (T >= xs[n - 1]) return { i: n - 2, t: (T - xs[n - 2]) / (xs[n - 1] - xs[n - 2]) };
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= T) lo = mid;
      else hi = mid;
    }
    return { i: lo, t: (T - xs[lo]) / (xs[hi] - xs[lo]) };
  }

  _hRaw(T) {
    const n = this.T.length;
    // outside the table the end-point cp is held constant (as in props())
    if (T <= this.T[0]) return this.hTab[0] + this.cp[0] * (T - this.T[0]);
    if (T >= this.T[n - 1]) return this.hTab[n - 1] + this.cp[n - 1] * (T - this.T[n - 1]);
    const { i, t } = this._locate(T);
    const dT = (this.T[i + 1] - this.T[i]) * t;
    const slope = (this.cp[i + 1] - this.cp[i]) / (this.T[i + 1] - this.T[i]);
    return this.hTab[i] + this.cp[i] * dT + 0.5 * slope * dT * dT;
  }

  /** Properties at temperature T [K]; T is clamped to the table (flag `clamped`). */
  props(T) {
    const Tc = clamp(T, this.T[0], this.T[this.T.length - 1]);
    const { i, t } = this._locate(Tc);
    const lin = (a) => a[i] + t * (a[i + 1] - a[i]);
    const rho = lin(this.rho);
    const cp = lin(this.cp);
    const k = lin(this.k);
    const mu = Math.exp(lin(this.lnMu));
    return { T, rho, cp, k, mu, Pr: (cp * mu) / k, clamped: Tc !== T };
  }

  h(T) {
    return this._hRaw(T);
  }

  /** Temperature for an enthalpy (inverse of h, exact for the piecewise-linear cp). */
  Tofh(h) {
    const n = this.T.length;
    if (h <= this.hTab[0]) return this.T[0] + (h - this.hTab[0]) / this.cp[0];
    if (h >= this.hTab[n - 1]) return this.T[n - 1] + (h - this.hTab[n - 1]) / this.cp[n - 1];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.hTab[mid] <= h) lo = mid;
      else hi = mid;
    }
    const i = lo;
    const dh = h - this.hTab[i];
    const c = this.cp[i];
    const slope = (this.cp[i + 1] - this.cp[i]) / (this.T[i + 1] - this.T[i]);
    if (Math.abs(slope) < 1e-12) return this.T[i] + dh / c;
    return this.T[i] + (Math.sqrt(c * c + 2 * slope * dh) - c) / slope;
  }

  /** Same interface as Refrigerant.state(); the pressure is ignored for liquids. */
  state(p, h) {
    const T = this.Tofh(h);
    const pr = this.props(T);
    return { phase: 'L', T, x: null, h, p, rho: pr.rho, cp: pr.cp, mu: pr.mu, k: pr.k, Pr: pr.Pr, sat: null, extrapolated: pr.clamped };
  }

  hFromSpec(p, spec) {
    if (spec.kind === 'T') return this.h(spec.value);
    if (spec.kind === 'h') return spec.value;
    throw new Error('단상 액체는 온도로만 상태를 지정할 수 있습니다.');
  }

  muLiquidAt(T) {
    return this.props(T).mu;
  }
}

/** Pure water from the secondary table (0.01 .. 200 degC). */
export function makeWater(sec) {
  const w = sec.water;
  return new Liquid({ id: 'water', label: '물', T: w.T, rho: w.rho, cp: w.cp, k: w.k, mu: w.mu, Tfreeze: K0 });
}

function fillBelowFreezing(T, arr, useLog) {
  // rows carry null below their freezing point; continue them linearly (ln for viscosity)
  const out = arr.map((v) => (v === null ? NaN : useLog ? Math.log(v) : v));
  const first = out.findIndex((v) => !Number.isNaN(v));
  for (let i = first - 1; i >= 0; i--) {
    const slope = (out[first + 1] - out[first]) / (T[first + 1] - T[first]);
    out[i] = out[first] + slope * (T[i] - T[first]);
  }
  return useLog ? out.map(Math.exp) : out;
}

/** Local 4-point Lagrange interpolation in a sorted table. */
function lagrange(xs, ys, x) {
  const n = xs.length;
  let i = 0;
  while (i < n - 2 && xs[i + 1] <= x) i++;
  const a = clamp(i - 1, 0, Math.max(0, n - 4));
  const b = Math.min(n, a + 4);
  let sum = 0;
  for (let j = a; j < b; j++) {
    let l = 1;
    for (let m = a; m < b; m++) if (m !== j) l *= (x - xs[m]) / (xs[j] - xs[m]);
    sum += l * ys[j];
  }
  return sum;
}

/**
 * Aqueous solution at mass fraction conc (0..cmax). conc = 0 gives water.
 * Properties are interpolated linearly in concentration between table rows
 * (viscosity logarithmically).
 */
export function makeSolution(sec, id, conc) {
  if (!(conc > 0)) return makeWater(sec);
  const tab = sec.solutions[id];
  if (!tab) throw new Error(`알 수 없는 2차 유체: ${id}`);
  const cs = tab.conc;
  const cmax = cs[cs.length - 1];
  if (conc > cmax + 1e-9) {
    // as typed (60.1, not a rounded 60 that would look inside the range)
    throw new RangeError(`${tab.label}: 농도 ${Number((conc * 100).toFixed(2))} % 가 데이터 범위(최대 ${Number((cmax * 100).toFixed(2))} %)를 벗어났습니다.`);
  }
  const T = tab.T;
  const water = makeWater(sec);
  const row = (j) => {
    if (j < 0) {
      // virtual row for pure water on the solution's temperature grid
      const o = { rho: [], cp: [], k: [], mu: [], Tfreeze: K0 };
      for (const t of T) {
        if (t < water.T[0] - 0.05) {
          o.rho.push(null);
          o.cp.push(null);
          o.k.push(null);
          o.mu.push(null);
        } else {
          const pr = water.props(t);
          o.rho.push(pr.rho);
          o.cp.push(pr.cp);
          o.k.push(pr.k);
          o.mu.push(pr.mu);
        }
      }
      return o;
    }
    return { rho: tab.rho[j], cp: tab.cp[j], k: tab.k[j], mu: tab.mu[j], Tfreeze: tab.Tfreeze[j] };
  };
  let jb = cs.findIndex((c) => c >= conc - 1e-12);
  if (jb < 0) jb = cs.length - 1;
  const ja = jb - 1;
  const ca = ja < 0 ? 0 : cs[ja];
  const cb = cs[jb];
  const w = (conc - ca) / (cb - ca);
  const A = row(ja);
  const B = row(jb);
  const mix = (key, useLog) => {
    const a = fillBelowFreezing(T, A[key], useLog);
    const b = fillBelowFreezing(T, B[key], useLog);
    return a.map((v, i) => (useLog ? Math.exp((1 - w) * Math.log(v) + w * Math.log(b[i])) : (1 - w) * v + w * b[i]));
  };
  const Tfreeze = lagrange([0, ...cs], [K0, ...tab.Tfreeze], conc);
  const rho = mix('rho', false);
  const cp = mix('cp', false);
  const k = mix('k', false);
  const mu = mix('mu', true);
  // keep one node below the freezing point so interpolation reaches it
  let i0 = T.findIndex((t) => t >= Tfreeze);
  i0 = Math.max(0, i0 - 1);
  return new Liquid({
    id,
    label: `${tab.label} ${(conc * 100).toFixed(0)} wt%`,
    conc,
    T: T.slice(i0),
    rho: rho.slice(i0),
    cp: cp.slice(i0),
    k: k.slice(i0),
    mu: mu.slice(i0),
    Tfreeze,
    Tmin: Tfreeze,
    Tmax: T[T.length - 1],
  });
}

// largest |B| accepted for a user-defined liquid's viscosity curve ln(mu) = A + B/T, in K
const CUSTOM_B_MAX = 30000;

/**
 * User-defined liquid with constant density, specific heat and conductivity.
 * Viscosity: constant, or Andrade interpolation ln(mu) = A + B/T through two
 * points (T1, mu1), (T2, mu2).
 */
export function makeCustomLiquid({ label = '사용자 정의 액체', rho, cp, k, mu1, T1, mu2, T2 }) {
  for (const [name, v] of [['밀도', rho], ['비열', cp], ['열전도도', k], ['점도', mu1]]) {
    if (!(v > 0 && Number.isFinite(v))) throw new RangeError(`사용자 정의 액체: ${name} 값이 올바르지 않습니다.`);
  }
  const T = [];
  for (let t = 173.15; t <= 673.151; t += 10) T.push(t);
  let muOf = () => mu1;
  const positive = (v) => v > 0 && Number.isFinite(v);
  if (positive(mu2) && positive(T1) && positive(T2) && Math.abs(T2 - T1) > 0.5 && mu2 !== mu1) {
    // ln μ = A + B/T. Water has B near 1 900 K and heavy oils up to about 9 000 K; far beyond that the
    // two points are a typing mistake, and the table below would run into 0 or infinity.
    const B = Math.log(mu1 / mu2) / (1 / T1 - 1 / T2);
    if (!(Math.abs(B) <= CUSTOM_B_MAX)) {
      throw new RangeError('사용자 정의 액체: 두 점도 값의 온도에 따른 변화가 비현실적으로 큽니다. 두 점도와 그 온도를 확인하세요.');
    }
    const A = Math.log(mu1) - B / T1;
    muOf = (t) => Math.exp(A + B / t);
  }
  return new Liquid({
    id: 'custom',
    label,
    T,
    rho: T.map(() => rho),
    cp: T.map(() => cp),
    k: T.map(() => k),
    mu: T.map(muOf),
    Tfreeze: null,
  });
}
