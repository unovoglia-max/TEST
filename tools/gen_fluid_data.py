#!/usr/bin/env python3
"""Generate the fluid property tables used by the BPHE designer.

All numbers come from CoolProp (https://www.coolprop.org). The web app only
interpolates these tables, so this script is the single place where physical
property data enters the project.

Usage (from the repository root):

    python3 -m venv .venv && .venv/bin/pip install CoolProp numpy
    .venv/bin/python tools/gen_fluid_data.py

Outputs
    data/refrigerants/<id>.json   saturation + superheated-vapour tables
    data/refrigerants/index.json  list of available refrigerants
    data/secondary.json           water, glycols and brines (liquid only)
    tests/fixtures/property_checks.json   off-grid reference points for tests

Table layout for a refrigerant
    sat   rows on a pressure grid that is uniform in ln(p):
          Tbub, Tdew [K]; hl, hv [J/kg]; rhol, rhov [kg/m3]; cpl, cpv [J/kg/K];
          mul, muv [Pa s]; kl, kv [W/m/K]; sigma [N/m]
    sh    superheated vapour on (every k-th pressure) x (superheat above dew):
          dh = h - hv_sat [J/kg] and the ratios rho/rho_v, cp/cp_v, mu/mu_v,
          k/k_v, so the table joins the saturation line exactly at 0 K.

Mixtures that CoolProp models with the multi-fluid Helmholtz mixture model
(R454B, R513A, ...) have no transport-property model there. For those the
viscosity, conductivity and surface tension are ESTIMATED from the pure
components with standard mixing rules (see MixtureModel below; benchmark in
tools/bench_mixing_rules.py). The JSON marks them with "transport": "mixing-rule".
"""
from __future__ import annotations

import json
import math
import os
import random
import sys
import time

import CoolProp
import CoolProp.CoolProp as CP
from CoolProp.CoolProp import AbstractState, PropsSI

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_REF = os.path.join(ROOT, "data", "refrigerants")
OUT_SEC = os.path.join(ROOT, "data", "secondary.json")
OUT_CHK = os.path.join(ROOT, "tests", "fixtures", "property_checks.json")

N_SAT = 121                 # pressure nodes of the saturation table
SH_EVERY = 2                # the superheat table uses every 2nd pressure node
SH_GRID = [0, 2, 5, 10, 15, 20, 30, 40, 50, 65, 80, 100, 125, 150]  # K above dew
T_LOW = 203.15              # -70 C, lowest dew temperature tabulated
SAT_COLS = ["Tbub", "Tdew", "hl", "hv", "rhol", "rhov", "cpl", "cpv",
            "mul", "muv", "kl", "kv", "sigma"]
SH_COLS = ["dh", "rrho", "rcp", "rmu", "rk"]

# id, CoolProp name, kind, composition text (mass %), margin below the critical temperature [K]
REFRIGERANTS = [
    dict(id="R134a", cp="R134a", kind="pure", comp="CH2FCF3"),
    dict(id="R32", cp="R32", kind="pure", comp="CH2F2"),
    dict(id="R410A", cp="R410A", kind="pseudo-pure", comp="R32/R125 (50/50)"),
    dict(id="R407C", cp="R407C", kind="pseudo-pure", comp="R32/R125/R134a (23/25/52)"),
    dict(id="R404A", cp="R404A", kind="pseudo-pure", comp="R125/R143a/R134a (44/52/4)"),
    dict(id="R507A", cp="R507A", kind="pseudo-pure", comp="R125/R143a (50/50)"),
    dict(id="R290", cp="R290", kind="pure", comp="프로판 C3H8"),
    dict(id="R600a", cp="R600a", kind="pure", comp="이소부탄 C4H10"),
    dict(id="R1270", cp="R1270", kind="pure", comp="프로필렌 C3H6"),
    dict(id="R1234yf", cp="R1234yf", kind="pure", comp="CF3CF=CH2"),
    dict(id="R1234ze(E)", cp="R1234ze(E)", kind="pure", comp="CF3CH=CHF"),
    dict(id="R22", cp="R22", kind="pure", comp="CHClF2"),
    dict(id="R152a", cp="R152a", kind="pure", comp="CH3CHF2"),
    dict(id="R245fa", cp="R245fa", kind="pure", comp="CF3CH2CHF2"),
    dict(id="R717", cp="R717", kind="pure", comp="암모니아 NH3"),
    dict(id="R744", cp="R744", kind="pure", comp="이산화탄소 CO2"),
    dict(id="R454B", cp="R454B.mix", kind="mixture", comp="R32/R1234yf (68.9/31.1)"),
    dict(id="R452B", cp="R452B.mix", kind="mixture", comp="R32/R125/R1234yf (67/7/26)"),
    dict(id="R513A", cp="R513A.mix", kind="mixture", comp="R1234yf/R134a (56/44)"),
    dict(id="R448A", cp="R448A.mix", kind="mixture", comp="R32/R125/R1234yf/R134a/R1234ze(E) (26/26/20/21/7)"),
    dict(id="R449A", cp="R449A.mix", kind="mixture", comp="R32/R125/R1234yf/R134a (24.3/24.7/25.3/25.7)"),
    dict(id="R454C", cp="R454C.mix", kind="mixture", comp="R32/R1234yf (21.5/78.5)"),
]


