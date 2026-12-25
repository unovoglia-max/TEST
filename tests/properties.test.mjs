// Accuracy of the property interpolation against values computed directly
// with CoolProp at off-grid states (tests/fixtures/property_checks.json).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readJson, refIndex, secondary, loadAllRefrigerants, rel } from './helpers.mjs';
import { getRefrigerant } from '../js/core/fluids/refrigerant.js';
import { makeWater, makeSolution, makeCustomLiquid } from '../js/core/fluids/liquid.js';

const checks = readJson('tests/fixtures/property_checks.json');
loadAllRefrigerants();

test('all refrigerants in the index load', () => {
  assert.ok(refIndex.length >= 20);
  for (const e of refIndex) assert.equal(getRefrigerant(e.id).id, e.id);
});

for (const e of refIndex) {
  test(`saturation table ${e.id} reproduces CoolProp`, () => {
    const r = getRefrigerant(e.id);
    const worst = {};
    const upd = (k, v) => (worst[k] = Math.max(worst[k] ?? 0, v));
    for (const c of checks.refrigerants[e.id]) {
      const s = r.sat(c.p);
      upd('Tbub', Math.abs(s.Tbub - c.sat.Tbub));
      upd('Tdew', Math.abs(s.Tdew - c.sat.Tdew));
      upd('hl', Math.abs(s.hl - c.sat.hl));
      upd('hv', Math.abs(s.hv - c.sat.hv));
      for (const k of ['rhol', 'rhov', 'cpl', 'cpv', 'mul', 'muv', 'kl', 'kv', 'sigma']) upd(k, rel(s[k], c.sat[k]));
    }
    assert.ok(worst.Tbub < 0.01 && worst.Tdew < 0.01, `T error ${JSON.stringify(worst)}`);
    assert.ok(worst.hl < 30 && worst.hv < 30, `h error ${JSON.stringify(worst)}`);
    for (const k of ['rhol', 'rhov']) assert.ok(worst[k] < 1e-3, `${k} ${worst[k]}`);
    // Blends computed with mixing rules have small kinks where a component
    // passes its own critical temperature; the cubic table smooths them.
    const tol = e.transport === 'mixing-rule' ? 1e-2 : 5e-3;
    for (const k of ['cpl', 'cpv']) assert.ok(worst[k] < 5e-3, `${k} ${worst[k]}`);
    for (const k of ['mul', 'muv', 'kl', 'kv', 'sigma']) assert.ok(worst[k] < tol, `${k} ${worst[k]}`);
  });

  test(`superheated vapour ${e.id} reproduces CoolProp`, () => {
    const r = getRefrigerant(e.id);
    for (const c of checks.refrigerants[e.id]) {
      const st = r.state(c.p, c.vap.h);
      assert.equal(st.phase, 'V');
      assert.ok(Math.abs(st.T - c.T) < 0.1, `T(p,h) off by ${st.T - c.T} K`);
      assert.ok(rel(st.rho, c.vap.rho) < 2e-3, `rho ${rel(st.rho, c.vap.rho)}`);
      assert.ok(rel(st.cp, c.vap.cp) < 1e-2, `cp ${rel(st.cp, c.vap.cp)}`);
      assert.ok(rel(st.mu, c.vap.mu) < 1e-2, `mu ${rel(st.mu, c.vap.mu)}`);
      assert.ok(rel(st.k, c.vap.k) < 1e-2, `k ${rel(st.k, c.vap.k)}`);
      // and the forward direction: enthalpy from (p, T)
      const hv = r.hFromSpec(c.p, { kind: 'T', value: c.T });
      assert.ok(Math.abs(hv - c.vap.h) < 150, `h(p,T) off by ${hv - c.vap.h} J/kg`);
    }
  });
}

