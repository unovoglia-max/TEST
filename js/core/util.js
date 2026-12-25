// Small numerical helpers shared by the calculation core. No DOM access here.

export const G_ACC = 9.80665; // m/s2

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Cubic (Catmull-Rom) interpolation on a uniform grid.
 * get(i) returns the tabulated value at integer node i (0 .. n-1),
 * u is the fractional node coordinate. Values outside the grid are clamped.
 * End intervals use quadratically extrapolated ghost nodes.
 */
export function cubicUniform(get, n, u) {
  if (u <= 0) return get(0);
  if (u >= n - 1) return get(n - 1);
  const i = Math.min(Math.floor(u), n - 2);
  const t = u - i;
  const y1 = get(i);
  const y2 = get(i + 1);
  const y0 = i > 0 ? get(i - 1) : 3 * y1 - 3 * y2 + get(i + 2);
  const y3 = i < n - 2 ? get(i + 2) : 3 * y2 - 3 * y1 + get(i - 1);
  const m1 = 0.5 * (y2 - y0);
  const m2 = 0.5 * (y3 - y1);
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * y1 + (t3 - 2 * t2 + t) * m1 + (-2 * t3 + 3 * t2) * y2 + (t3 - t2) * m2;
}

/** Logarithmic mean of two temperature differences of the same sign. */
export function logMean(a, b) {
  if (a <= 0 || b <= 0) return NaN;
  const r = a / b;
  if (Math.abs(r - 1) < 1e-6) return 0.5 * (a + b);
  return (a - b) / Math.log(r);
}

/**
 * Bisection for a root of f on [lo, hi]; f(lo) and f(hi) must differ in sign.
 * Returns the abscissa; throws when the bracket is invalid.
 */
export function bisect(f, lo, hi, { tol = 1e-10, maxIter = 100, flo, fhi } = {}) {
  let a = lo;
  let b = hi;
  let fa = flo === undefined ? f(a) : flo;
  const fb = fhi === undefined ? f(b) : fhi;
  if (fa === 0) return a;
  if (fb === 0) return b;
  if (fa > 0 === fb > 0) throw new Error('bisect: root is not bracketed');
  for (let it = 0; it < maxIter; it++) {
    const m = 0.5 * (a + b);
    const fm = f(m);
    if (fm === 0 || Math.abs(b - a) < tol * Math.max(1, Math.abs(m))) return m;
    if (fm > 0 === fa > 0) {
      a = m;
      fa = fm;
    } else {
      b = m;
    }
  }
  return 0.5 * (a + b);
}

/**
 * Root of a monotonic function whose value may be +Infinity/-Infinity
 * (an infeasible operating point) on part of the interval. Uses the Illinois
 * variant of regula falsi while both ends are finite, plain bisection
 * otherwise. Returns { x, fx, converged, pos }; pos is the end of the final
 * bracket at which f is positive (x itself when f(x) >= 0).
 */
export function solveBracketed(f, lo, hi, { xtol = 1e-7, ftol = 0, maxIter = 80, flo, fhi } = {}) {
  let a = lo;
  let b = hi;
  let fa = flo === undefined ? f(a) : flo;
  let fb = fhi === undefined ? f(b) : fhi;
  if (fa === 0) return { x: a, fx: 0, converged: true, pos: a };
  if (fb === 0) return { x: b, fx: 0, converged: true, pos: b };
  if (fa > 0 === fb > 0) return { x: NaN, fx: NaN, converged: false, pos: NaN };
  let side = 0;
  for (let it = 0; it < maxIter; it++) {
    let m;
    if (Number.isFinite(fa) && Number.isFinite(fb)) {
      m = (a * fb - b * fa) / (fb - fa);
      const w = b - a;
      if (!(m > Math.min(a, b) + 1e-3 * Math.abs(w) && m < Math.max(a, b) - 1e-3 * Math.abs(w))) m = 0.5 * (a + b);
    } else {
      m = 0.5 * (a + b);
    }
    const fm = f(m);
    if (fm === 0 || Math.abs(fm) <= ftol) return { x: m, fx: fm, converged: true, pos: fm >= 0 ? m : fa > 0 ? a : b };
    if (fm > 0 === fa > 0) {
      a = m;
      fa = fm;
      if (side === -1 && Number.isFinite(fb)) fb *= 0.5;
      side = -1;
    } else {
      b = m;
      fb = fm;
      if (side === 1 && Number.isFinite(fa)) fa *= 0.5;
      side = 1;
    }
    if (Math.abs(b - a) <= xtol * Math.max(1, Math.abs(a), Math.abs(b))) {
      // return the end with the finite, smaller residual
      const useA = Number.isFinite(fa) && (!Number.isFinite(fb) || Math.abs(fa) <= Math.abs(fb));
      return { x: useA ? a : b, fx: useA ? fa : fb, converged: true, pos: fa > 0 ? a : b };
    }
  }
  const useA = Number.isFinite(fa) && (!Number.isFinite(fb) || Math.abs(fa) <= Math.abs(fb));
  return { x: useA ? a : b, fx: useA ? fa : fb, converged: false, pos: fa > 0 ? a : b };
}

/** Linear interpolation in a sorted array xs -> ys (clamped at the ends). */
export function interp1(xs, ys, x) {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const t = (x - xs[lo]) / (xs[hi] - xs[lo]);
  return ys[lo] + t * (ys[hi] - ys[lo]);
}

export const K0 = 273.15;
export const toK = (c) => c + K0;
export const toC = (k) => k - K0;