def sig(v, n=6):
    """Round to n significant digits (keeps the JSON small)."""
    if v is None or not math.isfinite(v):
        return None
    return float(f"{v:.{n}g}")


# --------------------------------------------------------------------------
# Property evaluators
# --------------------------------------------------------------------------

def vapour_transport(AS, T, p):
    """Viscosity and conductivity of a vapour state that `AS` already holds.

    CoolProp's extended-corresponding-states conductivity model fails to
    converge for a few low-temperature saturated-vapour states (R32 below
    about -40 C). There the vapour is close to ideal, so fall back to the
    same temperature at a lower pressure (difference to the saturated value
    is ~1-3 %, far below the accuracy of any plate correlation).
    """
    try:
        return AS.viscosity(), AS.conductivity()
    except Exception:
        pass
    last = None
    for fac in (0.98, 0.9, 0.5, 0.1, 0.01):
        AS.specify_phase(CP.iphase_gas)
        try:
            AS.update(CP.PT_INPUTS, p * fac, T)
            return AS.viscosity(), AS.conductivity()
        except Exception as exc:
            last = exc
        finally:
            AS.specify_phase(CP.iphase_not_imposed)
    raise RuntimeError(f"vapour transport failed at T={T:.2f} K, p={p:.0f} Pa: {last}")

