// Test helpers: load the JSON data files from disk (the browser fetches them).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { registerRefrigerant, hasRefrigerant } from '../js/core/fluids/refrigerant.js';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export function readJson(rel) {
  return JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8'));
}

export const refIndex = readJson('data/refrigerants/index.json');
export const secondary = readJson('data/secondary.json');
export const plates = readJson('data/plates.json');

export function loadRefrigerant(id) {
  if (hasRefrigerant(id)) return;
  const e = refIndex.find((r) => r.id === id);
  if (!e) throw new Error('unknown refrigerant ' + id);
  registerRefrigerant(readJson('data/refrigerants/' + e.file));
}

export function loadAllRefrigerants() {
  for (const e of refIndex) loadRefrigerant(e.id);
}

/** relative difference */
export const rel = (a, b) => Math.abs(a - b) / Math.abs(b);

import { plateFromRecord } from '../js/core/geometry.js';
import { getRefrigerant } from '../js/core/fluids/refrigerant.js';
import { makeWater } from '../js/core/fluids/liquid.js';

export const plate = (id) => plateFromRecord(plates.plates.find((p) => p.id === id));
export const C = (t) => t + 273.15;

export function refrigerant(id) {
  loadRefrigerant(id);
  return getRefrigerant(id);
}

export const water = () => makeWater(secondary);

/** Typical chiller evaporator: water 12 -> 7 C, R410A at 2 C, 5 K superheat. */
export function evaporatorCase(over = {}) {
  return {
    duty: 'evaporator',
    mode: 'design',
    flow: 'counter',
    plate: plate('G2-530'),
    beta: 65,
    N: 40,
    Q: 50e3,
    hot: { fluid: water(), Tin: C(12), Tout: C(7), mdot: null },
    cold: { fluid: refrigerant('R410A'), Tsat: C(2), inlet: { kind: 'x', value: 0.25 }, outlet: { kind: 'SH', value: 5 }, mdot: null },
    fouling: { hot: 0, cold: 0 },
    margin: 0.1,
    dpMax: { hot: null, cold: null },
    ...over,
  };
}

/** Typical water-cooled condenser: R410A at 40 C, 80 C gas, 3 K subcooling, water 30 -> 35 C. */
export function condenserCase(over = {}) {
  return {
    duty: 'condenser',
    mode: 'design',
    flow: 'counter',
    plate: plate('G2-530'),
    beta: 65,
    N: 40,
    Q: 60e3,
    hot: { fluid: refrigerant('R410A'), Tsat: C(40), inlet: { kind: 'T', value: C(80) }, outlet: { kind: 'SC', value: 3 }, mdot: null },
    cold: { fluid: water(), Tin: C(30), Tout: C(35), mdot: null },
    fouling: { hot: 0, cold: 0 },
    margin: 0.1,
    dpMax: { hot: null, cold: null },
    ...over,
  };
}
