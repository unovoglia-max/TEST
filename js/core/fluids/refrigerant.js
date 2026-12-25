// Refrigerant property model: interpolation of the CoolProp tables in
// data/refrigerants/*.json (see tools/gen_fluid_data.py for their layout).
//
// State variables used by the solver are pressure p [Pa] and specific
// enthalpy h [J/kg]. Three regions are handled:
//   liquid      h <= hl(p)   properties of saturated liquid at the same temperature
//   two-phase   hl < h < hv  quality x = (h - hl)/(hv - hl), temperature linear in x
//                            between bubble and dew point (exact for pure fluids)
//   vapour      h >= hv(p)   superheated-vapour table (superheat above dew point)

import { cubicUniform, bisect, clamp, K0 } from '../util.js';

const C = { Tbub: 0, Tdew: 1, hl: 2, hv: 3, rhol: 4, rhov: 5, cpl: 6, cpv: 7, mul: 8, muv: 9, kl: 10, kv: 11, sigma: 12 };

export class Refrigerant {
  constructor(data) {
    this.kind = 'refrigerant';
    this.id = data.id;
    this.label = data.id;
    this.meta = {
      kind: data.kind,
      composition: data.composition,
      transport: data.transport,
      source: data.source,
      M: data.M,
      Tcrit: data.Tcrit,
      pcrit: data.pcrit,
      glideMax: data.glideMax,
    };
    const s = data.sat;
    this.lnP0 = s.lnP0;
    this.dlnP = s.dlnP;
    this.n = s.n;
    this.cols = s.cols.map((_, j) => Float64Array.from(s.data, (row) => row[j]));
    this.pMin = Math.exp(this.lnP0);
    this.pMax = Math.exp(this.lnP0 + (this.n - 1) * this.dlnP);
    this.TdewMin = this.cols[C.Tdew][0];
    this.TdewMax = this.cols[C.Tdew][this.n - 1];
    this.TbubMin = this.cols[C.Tbub][0];
    this.TbubMax = this.cols[C.Tbub][this.n - 1];
    this.shU = data.sh.iP;
    this.shDT = data.sh.dT;
    this.sh = data.sh.data; // [pressure][superheat][dh, rrho, rcp, rmu, rk]
    this.Tfreeze = null;
  }

  /** Fractional node coordinate of a pressure on the saturation grid. */
  u(p) {
    return (Math.log(p) - this.lnP0) / this.dlnP;
  }

  inRange(p) {
    return p >= this.pMin * (1 - 1e-9) && p <= this.pMax * (1 + 1e-9);
  }

  _col(j, u) {
    const a = this.cols[j];
    return cubicUniform((i) => a[i], this.n, u);
  }

  /** Saturation properties at pressure p (bubble-point liquid and dew-point vapour). */
  sat(p) {
    const u = this.u(p);
    const o = { p, u };
    for (const key in C) o[key] = this._col(C[key], u);
    o.hlv = o.hv - o.hl;
    o.glide = o.Tdew - o.Tbub;
    return o;
  }

  _uFromCol(j, value, what) {
    const a = this.cols[j];
    const lo = a[0];
    const hi = a[this.n - 1];
    if (value < lo - 1e-6 || value > hi + 1e-6) {
      throw new RangeError(
        `${this.id}: ${what} ${(value - K0).toFixed(1)} °C 가 물성 데이터 범위(${(lo - K0).toFixed(1)} ~ ${(hi - K0).toFixed(1)} °C)를 벗어났습니다.`
      );
    }
    const v = clamp(value, lo, hi);
    return bisect((u) => this._col(j, u) - v, 0, this.n - 1, { tol: 1e-13, maxIter: 60 });
  }

  /** Pressure whose dew-point temperature is T [K]. */
  pDew(T) {
    return Math.exp(this.lnP0 + this.dlnP * this._uFromCol(C.Tdew, T, '이슬점 온도'));
  }