class PureModel:
    """Pure and pseudo-pure fluids: everything straight from CoolProp."""

    transport = "coolprop"

    def __init__(self, name):
        self.name = name
        self.AS = AbstractState("HEOS", name)
        self.M = self.AS.molar_mass()
        self.Tc = self.AS.T_critical()
        self.pc = self.AS.p_critical()
        self.Tmin = PropsSI("Tmin", name)

    def p_dew(self, T):
        self.AS.update(CP.QT_INPUTS, 1.0, T)
        return self.AS.p()

    def p_bub(self, T):
        self.AS.update(CP.QT_INPUTS, 0.0, T)
        return self.AS.p()

    def _T_sat(self, q, p):
        """Saturation temperature at pressure p for quality q (0 bubble, 1 dew).

        Solved on temperature with QT flashes (bisection + secant). The direct
        PQ flash is avoided because it is unreliable for the pseudo-pure
        fluids (R404A, R407C, R410A, R507A), whose bubble and dew lines come
        from separate ancillary equations.
        """
        AS = self.AS

        def f(T):
            AS.update(CP.QT_INPUTS, q, T)
            return math.log(AS.p() / p)

        lo, hi = max(self.Tmin + 0.5, 150.0), self.Tc - 0.5
        flo, fhi = f(lo), f(hi)
        if flo > 0 or fhi < 0:
            raise ValueError(f"{self.name}: p={p:.1f} Pa outside the saturation range")
        T = 0.5 * (lo + hi)
        for _ in range(200):
            fT = f(T)
            if abs(fT) < 1e-13:
                break
            if fT > 0:
                hi, fhi = T, fT
            else:
                lo, flo = T, fT
            Tn = lo - flo * (hi - lo) / (fhi - flo)          # regula falsi step
            if not (lo < Tn < hi) or (hi - lo) > 5.0:
                Tn = 0.5 * (lo + hi)
            if abs(Tn - T) < 1e-11:
                T = Tn
                break
            T = Tn
        return T

    def sat(self, p):
        AS = self.AS
        Tb = self._T_sat(0.0, p)
        AS.update(CP.QT_INPUTS, 0.0, Tb)
        hl, rl, cl = AS.hmass(), AS.rhomass(), AS.cpmass()
        ml, kl = AS.viscosity(), AS.conductivity()
        try:
            s = AS.surface_tension()
        except Exception:
            s = PropsSI("I", "T", Tb, "Q", 0, self.name)
        Td = self._T_sat(1.0, p)
        AS.update(CP.QT_INPUTS, 1.0, Td)
        hv, rv, cv = AS.hmass(), AS.rhomass(), AS.cpmass()
        mv, kv = vapour_transport(AS, Td, AS.p())
        return dict(Tbub=Tb, Tdew=Td, hl=hl, hv=hv, rhol=rl, rhov=rv, cpl=cl, cpv=cv,
                    mul=ml, muv=mv, kl=kl, kv=kv, sigma=s)

    def vapour_thermo(self, p, T):
        AS = self.AS
        AS.update(CP.PT_INPUTS, p, T)
        return dict(h=AS.hmass(), rho=AS.rhomass(), cp=AS.cpmass())

    def vapour(self, p, T):
        out = self.vapour_thermo(p, T)
        out["mu"], out["k"] = vapour_transport(self.AS, T, p)
        return out


