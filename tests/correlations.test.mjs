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
  AMALFI_BETA_MAX,
} from '../js/core/correlations.js';
import { readFileSync } from 'node:fs';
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

test('the chevron-angle numbers quoted in the method section are what the equations give', () => {
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const L = 30;
  const M = 47.5;
  const H = 65;
  const arrow = (vals, d) => vals.map((v) => v.toFixed(d)).join(' → ');
  // single phase at Re 2000 (water, Pr 7)
  const f = [L, M, H].map((b) => martinFriction(2000, b));
  const nu = [L, M, H].map((b) => martinNu(2000, 7, b));
  assert.ok(page.includes(`Re 2000에서 ${arrow(f, 2)} (H가 L의 약 ${(f[2] / f[0]).toFixed(0)}배)`), arrow(f, 2));
  assert.ok(page.includes(`Nu ${arrow(nu, 0)} (약 ${(nu[2] / nu[0]).toFixed(1)}배)`), arrow(nu, 0));
  // boiling: the angle enters as a power of beta / 70 deg
  assert.equal(AMALFI_BETA_MAX, 70);
  assert.ok(page.includes(`H가 L의 ${Math.pow(H / L, 1.101).toFixed(1)}배 (본드수 4 미만), ${Math.pow(H / L, 0.248).toFixed(1)}배 (그 이상)`));
  // two-phase friction: the factor in front, taken from the function itself
  const sat = { rhol: 1100, rhov: 30, mul: 2e-4, muv: 1.2e-5, kl: 0.09, sigma: 0.008, hlv: 2e5 };
  const C = (beta) => {
    const geom = { dh: 0.0035, beta };
    const r = amalfiFriction(40, 0.5, geom, sat);
    return r.f / (15.698 * Math.pow(r.We, -0.475) * Math.pow(r.Bd, 0.255) * Math.pow(sat.rhol / sat.rhov, -0.571));
  };
  assert.ok(page.includes(`${arrow([L, M, H].map(C), 2)}. 70°를 넘으면 급증 (80°에서 ${C(80).toFixed(1)})`), arrow([L, M, H].map(C), 2));
  assert.ok(Math.abs(C(70) - (2.125 + 0.955)) < 1e-12);
  // the boiling coefficient follows the same powers in the function
  const boil = (beta, dh) => amalfiBoiling(40, 0.5, 8000, { dh, beta }, sat);
  const micro = [boil(L, 0.001), boil(H, 0.001)];
  const macro = [boil(L, 0.004), boil(H, 0.004)];
  assert.deepEqual([micro[0].regime, macro[0].regime], ['micro', 'macro']);
  assert.ok(rel(micro[1].Nu / micro[0].Nu, Math.pow(H / L, 1.101)) < 1e-12);
  assert.ok(rel(macro[1].Nu / macro[0].Nu, Math.pow(H / L, 0.248)) < 1e-12);
  // condensation: no angle in the equation at all
  const p = plateFromRecord({ id: 't', name: 't', W_mm: 112, Lp_mm: 479, Dport_mm: 24, b_mm: 2, pitch_mm: 7.5, t_mm: 0.3 });
  for (const [G, how] of [[40, { dT: 3 }], [40, { q: 8000 }], [120, { dT: 3 }]]) {
    const hs = [L, M, H].map((beta) => longoCondensation(G, 0.5, makeGeometry(p, beta, 40, 'hot'), sat, 3, how).h);
    assert.ok(hs[0] > 100 && Number.isFinite(hs[0]), `a real coefficient: ${hs[0]}`);
    assert.ok(hs.every((h) => h === hs[0]), `the same at every angle: ${hs}`);
  }
});
