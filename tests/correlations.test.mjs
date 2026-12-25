// Correlations against reference values (see tools/gen_reference_values.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readJson, rel } from './helpers.mjs';
import {
  martinFriction,
  martinNu,
  singlePhase,
  amalfiBoiling,
  amalfiFriction,
  longoCondensation,
  equivalentReynolds,
  webbSuperheatedFlux,
  silverBellGhaly,
  homogeneousDensity,
} from '../js/core/correlations.js';
import { enlargementFactor, enlargementFactorApprox, makeGeometry, plateFromRecord } from '../js/core/geometry.js';

const refs = readJson('tests/fixtures/correlation_refs.json');

test('Martin friction factor and Nusselt number agree with the fluids / ht packages', () => {
  for (const r of refs.library.martin) {
    assert.ok(rel(martinFriction(r.Re, r.beta), r.f) < 1e-12, `f at Re=${r.Re}, beta=${r.beta}`);
    assert.ok(rel(martinNu(r.Re, r.Pr, r.beta), r.Nu) < 1e-12, `Nu at Re=${r.Re}, beta=${r.beta}`);
  }
});

test('Martin: documented spot value and trends', () => {
  // fluids docs: friction_plate_Martin_VDI(Re=20000, chevron_angle=45) = 0.781589041624
  assert.ok(Math.abs(martinFriction(20000, 45) - 0.781589041624) < 1e-10);
  // friction falls with Re and rises with the chevron angle
  assert.ok(martinFriction(1000, 60) > martinFriction(5000, 60));
  assert.ok(martinFriction(5000, 65) > martinFriction(5000, 30));
  // wall viscosity correction: exponent 1/6
  assert.ok(rel(martinNu(3000, 5, 60, 2) / martinNu(3000, 5, 60, 1), 2 ** (1 / 6)) < 1e-12);
});

test('enlargement factor equals the arc-length integral (fluids PlateExchanger)', () => {
  for (const g of refs.library.enlargement) {
    assert.ok(rel(enlargementFactor(g.b, g.pitch), g.phi) < 1e-9, `phi for b=${g.b}`);
    assert.ok(rel(enlargementFactorApprox(g.b, g.pitch), g.phi) < 3e-3); // three-point formula: within 0.3 %
  }
  assert.equal(enlargementFactor(0, 0.007), 1);
});

test('geometry: channel split, areas and hydraulic diameter', () => {
  const p = plateFromRecord({ id: 't', name: 't', W_mm: 112, Lp_mm: 479, Dport_mm: 24, b_mm: 2, pitch_mm: 7.5, t_mm: 0.3 });
  const g = makeGeometry(p, 65, 40, 'cold');
  assert.equal(g.nChannels, 39);
  assert.deepEqual(g.channels, { hot: 19, cold: 20 });
  assert.deepEqual(makeGeometry(p, 65, 41, 'cold').channels, { hot: 20, cold: 20 });
  assert.deepEqual(makeGeometry(p, 65, 40, 'hot').channels, { hot: 20, cold: 19 });
  assert.ok(rel(g.Atotal, 38 * g.phi * 0.112 * 0.455) < 1e-12);
  assert.ok(rel(g.dh, 0.004 / g.phi) < 1e-12);
  assert.ok(rel(g.Rwall, 0.0003 / 15) < 1e-12);
  assert.throws(() => makeGeometry(p, 85, 40), /쉐브론/);
  assert.throws(() => makeGeometry(p, 65, 2), /판 수/);
  // catalogue area overrides the computed one
  assert.equal(makeGeometry({ ...p, areaPerPlate: 0.063 }, 65, 12).Atotal, 0.63);
});

test('single-phase helper is consistent with the dimensionless functions', () => {
  const geom = { dh: 0.0034, beta: 60 };
  const props = { rho: 998, mu: 1.0e-3, k: 0.6, Pr: 7 };
  const r = singlePhase(400, geom, props);
  assert.ok(rel(r.Re, (400 * 0.0034) / 1e-3) < 1e-12);
  assert.ok(rel(r.h, (martinNu(r.Re, 7, 60) * 0.6) / 0.0034) < 1e-12);
  assert.ok(rel(r.dpdz, (martinFriction(r.Re, 60) / 0.0034) * ((400 * 400) / (2 * 998))) < 1e-12);
});