test('state() is continuous across the saturation lines and round-trips', () => {
  for (const id of ['R410A', 'R407C', 'R134a', 'R454B', 'R744']) {
    const r = getRefrigerant(id);
    const p = Math.sqrt(r.pMin * r.pMax);
    const s = r.sat(p);
    const a = r.state(p, s.hl - 1e-6);
    const b = r.state(p, s.hl + 1e-6);
    assert.equal(a.phase, 'L');
    assert.equal(b.phase, 'TP');
    assert.ok(Math.abs(a.T - b.T) < 1e-3);
    const c = r.state(p, s.hv - 1e-6);
    const d = r.state(p, s.hv + 1e-6);
    assert.equal(c.phase, 'TP');
    assert.equal(d.phase, 'V');
    assert.ok(Math.abs(c.T - d.T) < 1e-3);
    assert.ok(rel(d.rho, s.rhov) < 1e-6);
    // inverse saturation functions
    assert.ok(rel(r.pDew(s.Tdew), p) < 1e-8);
    assert.ok(rel(r.pBub(s.Tbub), p) < 1e-8);
    // subcooled liquid: 5 K below the bubble point
    const hsc = r.hFromSpec(p, { kind: 'SC', value: 5 });
    const l = r.state(p, hsc);
    assert.equal(l.phase, 'L');
    assert.ok(Math.abs(l.T - (s.Tbub - 5)) < 1e-6);
    assert.ok(Math.abs(l.subcooling - 5) < 1e-6);
    // superheat 7.3 K
    const hsh = r.hFromSpec(p, { kind: 'SH', value: 7.3 });
    const v = r.state(p, hsh);
    assert.ok(Math.abs(v.superheat - 7.3) < 1e-6);
    // quality
    const hx = r.hFromSpec(p, { kind: 'x', value: 0.37 });
    assert.ok(Math.abs(r.state(p, hx).x - 0.37) < 1e-12);
  }
});

test('out-of-range saturation temperature raises a readable error', () => {
  const r = getRefrigerant('R410A');
  assert.throws(() => r.pDew(273.15 + 90), /범위/);
  assert.throws(() => r.pDew(273.15 - 120), /범위/);
});

test('secondary fluids reproduce CoolProp', () => {
  for (const c of checks.secondary) {
    const f = c.fluid === 'water' ? makeWater(secondary) : makeSolution(secondary, c.fluid, c.c);
    const p = f.props(c.T);
    assert.ok(rel(p.rho, c.rho) < 1.5e-3, `${c.fluid} ${c.c} rho ${rel(p.rho, c.rho)}`);
    assert.ok(rel(p.cp, c.cp) < 3e-3, `${c.fluid} ${c.c} cp ${rel(p.cp, c.cp)}`);
    assert.ok(rel(p.k, c.k) < 3e-3, `${c.fluid} ${c.c} k ${rel(p.k, c.k)}`);
    assert.ok(rel(p.mu, c.mu) < 2e-2, `${c.fluid} ${c.c} mu ${rel(p.mu, c.mu)}`);
    if (c.Tfreeze) assert.ok(Math.abs(f.Tfreeze - c.Tfreeze) < 0.3, `${c.fluid} ${c.c} Tfreeze ${f.Tfreeze - c.Tfreeze}`);
  }
});

test('liquid enthalpy and its inverse are consistent', () => {
  for (const f of [makeWater(secondary), makeSolution(secondary, 'MEG', 0.33), makeSolution(secondary, 'MPG', 0.02)]) {
    for (const T of [f.Tmin + 0.5, 280, 300.7, 333.3, f.Tmax - 0.5]) {
      assert.ok(Math.abs(f.Tofh(f.h(T)) - T) < 1e-9, `${f.label} T=${T}`);
    }
    // dh/dT equals cp
    const T = 301.3;
    const cpNum = (f.h(T + 0.01) - f.h(T - 0.01)) / 0.02;
    assert.ok(rel(cpNum, f.props(T).cp) < 1e-6);
  }
  assert.ok(Math.abs(makeWater(secondary).h(273.15)) < 1e-9);
  assert.ok(Math.abs(makeSolution(secondary, 'MEG', 0.3).h(273.15)) < 1e-9);
});

test('custom liquid: constant properties and Andrade viscosity', () => {
  const f = makeCustomLiquid({ rho: 870, cp: 1900, k: 0.13, mu1: 0.05, T1: 313.15, mu2: 0.008, T2: 373.15 });
  assert.ok(rel(f.props(313.15).mu, 0.05) < 2e-3);
  assert.ok(rel(f.props(373.15).mu, 0.008) < 2e-3);
  const mid = f.props(343.15).mu;
  assert.ok(mid < 0.05 && mid > 0.008);
  assert.ok(rel(f.h(350) - f.h(300), 1900 * 50) < 1e-12);
  const g = makeCustomLiquid({ rho: 1000, cp: 4000, k: 0.5, mu1: 0.001 });
  assert.ok(rel(g.props(250).mu, 0.001) < 1e-12);
});
