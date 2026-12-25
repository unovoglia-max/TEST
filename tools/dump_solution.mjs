#!/usr/bin/env node
// Solves a fixed list of cases and writes everything an independent recalculation needs:
// the inputs in SI units, the geometry, the mesh with its pressures and the reported results.
// The companion script tools/verify_coolprop.py recomputes them with CoolProp.
//
//   node tools/dump_solution.mjs > solution.json
//   python tools/verify_coolprop.py solution.json

import { refIndex, secondary, plates, loadAllRefrigerants } from '../tests/helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { defaultState } from '../js/ui/state.js';
import { buildCase } from '../js/ui/case.js';
import { solveCase } from '../js/core/design.js';

loadAllRefrigerants();
const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };

const plateOf = (id) => {
  const r = plates.plates.find((p) => p.id === id);
  return { id, W: r.W_mm, Lp: r.Lp_mm, Dport: r.Dport_mm, b: r.b_mm, pitch: r.pitch_mm, t: r.t_mm, k: r.kPlate ?? 15, pMax: null, Lht: null, area: null, Nmin: r.Nmin ?? 4, Nmax: r.Nmax ?? 200 };
};
const chevron = (s, sel, beta) => Object.assign(s, { betaSel: sel, beta });

// Only pure and pseudo-pure refrigerants: their CoolProp properties need no mixing rules.
const CASES = [
  ['evaporator R410A design (default)', (s) => s],
  [
    'evaporator R134a rating, liquid from 40 degC',
    (s) => {
      Object.assign(s, { mode: 'rating', N: 60 });
      Object.assign(s.cases.evaporator, { Q: 40 });
      Object.assign(s.cases.evaporator.ref, { fluid: 'R134a', Tsat: 3, inlet: 'Tliq', Tliq: 40, SH: 6 });
    },
  ],
  [
    'evaporator R32 parallel flow rating',
    (s) => {
      Object.assign(s, { mode: 'rating', N: 70, flow: 'parallel' });
      Object.assign(s.cases.evaporator.ref, { fluid: 'R32', Tsat: 1, xIn: 0.2, SH: 4 });
      chevron(s, 'M', 47.5);
    },
  ],
  [
    'evaporator R290 with 35 % ethylene glycol',
    (s) => {
      Object.assign(s, { mode: 'design', plate: plateOf('G2-530') });
      Object.assign(s.cases.evaporator, { Q: 25 });
      Object.assign(s.cases.evaporator.liq, { fluid: 'MEG', conc: 35, Tin: 0, Tout: -5 });
      Object.assign(s.cases.evaporator.ref, { fluid: 'R290', Tsat: -10, xIn: 0.22, SH: 5 });
    },
  ],
  [
    'evaporator R717 wet outlet',
    (s) => {
      Object.assign(s, { mode: 'rating', N: 40, plate: plateOf('G3-390') });
      Object.assign(s.cases.evaporator, { Q: 80 });
      Object.assign(s.cases.evaporator.ref, { fluid: 'R717', Tsat: 2, xIn: 0.12, outlet: 'x', xOut: 0.85 });
      chevron(s, 'M', 47.5);
    },
  ],
  [
    'evaporator R1234yf performance',
    (s) => {
      Object.assign(s, { mode: 'performance', N: 60 });
      Object.assign(s.cases.evaporator.liq, { Tin: 14, flow: 7.5 });
      Object.assign(s.cases.evaporator.ref, { fluid: 'R1234yf', Tsat: 4, xIn: 0.3, SH: 5 });
    },
  ],
  ['condenser R410A design (default)', (s) => Object.assign(s, { duty: 'condenser' })],
  [
    'condenser R134a rating, superheat given',
    (s) => {
      Object.assign(s, { duty: 'condenser', mode: 'rating', N: 60 });
      Object.assign(s.cases.condenser, { Q: 45 });
      Object.assign(s.cases.condenser.ref, { fluid: 'R134a', Tsat: 45, inlet: 'SH', SHin: 25, SC: 5 });
      Object.assign(s.cases.condenser.liq, { Tin: 32, Tout: 38 });
    },
  ],
  [
    'condenser R290 parallel flow',
    (s) => {
      Object.assign(s, { duty: 'condenser', mode: 'rating', N: 80, flow: 'parallel' });
      Object.assign(s.cases.condenser, { Q: 40 });
      Object.assign(s.cases.condenser.ref, { fluid: 'R290', Tsat: 42, Tgas: 70, SC: 2 });
      Object.assign(s.cases.condenser.liq, { Tin: 28, Tout: 33 });
      chevron(s, 'M', 47.5);
    },
  ],
  [
    'condenser R32 saturated in, saturated liquid out',
    (s) => {
      Object.assign(s, { duty: 'condenser', mode: 'rating', N: 50 });
      Object.assign(s.cases.condenser, { Q: 50 });
      Object.assign(s.cases.condenser.ref, { fluid: 'R32', Tsat: 38, inlet: 'sat', outlet: 'x', xOut: 0 });
    },
  ],
  [
    'condenser R717 performance',
    (s) => {
      Object.assign(s, { duty: 'condenser', mode: 'performance', N: 40, plate: plateOf('G3-390') });
      Object.assign(s.cases.condenser.ref, { fluid: 'R717', Tsat: 36, Tgas: 95, SC: 2 });
      Object.assign(s.cases.condenser.liq, { Tin: 28, flow: 9 });
    },
  ],
  ['liquid water/water design (default)', (s) => Object.assign(s, { duty: 'liquid' })],
  [
    'liquid 30 % propylene glycol / water, parallel flow rating',
    (s) => {
      Object.assign(s, { duty: 'liquid', mode: 'rating', N: 50, flow: 'parallel', plate: plateOf('G2-530') });
      Object.assign(s.cases.liquid, { Q: 40 });
      Object.assign(s.cases.liquid.hot, { fluid: 'MPG', conc: 30, Tin: 50, Tout: 42 });
      Object.assign(s.cases.liquid.cold, { Tin: 15, Tout: 25 });
      chevron(s, 'custom', 40);
    },
  ],
  [
    'liquid water/water performance',
    (s) => {
      Object.assign(s, { duty: 'liquid', mode: 'performance', N: 30 });
      Object.assign(s.cases.liquid.hot, { Tin: 70, flow: 6 });
      Object.assign(s.cases.liquid.cold, { Tin: 15, flow: 8 });
      chevron(s, 'L', 30);
    },
  ],
];