test('two-phase correlations reproduce the transcribed equations', () => {
  for (const c of refs.transcribed.two_phase) {
    const geom = { dh: c.dh, de: c.de, beta: c.beta, Lht: c.Lht };
    const sat = c.sat;
    assert.ok(rel(amalfiBoiling(c.G, c.x, c.q, geom, sat).h, c.h_boiling) < 1e-10, 'boiling ' + c.fluid);
    assert.ok(rel(amalfiFriction(c.G, c.x, geom, sat).dpdz, c.dpdz) < 1e-10, 'friction ' + c.fluid);
    const prL = (sat.cpl * sat.mul) / sat.kl;
    const l = longoCondensation(c.G, c.x, geom, sat, prL, { dT: c.dT });
    assert.ok(rel(l.Reeq, c.Reeq) < 1e-12);
    assert.ok(rel(l.hForced, c.h_forced) < 1e-10);
    assert.ok(rel(l.hGravity, c.h_gravity) < 1e-10);
    assert.equal(l.h, Math.max(l.hForced, l.hGravity));
    // heat-flux form of the Nusselt branch is the same equation: q = h dT
    const viaQ = longoCondensation(c.G, c.x, geom, sat, prL, { q: c.h_gravity * c.dT });
    assert.ok(rel(viaQ.hGravity, c.h_gravity) < 1e-10);
  }
});

test('Amalfi: regime switch at Bd = 4 and expected trends', () => {
  const sat = refs.transcribed.two_phase[0].sat;
  const macro = amalfiBoiling(30, 0.5, 8000, { dh: 0.0034, beta: 65 }, sat);
  const micro = amalfiBoiling(30, 0.5, 8000, { dh: 0.0012, beta: 65 }, sat);
  assert.equal(macro.regime, 'macro');
  assert.equal(micro.regime, 'micro');
  assert.ok(macro.Bd > 4 && micro.Bd < 4);
  // h grows with heat flux (Bo^0.198) and with quality
  const g = { dh: 0.0034, beta: 65 };
  assert.ok(rel(amalfiBoiling(30, 0.5, 16000, g, sat).h / macro.h, 2 ** 0.198) < 1e-12);
  assert.ok(amalfiBoiling(30, 0.8, 8000, g, sat).h > macro.h);
  // friction gradient grows with quality and mass flux
  assert.ok(amalfiFriction(30, 0.8, g, sat).dpdz > amalfiFriction(30, 0.3, g, sat).dpdz);
  assert.ok(amalfiFriction(60, 0.5, g, sat).dpdz > amalfiFriction(30, 0.5, g, sat).dpdz);
});

test('small helpers', () => {
  assert.ok(rel(homogeneousDensity(0, 1000, 10), 1000) < 1e-12);
  assert.ok(rel(homogeneousDensity(1, 1000, 10), 10) < 1e-12);
  const sat = { rhol: 1000, rhov: 40, mul: 1e-4 };
  assert.ok(rel(equivalentReynolds(50, 0, { de: 0.004 }, sat), (50 * 0.004) / 1e-4) < 1e-12);
  assert.ok(rel(equivalentReynolds(50, 1, { de: 0.004 }, sat), ((50 * 0.004) / 1e-4) * 5) < 1e-12);
  // Webb: saturated vapour (Tb = Tsat) reduces to plain condensation
  assert.equal(webbSuperheatedFlux(2000, 300, 1200, 150e3, 313, 313, 310), 6000);
  assert.ok(webbSuperheatedFlux(2000, 300, 1200, 150e3, 343, 313, 310) > 6000 + 300 * 30);
  // Silver-Bell-Ghaly: no glide, no change; glide lowers the coefficient
  assert.equal(silverBellGhaly(3000, 300, 0.5, 1000, 0, 2e5), 3000);
  assert.ok(silverBellGhaly(3000, 300, 0.5, 1000, 6, 2e5) < 3000);
});