  /** Pressure whose bubble-point temperature is T [K]. */
  pBub(T) {
    return Math.exp(this.lnP0 + this.dlnP * this._uFromCol(C.Tbub, T, '기포점 온도'));
  }

  /** Saturated-liquid properties at temperature T (used for subcooled liquid). */
  liquidAtT(T) {
    const a = this.cols[C.Tbub];
    const n = this.n;
    if (T >= a[0] && T <= a[n - 1]) {
      const u = bisect((uu) => this._col(C.Tbub, uu) - T, 0, n - 1, { tol: 1e-13, maxIter: 60 });
      return {
        T,
        h: this._col(C.hl, u),
        rho: this._col(C.rhol, u),
        cp: this._col(C.cpl, u),
        mu: this._col(C.mul, u),
        k: this._col(C.kl, u),
        extrapolated: false,
      };
    }
    // outside the table: hold the end-point properties, extend enthalpy with constant cp
    const e = T < a[0] ? 0 : n - 1;
    const cp = this.cols[C.cpl][e];
    return {
      T,
      h: this.cols[C.hl][e] + cp * (T - a[e]),
      rho: this.cols[C.rhol][e],
      cp,
      mu: this.cols[C.mul][e],
      k: this.cols[C.kl][e],
      extrapolated: true,
    };
  }

  _liquidFromH(h) {
    const a = this.cols[C.hl];
    const n = this.n;
    if (h >= a[0] && h <= a[n - 1]) {
      const u = bisect((uu) => this._col(C.hl, uu) - h, 0, n - 1, { tol: 1e-13, maxIter: 60 });
      return {
        T: this._col(C.Tbub, u),
        rho: this._col(C.rhol, u),
        cp: this._col(C.cpl, u),
        mu: this._col(C.mul, u),
        k: this._col(C.kl, u),
        extrapolated: false,
      };
    }
    const e = h < a[0] ? 0 : n - 1;
    const cp = this.cols[C.cpl][e];
    return {
      T: this.cols[C.Tbub][e] + (h - a[e]) / cp,
      rho: this.cols[C.rhol][e],
      cp,
      mu: this.cols[C.mul][e],
      k: this.cols[C.kl][e],
      extrapolated: true,
    };
  }

  /** Fractional row coordinate of the superheat table for the saturation coordinate u. */
  _shRow(u) {
    const g = this.shU;
    return clamp((u - g[0]) / (g[1] - g[0]), 0, g.length - 1);
  }

  /** Column c of the superheat table at row coordinate r and superheat node m (cubic in ln p). */
  _shVal(r, m, c) {
    const t = this.sh;
    return cubicUniform((i) => t[i][m][c], t.length, r);
  }

  /**
   * Coefficients of the cubic Hermite interpolant of the enthalpy excess
   * dh = h - hv over the superheat interval m..m+1. The end slopes are the
   * isobaric heat capacities, so dh(T) stays accurate on the wide intervals.
   */
  _dhInterval(r, m, cpv) {
    const D = this.shDT[m + 1] - this.shDT[m];
    const y0 = m === 0 ? 0 : this._shVal(r, m, 0);
    const y1 = this._shVal(r, m + 1, 0);
    let d0 = cpv * this._shVal(r, m, 2) * D;
    let d1 = cpv * this._shVal(r, m + 1, 2) * D;
    const s = y1 - y0;
    const r2 = (d0 * d0 + d1 * d1) / (s * s);
    if (r2 > 9) {
      // Fritsch-Carlson limiter keeps the interpolant monotonic
      const f = 3 / Math.sqrt(r2);
      d0 *= f;
      d1 *= f;
    }
    return { D, y0, y1, d0, d1 };
  }