class MixtureModel:
    """Multi-fluid mixture model for thermodynamics + mixing rules for transport."""

    transport = "mixing-rule"

    def __init__(self, name):
        self.name = name
        self.AS = AbstractState("HEOS", name)
        self.comps = self.AS.fluid_names()
        self.z = list(self.AS.get_mole_fractions())
        self.M = self.AS.molar_mass()
        self.Tc = self.AS.T_critical()
        self.pc = self.AS.p_critical()
        self.pures = [AbstractState("HEOS", c) for c in self.comps]
        self.Mi = [a.molar_mass() for a in self.pures]
        self.Tci = [a.T_critical() for a in self.pures]
        self.pci = [a.p_critical() for a in self.pures]
        self.Tmini = [PropsSI("Tmin", c) for c in self.comps]
        self.Tmin = max(PropsSI("Tmin", c) for c in self.comps)
        mtot = sum(zi * Mi for zi, Mi in zip(self.z, self.Mi))
        self.w = [zi * Mi / mtot for zi, Mi in zip(self.z, self.Mi)]

    # -- pure-component reference states used by the mixing rules ------------
    # A component of a blend is often close to, or above, its own critical
    # temperature (R125: 66 C) while the blend is still far from critical.
    # Evaluating the pure fluid at the blend temperature then gives nonsense
    # (collapsing liquid viscosity, critical conductivity peaks, zero surface
    # tension). The states below avoid that and were chosen by benchmarking
    # against CoolProp's dedicated transport models for R410A, R407C, R404A
    # and R507A from -40 C to Tc - 8 K (tools/bench_mixing_rules.py).
    def _liq(self, i, T):
        """Saturated liquid of pure component i at the reduced temperature of
        the blend, T_i = T * Tc_i / Tc_blend (corresponding states)."""
        a = self.pures[i]
        a.update(CP.QT_INPUTS, 0.0, max(T * self.Tci[i] / self.Tc, self.Tmini[i] + 0.5))
        return a

    def _gas(self, i, T, p):
        a = self.pures[i]
        a.specify_phase(CP.iphase_gas)
        try:
            a.update(CP.PT_INPUTS, p, T)
        finally:
            a.specify_phase(CP.iphase_not_imposed)
        return vapour_transport(a, T, p)

    def _gas_or_sat(self, i, T, p):
        """(mu, k) of pure component i at (T, p) as a gas, or as saturated
        vapour at T when the pure fluid would be liquid at that pressure."""
        a = self.pures[i]
        if T < 0.999 * self.Tci[i]:
            a.update(CP.QT_INPUTS, 1.0, T)
            ps = a.p()
            if p >= ps:
                return vapour_transport(a, T, ps)
        return self._gas(i, T, p)

    def _vap_mu(self, i, T, p):
        """Vapour viscosity of component i: dilute-gas value at T times the
        dense-gas ratio at the blend's reduced state (T Tc_i/Tc, p pc_i/pc)."""
        Ti, pi = T * self.Tci[i] / self.Tc, p * self.pci[i] / self.pc
        mu0_T = self._gas(i, T, 1000.0)[0]
        mu0_i = self._gas(i, Ti, 1000.0)[0]
        return mu0_T * self._gas_or_sat(i, Ti, pi)[0] / mu0_i

    def _vap_k(self, i, T, p, tau=0.95):
        """Vapour conductivity of component i at T and the blend pressure,
        with the pressure capped at the component's saturation pressure at
        min(T, tau Tc_i) so the pure fluid stays clear of its critical region."""
        a = self.pures[i]
        a.update(CP.QT_INPUTS, 1.0, min(T, tau * self.Tci[i]))
        ps = a.p()
        if p >= ps and T <= tau * self.Tci[i]:
            return vapour_transport(a, T, ps)[1]
        return self._gas(i, T, min(p, ps))[1]

    def mixture_transport_liquid(self, T, p=None):
        """Liquid at bulk composition (pure components from _liq).
        viscosity     Grunberg-Nissan without interaction term: ln mu = sum x_i ln mu_i
        conductivity  Li (1976): k = sum_i sum_j phi_i phi_j k_ij with volume
                      fractions phi and k_ij = 2 / (1/k_i + 1/k_j)
        surface tens. mass-fraction average

        Deviation from CoolProp's dedicated models for R410A, R407C, R404A and
        R507A, -40 C .. Tc - 8 K (mean absolute / largest): viscosity
        3.9 % / 19 %, conductivity 4.1 % / 21 %, surface tension 0.7 % / 3 %.
        """
        n = len(self.comps)
        ln_mu, s = 0.0, 0.0
        k, vol = [], []
        for i in range(n):
            a = self._liq(i, T)
            ln_mu += self.z[i] * math.log(a.viscosity())
            k.append(a.conductivity())
            vol.append(self.w[i] / a.rhomass())
            s += self.w[i] * a.surface_tension()
        vs = sum(vol)
        phi = [v / vs for v in vol]
        k_m = sum(phi[i] * phi[j] * 2.0 / (1.0 / k[i] + 1.0 / k[j]) for i in range(n) for j in range(n))
        return math.exp(ln_mu), k_m, s

    def mixture_transport_vapour(self, T, p):
        """Vapour at bulk composition: Wilke (viscosity) and Wassiljewa with
        the Mason-Saxena interaction terms (conductivity); pure components
        from _vap_mu and _vap_k."""
        n = len(self.comps)
        mu = [self._vap_mu(i, T, p) for i in range(n)]
        kk = [self._vap_k(i, T, p) for i in range(n)]
        mu_m, k_m = 0.0, 0.0
        for i in range(n):
            den = 0.0
            for j in range(n):
                phi = (1 + (mu[i] / mu[j]) ** 0.5 * (self.Mi[j] / self.Mi[i]) ** 0.25) ** 2 \
                    / (8 * (1 + self.Mi[i] / self.Mi[j])) ** 0.5
                den += self.z[j] * phi
            mu_m += self.z[i] * mu[i] / den
            k_m += self.z[i] * kk[i] / den
        return mu_m, k_m

    # -- saturation lines ----------------------------------------------------
    # CoolProp's mixture flashes fail sporadically at higher reduced
    # temperatures. Instead of flashing at each table pressure, both
    # saturation lines are swept in temperature (QT flashes, 0.25 K steps),
    # failed or inconsistent points are dropped, and the table pressures are
    # then interpolated from the surviving points.
    def build_lines(self, T_lo, T_hi, step=0.25):
        self.lines = {}
        for q in (0.0, 1.0):
            pts = []
            n = int(round((T_hi - T_lo) / step)) + 1
            for i in range(n):
                T = T_lo + i * step
                try:
                    self.AS.update(CP.QT_INPUTS, q, T)
                    p, h, r, c = self.AS.p(), self.AS.hmass(), self.AS.rhomass(), self.AS.cpmass()
                except Exception:
                    continue
                if not all(math.isfinite(v) for v in (p, h, r, c)) or p <= 0 or r <= 0 or c <= 0:
                    continue
                pts.append((T, math.log(p), h, r, c))
            # keep only points that continue the line smoothly (drops wrong roots)
            good = []
            for pt in pts:
                if len(good) >= 2:
                    (T1, l1, h1, r1, c1), (T2, l2, h2, r2, c2) = good[-2], good[-1]
                    f = (pt[0] - T2) / (T2 - T1)
                    l_pred, r_pred = l2 + f * (l2 - l1), r2 + f * (r2 - r1)
                    if abs(pt[1] - l_pred) > 0.01 + 0.02 * abs(pt[0] - T2) or abs(pt[3] / r_pred - 1) > 0.03 + 0.03 * abs(pt[0] - T2):
                        continue
                    if pt[1] <= l2:
                        continue
                good.append(pt)
            self.lines[q] = good
        # usable upper limit: last temperature before the first gap wider than 5 K
        # (narrower gaps are bridged by the cubic interpolation in _line_at)
        t_max = T_hi
        for q in (0.0, 1.0):
            g = self.lines[q]
            last = g[0][0]
            for pt in g[1:]:
                if pt[0] - last > 5.0:
                    break
                last = pt[0]
            t_max = min(t_max, last)
            self.lines[q] = [pt for pt in g if pt[0] <= last + 1e-9]
        return t_max

    def _line_at(self, q, p):
        g = self.lines[q]
        lp = math.log(p)
        lo, hi = 0, len(g) - 1
        if lp < g[0][1] - 1e-9 or lp > g[-1][1] + 1e-9:
            raise ValueError(f"{self.name}: p={p:.0f} Pa outside the tabulated saturation line (q={q})")
        while hi - lo > 1:
            mid = (lo + hi) // 2
            if g[mid][1] <= lp:
                lo = mid
            else:
                hi = mid
        # local cubic (Lagrange) interpolation through 4 neighbours
        i0 = max(0, min(len(g) - 4, lo - 1))
        xs = [g[i0 + k][1] for k in range(4)]
        out = []
        for col in (0, 2, 3, 4):
            ys = [g[i0 + k][col] for k in range(4)]
            v = 0.0
            for a_ in range(4):
                w = 1.0
                for b_ in range(4):
                    if a_ != b_:
                        w *= (lp - xs[b_]) / (xs[a_] - xs[b_])
                v += w * ys[a_]
            out.append(v)
        return out   # T, h, rho, cp

    def p_dew(self, T):
        g = self.lines[1.0]
        for (T1, l1, *_), (T2, l2, *_) in zip(g, g[1:]):
            if T1 <= T <= T2:
                return math.exp(l1 + (l2 - l1) * (T - T1) / (T2 - T1))
        raise ValueError("T outside dew line")

    def p_bub(self, T):
        g = self.lines[0.0]
        for (T1, l1, *_), (T2, l2, *_) in zip(g, g[1:]):
            if T1 <= T <= T2:
                return math.exp(l1 + (l2 - l1) * (T - T1) / (T2 - T1))
        raise ValueError("T outside bubble line")

    def sat(self, p):
        Tb, hl, rl, cl = self._line_at(0.0, p)
        Td, hv, rv, cv = self._line_at(1.0, p)
        ml, kl, s = self.mixture_transport_liquid(Tb)
        mv, kv = self.mixture_transport_vapour(Td, p)
        return dict(Tbub=Tb, Tdew=Td, hl=hl, hv=hv, rhol=rl, rhov=rv, cpl=cl, cpv=cv,
                    mul=ml, muv=mv, kl=kl, kv=kv, sigma=s)

    def vapour_thermo(self, p, T):
        AS = self.AS
        AS.specify_phase(CP.iphase_gas)
        try:
            AS.update(CP.PT_INPUTS, p, T)
            return dict(h=AS.hmass(), rho=AS.rhomass(), cp=AS.cpmass())
        finally:
            AS.specify_phase(CP.iphase_not_imposed)

    def vapour(self, p, T):
        out = self.vapour_thermo(p, T)
        out["mu"], out["k"] = self.mixture_transport_vapour(T, p)
        return out