const sideOf = (s) =>
  s.fluid.kind === 'refrigerant'
    ? { kind: 'refrigerant', id: s.fluid.id, Tsat: s.Tsat, inlet: s.inlet, outlet: s.outlet, mdot: s.mdot ?? null }
    : { kind: 'liquid', id: s.fluid.id, conc: s.fluid.conc ?? null, Tin: s.Tin, Tout: s.Tout ?? null, mdot: s.mdot ?? null };

const out = [];
for (const [name, patch] of CASES) {
  const state = defaultState(base.plateRecords);
  patch(state);
  const c = await buildCase(state, base);
  const sol = solveCase(c);
  const r = sol.result;
  if (!r.feasible) throw new Error(`${name}: ${r.message}`);
  out.push({
    name,
    duty: c.duty,
    mode: c.mode,
    flow: r.flow,
    found: sol.found,
    Qspec: c.Q ?? null,
    hot: sideOf(c.hot),
    cold: sideOf(c.cold),
    fouling: c.fouling,
    mult: { hHot: 1, hCold: 1, dpHot: 1, dpCold: 1, ...(c.mult ?? {}) },
    xDryout: c.options?.xDryout ?? 0.9,
    outerSide: c.outerSide === 'hot' || c.outerSide === 'cold' ? c.outerSide : c.duty === 'evaporator' ? 'hot' : 'cold',
    result: r,
  });
}
process.stdout.write(JSON.stringify(out) + '\n');
