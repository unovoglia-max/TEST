// The form's state: plain JSON, in the units the form shows.
// One block of conditions is kept per duty, so each tab opens with its own example.

import { CAPACITY_UNITS, FLOW_UNITS, MASS_FLOW_UNITS } from './units.js';

export const STATE_VERSION = 1;
export const STORAGE_KEY = 'bphe-designer-state-v1';

const customLiquid = () => ({ label: '열매체유', rho: 870, cp: 2.0, k: 0.13, mu1: 20, T1: 40, mu2: 5, T2: 100 });

const liquid = (over) => ({
  fluid: 'water', // water | MEG | MPG | MEA | MCA | custom
  conc: 30, // wt%
  custom: customLiquid(),
  Tin: 12, // degC
  given: 'Tout', // which of the two the user fixes when the duty is given: Tout | flow
  Tout: 7,
  flow: 8.6,
  flowUnit: 'm3h',
  foul: 0, // m2K/W
  dpMax: 50, // kPa, null = no limit
  ...over,
});

export const CHEVRON_PRESETS = { H: 65, M: 47.5, L: 30 };

export function plateStateFromRecord(r) {
  return {
    id: r.id,
    W: r.W_mm,
    Lp: r.Lp_mm,
    Dport: r.Dport_mm,
    b: r.b_mm,
    pitch: r.pitch_mm,
    t: r.t_mm,
    k: r.kPlate ?? 15,
    pMax: r.pMax_bar ?? null,
    Lht: r.Lht_mm ?? null,
    area: r.area_m2 ?? null,
    Nmin: r.Nmin ?? 4,
    Nmax: r.Nmax ?? 200,
  };
}

export const DEFAULT_PLATE_ID = 'G3-530';

export function defaultState(plateRecords) {
  const rec = plateRecords.find((p) => p.id === DEFAULT_PLATE_ID) ?? plateRecords[0];
  return {
    v: STATE_VERSION,
    duty: 'evaporator', // evaporator | condenser | liquid
    mode: 'design', // design | rating | performance
    flow: 'counter', // counter | parallel
    cases: {
      evaporator: {
        basis: 'Q', // Q | hot | cold: what fixes the duty
        Q: 50,
        Qunit: 'kW',
        liq: liquid({ Tin: 12, Tout: 7, flow: 8.6 }),
        ref: { fluid: 'R410A', Tsat: 2, inlet: 'x', xIn: 0.25, Tliq: 35, outlet: 'SH', SH: 5, xOut: 0.9, mdot: 1070, mdotUnit: 'kgh', foul: 0, dpMax: null },
      },
      condenser: {
        basis: 'Q',
        Q: 60,
        Qunit: 'kW',
        liq: liquid({ Tin: 30, Tout: 35, flow: 10.4 }),
        ref: { fluid: 'R410A', Tsat: 40, inlet: 'T', Tgas: 80, SHin: 30, outlet: 'SC', SC: 3, xOut: 0, mdot: 980, mdotUnit: 'kgh', foul: 0, dpMax: null },
      },
      liquid: {
        basis: 'Q',
        Q: 100,
        Qunit: 'kW',
        hot: liquid({ Tin: 60, Tout: 45, flow: 5.8 }),
        cold: liquid({ Tin: 20, Tout: 40, flow: 4.3 }),
      },
    },
    plate: plateStateFromRecord(rec),
    betaSel: 'H', // H | M | L | custom
    beta: 65,
    N: 40,
    margin: 10, // %
    evenOnly: true,
    adv: { hHot: 1, hCold: 1, dpHot: 1, dpCold: 1, xDryout: 0.9, outer: 'auto' },
  };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Saved values laid over the defaults, key by key; unknown keys and wrong types are dropped. */
function overlay(def, saved) {
  if (!isObj(def)) {
    if (saved === undefined) return def;
    // an emptied number field is stored as null; texts and switches have no empty value
    if (saved === null) return def === null || typeof def === 'number' ? null : def;
    if (def === null) return typeof saved === 'number' ? saved : def;
    return typeof saved === typeof def ? saved : def;
  }
  const out = {};
  for (const k of Object.keys(def)) out[k] = overlay(def[k], isObj(saved) ? saved[k] : undefined);
  return out;
}

/** The option lists that depend on the loaded data: which liquids and refrigerants exist. */
export function knownOptions(base) {
  return {
    liquids: ['water', ...Object.keys(base.secondary?.solutions ?? {}), 'custom'],
    refrigerants: (base.index ?? []).map((r) => r.id),
  };
}

const REF_OPTIONS = {
  evaporator: { inlet: ['x', 'Tliq'], outlet: ['SH', 'x'] },
  condenser: { inlet: ['T', 'SH', 'sat'], outlet: ['SC', 'x'] },
};

/**
 * A complete, valid state from whatever was saved before (or nothing).
 * Every choice field is checked against its option list, so a form saved by another version
 * (or damaged storage) can never select something this version does not have.
 * `known` = knownOptions(base); without it the fluid names are not checked.
 */
export function restoreState(saved, plateRecords, known = {}) {
  const def = defaultState(plateRecords);
  if (!isObj(saved) || saved.v !== STATE_VERSION) return def;
  const s = overlay(def, saved);
  const oneOf = (v, list, d) => (list.includes(v) ? v : d);
  s.duty = oneOf(s.duty, ['evaporator', 'condenser', 'liquid'], def.duty);
  s.mode = oneOf(s.mode, ['design', 'rating', 'performance'], def.mode);
  s.flow = oneOf(s.flow, ['counter', 'parallel'], def.flow);
  s.betaSel = oneOf(s.betaSel, ['H', 'M', 'L', 'custom'], def.betaSel);
  s.adv.outer = oneOf(s.adv.outer, ['auto', 'hot', 'cold'], 'auto');
  const fixLiquid = (b, d) => {
    b.given = oneOf(b.given, ['Tout', 'flow'], d.given);
    b.flowUnit = oneOf(b.flowUnit, Object.keys(FLOW_UNITS), d.flowUnit);
    if (known.liquids) b.fluid = oneOf(b.fluid, known.liquids, d.fluid);
  };
  for (const duty of Object.keys(s.cases)) {
    const c = s.cases[duty];
    const d = def.cases[duty];
    c.basis = oneOf(c.basis, ['Q', 'hot', 'cold'], 'Q');
    c.Qunit = oneOf(c.Qunit, Object.keys(CAPACITY_UNITS), d.Qunit);
    for (const k of ['liq', 'hot', 'cold']) if (c[k]) fixLiquid(c[k], d[k]);
    if (c.ref) {
      c.ref.inlet = oneOf(c.ref.inlet, REF_OPTIONS[duty].inlet, d.ref.inlet);
      c.ref.outlet = oneOf(c.ref.outlet, REF_OPTIONS[duty].outlet, d.ref.outlet);
      c.ref.mdotUnit = oneOf(c.ref.mdotUnit, Object.keys(MASS_FLOW_UNITS), d.ref.mdotUnit);
      if (known.refrigerants) c.ref.fluid = oneOf(c.ref.fluid, known.refrigerants, d.ref.fluid);
    }
  }
  if (s.plate.id !== 'custom' && !plateRecords.some((p) => p.id === s.plate.id)) s.plate = def.plate;
  return s;
}

export function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function setPath(obj, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  const target = keys.reduce((o, k) => o[k], obj);
  target[last] = value;
}

export function loadStored() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function store(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* storage may be unavailable; the page works without it */
  }
}