# --------------------------------------------------------------------------
# Table construction
# --------------------------------------------------------------------------
def build_refrigerant(spec, rng):
    kind = spec["kind"]
    model = MixtureModel(spec["cp"]) if kind == "mixture" else PureModel(spec["cp"])
    T_lo = max(T_LOW, model.Tmin + 2.0)
    if kind == "mixture":
        T_hi = model.build_lines(T_lo - 12.0, model.Tc - 8.0)
        p_lo = max(model.p_dew(T_lo), math.exp(model.lines[0.0][0][1]))
        p_hi = min(model.p_dew(T_hi), math.exp(model.lines[0.0][-1][1]))
    else:
        T_hi = model.Tc - 4.0
        p_lo = model.p_dew(T_lo)
        if kind != "pure":
            # zeotropes: the bubble point at p_lo is colder than the dew point and
            # must stay inside the validity range of the equation of state
            p_lo = max(p_lo, model.p_bub(max(model.Tmin + 1.0, T_LOW - 12.0)))
        p_hi = model.p_dew(T_hi)
    ln0, ln1 = math.log(p_lo), math.log(p_hi)
    dln = (ln1 - ln0) / (N_SAT - 1)
    rows = []
    for i in range(N_SAT):
        p = math.exp(ln0 + i * dln)
        rows.append(model.sat(p))
    sat_data = [[sig(r[c], 8 if c in ("Tbub", "Tdew", "hl", "hv") else 6) for c in SAT_COLS] for r in rows]

    ip = list(range(0, N_SAT, SH_EVERY))
    if ip[-1] != N_SAT - 1:
        ip.append(N_SAT - 1)
    sh_data = []
    n_extrap = 0
    for i in ip:
        p = math.exp(ln0 + i * dln)
        r0 = rows[i]
        line = []
        for dT in SH_GRID:
            if dT == 0:
                line.append([0.0, 1.0, 1.0, 1.0, 1.0])
                continue
            try:
                v = model.vapour(p, r0["Tdew"] + dT)
                rmu, rk = v["mu"] / r0["muv"], v["k"] / r0["kv"]
            except RuntimeError:
                # Transport model did not converge (seen only at very high
                # superheat): continue the last two points linearly in dT.
                v = model.vapour_thermo(p, r0["Tdew"] + dT)
                (d1, a1), (d2, a2) = (SH_GRID[len(line) - 2], line[-2]), (SH_GRID[len(line) - 1], line[-1])
                f = (dT - d2) / (d2 - d1)
                rmu = a2[3] + f * (a2[3] - a1[3])
                rk = a2[4] + f * (a2[4] - a1[4])
                n_extrap += 1
            line.append([sig(v["h"] - r0["hv"], 7), sig(v["rho"] / r0["rhov"]), sig(v["cp"] / r0["cpv"]),
                         sig(rmu), sig(rk)])
        sh_data.append(line)

    glide = max(r["Tdew"] - r["Tbub"] for r in rows)
    out = dict(
        id=spec["id"], kind=kind, composition=spec["comp"],
        M=sig(model.M, 7), Tcrit=sig(model.Tc, 7), pcrit=sig(model.pc, 7),
        transport=model.transport,
        source=f"CoolProp {CoolProp.__version__} (HEOS)",
        TdewMin=sig(rows[0]["Tdew"], 7), TdewMax=sig(rows[-1]["Tdew"], 7),
        glideMax=sig(glide, 4),
        shTransportExtrapolated=n_extrap,
        sat=dict(lnP0=ln0, dlnP=dln, n=N_SAT, cols=SAT_COLS, data=sat_data),
        sh=dict(iP=ip, dT=SH_GRID, cols=SH_COLS, data=sh_data),
    )

    # off-grid check points, evaluated directly (not from the table)
    checks = []
    for _ in range(8):
        p = math.exp(rng.uniform(ln0 + 0.02 * (ln1 - ln0), ln1 - 0.02 * (ln1 - ln0)))
        r = model.sat(p)
        for _try in range(20):
            dT = rng.uniform(1.0, 120.0)
            try:
                v = model.vapour(p, r["Tdew"] + dT)
                break
            except RuntimeError:
                continue
        checks.append(dict(p=p, sat=r, T=r["Tdew"] + dT, vap=v))
    return out, checks


