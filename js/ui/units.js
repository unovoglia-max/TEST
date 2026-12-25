// Units offered in the form, and number formatting for the results.

export const CAPACITY_UNITS = {
  kW: { label: 'kW', toW: 1000 },
  RT: { label: 'USRT', toW: 3516.853 },
  kcalh: { label: 'kcal/h', toW: 1.163 },
};

// kind 'vol' is converted with the liquid density at the inlet temperature
export const FLOW_UNITS = {
  m3h: { label: 'm³/h', kind: 'vol', k: 1 / 3600 },
  lmin: { label: 'L/min', kind: 'vol', k: 1 / 60000 },
  kgh: { label: 'kg/h', kind: 'mass', k: 1 / 3600 },
  kgs: { label: 'kg/s', kind: 'mass', k: 1 },
};

export const MASS_FLOW_UNITS = { kgh: FLOW_UNITS.kgh, kgs: FLOW_UNITS.kgs };

export function capacityToW(value, unit) {
  return value * CAPACITY_UNITS[unit].toW;
}

export function flowToKgs(value, unit, rho) {
  const u = FLOW_UNITS[unit];
  return u.kind === 'vol' ? value * u.k * rho : value * u.k;
}

export function kgsToFlow(mdot, unit, rho) {
  const u = FLOW_UNITS[unit];
  return u.kind === 'vol' ? mdot / (u.k * rho) : mdot / u.k;
}

/** Round to a number of significant digits (for values converted between units). */
export function roundSig(v, n = 4) {
  if (!Number.isFinite(v) || v === 0) return v;
  const p = Math.pow(10, n - 1 - Math.floor(Math.log10(Math.abs(v))));
  return Math.round(v * p) / p;
}

/**
 * A form value taken to another unit. The form shows six significant digits; `kept` ({ shown, exact })
 * remembers the unrounded value behind the number on screen, so that going through the units and
 * back returns the starting number instead of drifting by a rounding step each time.
 * convert: value in the old unit -> value in the new unit.
 */
export function convertKept(kept, shown, convert) {
  const exact = convert(kept && kept.shown === shown ? kept.exact : shown);
  return { shown: roundSig(exact, 6), exact };
}

const MINUS = '−';

/** Fixed decimals with a typographic minus and thousands separators. */
export function fx(v, digits = 1) {
  if (v == null || !Number.isFinite(v)) return '–';
  const r = Number(v.toFixed(digits));
  const s = Math.abs(r).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return (r < 0 ? MINUS : '') + s;
}

/** About n significant digits, without scientific notation. */
export function sig(v, n = 3) {
  if (v == null || !Number.isFinite(v)) return '–';
  if (v === 0) return '0';
  const mag = Math.floor(Math.log10(Math.abs(v)));
  return fx(v, Math.max(0, Math.min(6, n - 1 - mag)));
}

export const degC = (K) => K - 273.15;

/** Signed value with an explicit plus sign. */
export function signed(v, digits = 1) {
  if (v == null || !Number.isFinite(v)) return '–';
  return (v > 0 ? '+' : '') + fx(v, digits);
}