  /** Superheat [K] above the dew point for an enthalpy excess dh = h - hv(p). */
  _superheatFromDh(s, dh) {
    const r = this._shRow(s.u);
    const dT = this.shDT;
    const last = dT.length - 1;
    const top = this._shVal(r, last, 0);
    if (dh >= top) {
      const cp = s.cpv * this._shVal(r, last, 2);
      return { sh: dT[last] + (dh - top) / cp, extrapolated: dh > top * (1 + 1e-12) };
    }
    let m = 0;
    while (m < last - 1 && dh > this._shVal(r, m + 1, 0)) m++;
    const { D, y0, y1, d0, d1 } = this._dhInterval(r, m, s.cpv);
    // solve the monotonic cubic for t in [0, 1]: Newton steps kept inside a shrinking bracket
    let lo = 0;
    let hi = 1;
    let t = clamp((dh - y0) / (y1 - y0), 0, 1);
    for (let it = 0; it < 40; it++) {
      const t2 = t * t;
      const t3 = t2 * t;
      const f = (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * d0 + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * d1 - dh;
      if (f > 0) hi = t;
      else lo = t;
      const df = (6 * t2 - 6 * t) * (y0 - y1) + (3 * t2 - 4 * t + 1) * d0 + (3 * t2 - 2 * t) * d1;
      let tn = df > 0 ? t - f / df : NaN;
      if (!(tn > lo && tn < hi)) tn = 0.5 * (lo + hi);
      if (Math.abs(tn - t) < 1e-13) {
        t = tn;
        break;
      }
      t = tn;
    }
    return { sh: dT[m] + t * D, extrapolated: false };
  }

  /** Superheated-vapour properties at pressure p and superheat sh [K] above the dew point. */
  vapour(p, sh, s = this.sat(p)) {
    const r = this._shRow(s.u);
    const dT = this.shDT;
    const last = dT.length - 1;
    if (sh >= dT[last]) {
      // beyond the table: constant cp, viscosity and conductivity; ideal-gas density scaling
      const Tl = s.Tdew + dT[last];
      const cp = s.cpv * this._shVal(r, last, 2);
      return {
        T: s.Tdew + sh,
        h: s.hv + this._shVal(r, last, 0) + cp * (sh - dT[last]),
        rho: (s.rhov * this._shVal(r, last, 1) * Tl) / (s.Tdew + sh),
        cp,
        mu: s.muv * this._shVal(r, last, 3),
        k: s.kv * this._shVal(r, last, 4),
        extrapolated: sh > dT[last],
      };
    }
    const shc = Math.max(sh, 0);
    let m = 0;
    while (m < last - 1 && shc > dT[m + 1]) m++;
    const { D, y0, y1, d0, d1 } = this._dhInterval(r, m, s.cpv);
    const t = (shc - dT[m]) / D;
    const t2 = t * t;
    const t3 = t2 * t;
    const dh = (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * d0 + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * d1;
    const v = (c) => {
      const a = this._shVal(r, m, c);
      return a + t * (this._shVal(r, m + 1, c) - a);
    };
    // density: interpolate rho*T (nearly linear for a gas) instead of rho itself
    const T = s.Tdew + shc;
    const zT0 = this._shVal(r, m, 1) * (s.Tdew + dT[m]);
    const zT1 = this._shVal(r, m + 1, 1) * (s.Tdew + dT[m + 1]);
    const rho = (s.rhov * (zT0 + t * (zT1 - zT0))) / T;
    return { T, h: s.hv + dh, rho, cp: s.cpv * v(2), mu: s.muv * v(3), k: s.kv * v(4), extrapolated: false };
  }

  /**
   * Thermodynamic state at pressure p [Pa] and enthalpy h [J/kg].
   * Returns { phase: 'L'|'TP'|'V', T, x, rho, cp, mu, k, Pr, sat, ... }.
   * For 'TP' the single-phase fields are null and the caller uses `sat`.
   */
  state(p, h) {
    const s = this.sat(p);
    if (h <= s.hl) {
      const l = this._liquidFromH(h);
      return {
        phase: 'L',
        T: Math.min(l.T, s.Tbub),
        x: 0,
        h,
        p,
        rho: l.rho,
        cp: l.cp,
        mu: l.mu,
        k: l.k,
        Pr: (l.cp * l.mu) / l.k,
        subcooling: s.Tbub - l.T,
        sat: s,
        extrapolated: l.extrapolated,
      };
    }
    if (h >= s.hv) {
      const r = this._superheatFromDh(s, h - s.hv);
      const v = this.vapour(p, r.sh, s);
      return {
        phase: 'V',
        T: v.T,
        x: 1,
        h,
        p,
        rho: v.rho,
        cp: v.cp,
        mu: v.mu,
        k: v.k,
        Pr: (v.cp * v.mu) / v.k,
        superheat: r.sh,
        sat: s,
        extrapolated: r.extrapolated,
      };
    }
    const x = (h - s.hl) / s.hlv;
    return {
      phase: 'TP',
      T: s.Tbub + x * s.glide,
      x,
      h,
      p,
      rho: 1 / (x / s.rhov + (1 - x) / s.rhol), // homogeneous density
      cp: null,
      mu: null,
      k: null,
      Pr: null,
      sat: s,
      extrapolated: false,
    };
  }

  /**
   * Enthalpy for an end-point specification at pressure p:
   *   { kind: 'x',  value }  vapour quality 0..1
   *   { kind: 'SH', value }  superheat above dew point [K]
   *   { kind: 'SC', value }  subcooling below bubble point [K]
   *   { kind: 'T',  value, phase? }  temperature [K] of a single-phase state; phase 'vapour' | 'liquid'
   *                          settles which one a temperature on the saturation line means
   *   { kind: 'h',  value }  enthalpy [J/kg]
   */
  hFromSpec(p, spec) {
    const s = this.sat(p);
    switch (spec.kind) {
      case 'h':
        return spec.value;
      case 'x':
        return s.hl + clamp(spec.value, 0, 1) * s.hlv;
      case 'SH':
        return spec.value <= 0 ? s.hv : this.vapour(p, spec.value, s).h;
      case 'SC':
        return spec.value <= 0 ? s.hl : this.liquidAtT(s.Tbub - spec.value).h;
      case 'T': {
        // A temperature fixes a single-phase state only. On the saturation line of a pure fluid it
        // could mean liquid or vapour: spec.phase ('vapour' | 'liquid') says which, and without it
        // vapour is taken. The margin keeps a temperature that equals the saturation temperature up
        // to rounding from landing on the other side of the latent heat.
        const T = spec.value;
        const tol = 1e-6;
        if (spec.phase !== 'liquid' && T >= s.Tdew - tol) return T <= s.Tdew ? s.hv : this.vapour(p, T - s.Tdew, s).h;
        if (spec.phase !== 'vapour' && T <= s.Tbub + tol) return this.liquidAtT(Math.min(T, s.Tbub)).h;
        if (spec.phase === 'vapour') throw new RangeError(`${this.id}: 지정 온도가 이슬점보다 낮아 증기 상태가 아닙니다.`);
        if (spec.phase === 'liquid') throw new RangeError(`${this.id}: 지정 온도가 기포점보다 높아 액체 상태가 아닙니다.`);
        throw new RangeError(`${this.id}: 지정 온도가 2상 영역(기포점~이슬점 사이)에 있어 상태를 결정할 수 없습니다.`);
      }
      default:
        throw new Error(`unknown state specification: ${spec.kind}`);
    }
  }

  /** Liquid viscosity at a wall temperature (for the viscosity correction). */
  muLiquidAt(T) {
    return this.liquidAtT(T).mu;
  }
}

const registry = new Map();

export function registerRefrigerant(data) {
  const r = new Refrigerant(data);
  registry.set(r.id, r);
  return r;
}

export function getRefrigerant(id) {
  const r = registry.get(id);
  if (!r) throw new Error(`냉매 물성 데이터가 아직 로드되지 않았습니다: ${id}`);
  return r;
}

export function hasRefrigerant(id) {
  return registry.has(id);
}