def write_refrigerant_json(path, obj):
    """Compact JSON, but one table row per line so diffs stay readable."""
    sat, sh = obj["sat"], obj["sh"]
    head = {k: v for k, v in obj.items() if k not in ("sat", "sh")}
    lines = ["{"]
    for k, v in head.items():
        lines.append(f"  {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)},")
    lines.append('  "sat": {')
    for k in ("lnP0", "dlnP", "n", "cols"):
        lines.append(f"    {json.dumps(k)}: {json.dumps(sat[k])},")
    lines.append('    "data": [')
    lines.append(",\n".join("      " + json.dumps(r, separators=(",", ":")) for r in sat["data"]))
    lines.append("    ]")
    lines.append("  },")
    lines.append('  "sh": {')
    for k in ("iP", "dT", "cols"):
        lines.append(f"    {json.dumps(k)}: {json.dumps(sh[k], separators=(',', ':'))},")
    lines.append('    "data": [')
    lines.append(",\n".join("      " + json.dumps(r, separators=(",", ":")) for r in sh["data"]))
    lines.append("    ]")
    lines.append("  }")
    lines.append("}")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


# --------------------------------------------------------------------------
# Secondary (single-phase liquid) fluids
# --------------------------------------------------------------------------
SOLUTIONS = [
    dict(id="MEG", label="에틸렌글리콜 수용액", cmax=0.60, tmax=373.15),
    dict(id="MPG", label="프로필렌글리콜 수용액", cmax=0.60, tmax=373.15),
    dict(id="MEA", label="에탄올 수용액", cmax=0.60, tmax=313.15),
    dict(id="MCA", label="염화칼슘(CaCl2) 브라인", cmax=0.30, tmax=313.15),
]


def build_secondary():
    out = {"source": f"CoolProp {CoolProp.__version__} (HEOS water, INCOMP solutions, mass fraction)"}
    # Water: saturated liquid 0.01 .. 200 C (pressure dependence of liquid water is negligible here)
    Ts = [273.16] + [273.15 + t for t in range(5, 201, 5)]
    w = dict(T=[sig(t, 7) for t in Ts], rho=[], cp=[], k=[], mu=[])
    for T in Ts:
        w["rho"].append(sig(PropsSI("D", "T", T, "Q", 0, "Water")))
        w["cp"].append(sig(PropsSI("C", "T", T, "Q", 0, "Water")))
        w["k"].append(sig(PropsSI("L", "T", T, "Q", 0, "Water")))
        w["mu"].append(sig(PropsSI("V", "T", T, "Q", 0, "Water")))
    out["water"] = w

    sols = {}
    for s in SOLUTIONS:
        concs = [round(0.05 * i, 2) for i in range(1, int(round(s["cmax"] / 0.05)) + 1)]
        Ts = [223.15 + 5 * i for i in range(int(round((s["tmax"] - 223.15) / 5)) + 1)]  # from -50 C
        tab = dict(label=s["label"], conc=concs, T=[sig(t, 7) for t in Ts],
                   Tfreeze=[], rho=[], cp=[], k=[], mu=[])
        for c in concs:
            name = f"INCOMP::{s['id']}[{c}]"
            Tf = PropsSI("T_freeze", "T", 300.0, "P", 2e5, name)
            tab["Tfreeze"].append(sig(Tf, 7))
            cols = {k: [] for k in ("rho", "cp", "k", "mu")}
            for T in Ts:
                if T < Tf - 1e-9:
                    for k in cols:
                        cols[k].append(None)   # below the freezing curve: no data
                    continue
                cols["rho"].append(sig(PropsSI("D", "T", T, "P", 2e5, name)))
                cols["cp"].append(sig(PropsSI("C", "T", T, "P", 2e5, name)))
                cols["k"].append(sig(PropsSI("L", "T", T, "P", 2e5, name)))
                cols["mu"].append(sig(PropsSI("V", "T", T, "P", 2e5, name)))
            for k in cols:
                tab[k].append(cols[k])
        sols[s["id"]] = tab
    out["solutions"] = sols

    checks = []
    for T in (278.15, 293.15, 333.15, 363.15, 421.0):
        checks.append(dict(fluid="water", c=0, T=T,
                           rho=PropsSI("D", "T", T, "Q", 0, "Water"), cp=PropsSI("C", "T", T, "Q", 0, "Water"),
                           k=PropsSI("L", "T", T, "Q", 0, "Water"), mu=PropsSI("V", "T", T, "Q", 0, "Water")))
    for sid, c, T in (("MEG", 0.30, 268.15), ("MEG", 0.37, 281.3), ("MEG", 0.52, 251.0), ("MPG", 0.30, 273.15),
                      ("MPG", 0.43, 262.7), ("MEA", 0.25, 266.0), ("MCA", 0.22, 258.4), ("MEG", 0.20, 343.15)):
        name = f"INCOMP::{sid}[{c}]"
        checks.append(dict(fluid=sid, c=c, T=T,
                           rho=PropsSI("D", "T", T, "P", 2e5, name), cp=PropsSI("C", "T", T, "P", 2e5, name),
                           k=PropsSI("L", "T", T, "P", 2e5, name), mu=PropsSI("V", "T", T, "P", 2e5, name),
                           Tfreeze=PropsSI("T_freeze", "T", 300.0, "P", 2e5, name)))
    return out, checks


def main():
    os.makedirs(OUT_REF, exist_ok=True)
    os.makedirs(os.path.dirname(OUT_CHK), exist_ok=True)
    rng = random.Random(20260101)
    index, all_checks = [], {"refrigerants": {}, "secondary": []}
    only = set(sys.argv[1:])
    for spec in REFRIGERANTS:
        if only and spec["id"] not in only:
            continue
        t0 = time.time()
        obj, checks = build_refrigerant(spec, rng)
        fname = spec["id"].replace("(", "").replace(")", "") + ".json"
        write_refrigerant_json(os.path.join(OUT_REF, fname), obj)
        index.append(dict(id=obj["id"], file=fname, kind=obj["kind"], composition=obj["composition"],
                          transport=obj["transport"], Tcrit=obj["Tcrit"], pcrit=obj["pcrit"],
                          TdewMin=obj["TdewMin"], TdewMax=obj["TdewMax"], glideMax=obj["glideMax"]))
        all_checks["refrigerants"][obj["id"]] = checks
        print(f"{obj['id']:12s} Tdew {obj['TdewMin'] - 273.15:6.1f} .. {obj['TdewMax'] - 273.15:6.1f} C  "
              f"glide<= {obj['glideMax']:.2f} K  {obj['transport']:11s} "
              f"sh-extrap {obj['shTransportExtrapolated']:3d}  {time.time() - t0:5.1f}s")
    if not only:
        with open(os.path.join(OUT_REF, "index.json"), "w", encoding="utf-8") as f:
            f.write("[\n" + ",\n".join("  " + json.dumps(r, ensure_ascii=False) for r in index) + "\n]\n")
        sec, sec_checks = build_secondary()
        all_checks["secondary"] = sec_checks
        with open(OUT_SEC, "w", encoding="utf-8") as f:
            json.dump(sec, f, ensure_ascii=False, separators=(",", ":"))
            f.write("\n")
        with open(OUT_CHK, "w", encoding="utf-8") as f:
            json.dump(all_checks, f, separators=(",", ":"))
            f.write("\n")
        print("secondary fluids written")


if __name__ == "__main__":
    main()
