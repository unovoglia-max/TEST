#!/usr/bin/env python3
"""Independent recalculation of solved cases with CoolProp.

    node tools/dump_solution.mjs > solution.json
    python tools/verify_coolprop.py solution.json [--json report.json]

Nothing of the program's JavaScript and none of its property tables are used here. For every
case the script takes the inputs, the mesh (duty coordinate of the nodes), the pressures at the
nodes, the heat duty and the mass flows from the program and recomputes

  * the plate geometry,
  * the end states and the heat balance (enthalpies straight from CoolProp),
  * the temperature of both streams at every node,
  * the film coefficients, the overall coefficient and the area of every segment,
  * the required area and the margin,
  * the pressure drops and, from them, the pressure at every node,
  * the reference pressure of the refrigerant.

Single-phase heat transfer and friction use the Martin functions of the open-source packages
`ht` and `fluids` (an implementation by another author). The two-phase correlations (Amalfi,
Longo, Webb, Silver/Bell-Ghaly) are written out again below from docs/theory.md: that checks the
program's arithmetic and bookkeeping, NOT whether the equations were read correctly from the
papers.

Needs: pip install CoolProp fluids ht
"""
import json
import math
import sys

import CoolProp
import CoolProp.CoolProp as CP
from CoolProp.CoolProp import AbstractState, PropsSI
from fluids.friction import friction_plate_Martin_VDI
from ht.conv_plate import Nu_plate_Martin

G_ACC = 9.80665
P_LIQUID = 2e5  # pressure at which the incompressible solutions are evaluated (as in the tables)

# Largest deviations accepted between the program and this recalculation.
# Temperatures: the program takes the properties of subcooled liquid refrigerant from the saturated
# liquid at the same temperature. Close to the critical point the pressure matters a little
# (R410A condensing at 40 degC with 3 K subcooling: 0.10 K), hence 0.15 K and not less.
LIMITS = {
    "geometry (relative)": 1e-9,
    "reference dew temperature [K]": 0.02,
    "specified outlet state [K or -]": 0.15,
    "node temperature [K]": 0.15,
    "overall coefficient U of a segment (relative)": 0.02,
    "required area (relative)": 0.01,
    "pressure drop (relative)": 0.02,
    "pressure at a node [Pa]": 60.0,
}


def bisect(f, lo, hi, n=80):
    flo, fhi = f(lo), f(hi)
    if flo == 0:
        return lo
    if fhi == 0:
        return hi
    if (flo > 0) == (fhi > 0):
        raise ValueError(f"root not bracketed: f({lo})={flo}, f({hi})={fhi}")
    for _ in range(n):
        mid = 0.5 * (lo + hi)
        fm = f(mid)
        if (fm > 0) == (flo > 0):
            lo, flo = mid, fm
        else:
            hi = mid
    return 0.5 * (lo + hi)


# ---------------------------------------------------------------------------------------------
# Fluids, straight from CoolProp
# ---------------------------------------------------------------------------------------------

class Refrigerant:
    """Pure or pseudo-pure refrigerant. Saturation by QT flashes (the PQ flash is unreliable for
    the pseudo-pure fluids, whose bubble and dew lines come from separate ancillary equations)."""

    is_ref = True

    def __init__(self, name):
        self.name = name
        self.AS = AbstractState("HEOS", name)
        self.Tc = self.AS.T_critical()
        self.Tmin = PropsSI("Tmin", name)
        self._sat = {}

    def _qt(self, q, T):
        self.AS.update(CP.QT_INPUTS, q, T)
        return self.AS

    def T_sat(self, q, p):
        return bisect(lambda T: math.log(self._qt(q, T).p() / p), max(self.Tmin + 0.5, 150.0), self.Tc - 0.5, 70)

    def p_dew(self, T):
        return self._qt(1.0, T).p()

    def _transport(self, AS, T, p):
        try:
            return AS.viscosity(), AS.conductivity()
        except Exception:
            pass
        for fac in (0.98, 0.9, 0.5):  # CoolProp's conductivity model fails for a few saturated vapour states
            AS.specify_phase(CP.iphase_gas)
            try:
                AS.update(CP.PT_INPUTS, p * fac, T)
                return AS.viscosity(), AS.conductivity()
            except Exception:
                continue
            finally:
                AS.specify_phase(CP.iphase_not_imposed)
        raise RuntimeError(f"{self.name}: no transport properties at T={T}, p={p}")

    def sat(self, p):
        key = round(p, 3)
        if key in self._sat:
            return self._sat[key]
        Tb = self.T_sat(0.0, p)
        AS = self._qt(0.0, Tb)
        s = dict(Tbub=Tb, hl=AS.hmass(), rhol=AS.rhomass(), cpl=AS.cpmass(), mul=AS.viscosity(), kl=AS.conductivity())
        try:
            s["sigma"] = AS.surface_tension()
        except Exception:
            s["sigma"] = PropsSI("I", "T", Tb, "Q", 0, self.name)
        Td = self.T_sat(1.0, p)
        AS = self._qt(1.0, Td)
        s.update(Tdew=Td, hv=AS.hmass(), rhov=AS.rhomass(), cpv=AS.cpmass())
        s["muv"], s["kv"] = self._transport(AS, Td, p)
        s["hlv"] = s["hv"] - s["hl"]
        s["glide"] = Td - Tb
        self._sat[key] = s
        return s

    def _single(self, p, T, phase):
        AS = self.AS
        AS.specify_phase(CP.iphase_liquid if phase == "L" else CP.iphase_gas)
        try:
            AS.update(CP.PT_INPUTS, p, T)
            out = dict(T=T, h=AS.hmass(), rho=AS.rhomass(), cp=AS.cpmass())
            if phase == "L":
                out["mu"], out["k"] = AS.viscosity(), AS.conductivity()
            else:
                try:
                    out["mu"], out["k"] = AS.viscosity(), AS.conductivity()
                except Exception:
                    out["mu"] = out["k"] = None
        finally:
            AS.specify_phase(CP.iphase_not_imposed)
        if out["mu"] is None:
            out["mu"], out["k"] = self._transport(AS, T, p)
        out["Pr"] = out["cp"] * out["mu"] / out["k"]
        return out

    def state(self, p, h):
        s = self.sat(p)
        if h <= s["hl"]:
            lo = max(self.Tmin + 1.0, s["Tbub"] - 150.0)
            T = bisect(lambda t: self._single(p, t, "L")["h"] - h, lo, s["Tbub"], 50) if h < s["hl"] else s["Tbub"]
            st = self._single(p, T, "L")
            st.update(phase="L", x=0.0, sat=s)
            return st
        if h >= s["hv"]:
            T = bisect(lambda t: self._single(p, t, "V")["h"] - h, s["Tdew"], s["Tdew"] + 300.0, 50) if h > s["hv"] else s["Tdew"]
            st = self._single(p, T, "V")
            st.update(phase="V", x=1.0, sat=s)
            return st
        x = (h - s["hl"]) / s["hlv"]
        return dict(phase="TP", T=s["Tbub"] + x * s["glide"], x=x, h=h, rho=1.0 / (x / s["rhov"] + (1 - x) / s["rhol"]), sat=s)

    def h_spec(self, p, spec):
        s = self.sat(p)
        kind, v = spec["kind"], spec["value"]
        if kind == "x":
            return s["hl"] + min(max(v, 0.0), 1.0) * s["hlv"]
        if kind == "SH":
            return s["hv"] if v <= 0 else self._single(p, s["Tdew"] + v, "V")["h"]
        if kind == "SC":
            return s["hl"] if v <= 0 else self._single(p, s["Tbub"] - v, "L")["h"]
        if kind == "T":
            if v >= s["Tdew"]:
                return s["hv"] if v == s["Tdew"] else self._single(p, v, "V")["h"]
            return self._single(p, v, "L")["h"]
        if kind == "Tliq":  # liquid before the expansion valve: saturated liquid at that temperature
            return self._qt(0.0, v).hmass()
        raise ValueError(kind)

    def mu_liquid(self, T):
        return self._qt(0.0, min(max(T, self.Tmin + 1.0), self.Tc - 1.0)).viscosity()


class Liquid:
    is_ref = False

    def __init__(self, fid, conc):
        if fid == "water":
            self.args = lambda T: ("T", T, "Q", 0, "Water")
            self.Tlo, self.Thi = 273.16, 473.15
        else:
            name = f"INCOMP::{fid}[{conc}]"
            self.args = lambda T: ("T", T, "P", P_LIQUID, name)
            self.Tlo = PropsSI("T_freeze", "T", 300.0, "P", P_LIQUID, name) + 1e-6
            self.Thi = 373.15
        self.name = fid

    def prop(self, key, T):
        return PropsSI(key, *self.args(T))

    def h(self, T):
        return self.prop("H", T)

    def state(self, p, h):
        T = bisect(lambda t: self.h(t) - h, self.Tlo, self.Thi, 60)
        st = dict(phase="L", T=T, x=None, h=h, rho=self.prop("D", T), cp=self.prop("C", T), mu=self.prop("V", T), k=self.prop("L", T), sat=None)
        st["Pr"] = st["cp"] * st["mu"] / st["k"]
        return st

    def mu_liquid(self, T):
        return self.prop("V", min(max(T, self.Tlo), self.Thi))


# ---------------------------------------------------------------------------------------------
# Correlations
# ---------------------------------------------------------------------------------------------

def enlargement(b, pitch, n=20000):
    """Arc length of z = (b/2) sin(2 pi x / pitch) over one wavelength / wavelength (trapezoid rule)."""
    X = math.pi * b / pitch
    return sum(math.sqrt(1 + (X * math.cos(2 * math.pi * (i + 0.5) / n)) ** 2) for i in range(n)) / n


def martin(G, geom, pr, mu_wall=None):
    Re = G * geom["dh"] / pr["mu"]
    f = friction_plate_Martin_VDI(Re, geom["beta"])
    Nu = Nu_plate_Martin(Re, pr["Pr"], chevron_angle=geom["beta"], variant="VDI")
    if mu_wall:
        Nu *= min(max(pr["mu"] / mu_wall, 0.2), 5.0) ** (1.0 / 6.0)
    return dict(h=Nu * pr["k"] / geom["dh"], Re=Re, dpdz=f / geom["dh"] * G * G / (2 * pr["rho"]))


def sat_liquid(s):
    return dict(rho=s["rhol"], mu=s["mul"], k=s["kl"], Pr=s["cpl"] * s["mul"] / s["kl"])


def sat_vapour(s):
    return dict(rho=s["rhov"], mu=s["muv"], k=s["kv"], Pr=s["cpv"] * s["muv"] / s["kv"])


def amalfi_boiling(G, x, q, geom, s):
    dh = geom["dh"]
    bs = geom["beta"] / 70.0
    rs = s["rhol"] / s["rhov"]
    Bd = (s["rhol"] - s["rhov"]) * G_ACC * dh ** 2 / s["sigma"]
    Bo = q / (G * s["hlv"])
    if Bd < 4:
        rhom = 1.0 / (x / s["rhov"] + (1 - x) / s["rhol"])
        We = G ** 2 * dh / (rhom * s["sigma"])
        Nu = 982 * bs ** 1.101 * We ** 0.315 * Bo ** 0.320 * rs ** -0.224
    else:
        Nu = 18.495 * bs ** 0.248 * (G * x * dh / s["muv"]) ** 0.135 * (G * dh / s["mul"]) ** 0.351 * Bd ** 0.235 * Bo ** 0.198 * rs ** -0.223
    return Nu * s["kl"] / dh


def amalfi_dpdz(G, x, geom, s):
    dh = geom["dh"]
    bs = geom["beta"] / 70.0
    rhom = 1.0 / (x / s["rhov"] + (1 - x) / s["rhol"])
    We = G ** 2 * dh / (rhom * s["sigma"])
    Bd = (s["rhol"] - s["rhov"]) * G_ACC * dh ** 2 / s["sigma"]
    f = (2.125 * bs ** 9.993 + 0.955) * 15.698 * We ** -0.475 * Bd ** 0.255 * (s["rhol"] / s["rhov"]) ** -0.571
    return 2 * f * G ** 2 / (dh * rhom)


def longo(G, x, geom, s, q=None, dT=None):
    Reeq = G * ((1 - x) + x * math.sqrt(s["rhol"] / s["rhov"])) * geom["de"] / s["mul"]
    Pr = s["cpl"] * s["mul"] / s["kl"]
    forced = 1.875 * s["kl"] / geom["de"] * Reeq ** 0.445 * Pr ** (1.0 / 3.0)
    K = s["kl"] ** 3 * s["rhol"] ** 2 * G_ACC * s["hlv"] / (s["mul"] * geom["Lht"])
    cap = 0.943 * (K / 0.1) ** 0.25  # wall subcooling never below 0.1 K
    gravity = cap
    if dT is not None:
        gravity = 0.943 * (K / max(dT, 0.1)) ** 0.25
    elif q and q > 0:
        gravity = min(cap, (0.943 ** 4 * K / q) ** (1.0 / 3.0))
    return max(forced, gravity)


def silver(h, h_vap, x, cpv, glide, hlv):
    if not glide > 0:
        return h
    return 1.0 / (1.0 / h + x * cpv * glide / hlv / h_vap)


def film(side, fluid, G, sm, q, geom, x_dryout):
    heated = side == "cold"
    if sm["phase"] == "TP":
        s = sm["sat"]
        x = min(max(sm["x"], 0.0), 1.0)
        xv = max(x, 0.01)
        h_vap_alone = martin(G * xv, geom, sat_vapour(s))["h"]
        if heated:
            h = max(amalfi_boiling(G, min(max(x, 0.01), x_dryout), q, geom, s), martin(G, geom, sat_liquid(s))["h"])
            h = silver(h, h_vap_alone, xv, s["cpv"], s["glide"], s["hlv"])
            if x > x_dryout:
                w = (x - x_dryout) / (1 - x_dryout)
                h = (1 - w) * h + w * martin(G, geom, sat_vapour(s))["h"]
            return h
        return silver(longo(G, x, geom, s, q=q), h_vap_alone, xv, s["cpv"], s["glide"], s["hlv"])
    if sm["phase"] == "L":
        h = martin(G, geom, sm)["h"]
        for _ in range(2):
            Tw = sm["T"] + (1 if heated else -1) * q / h
            h = martin(G, geom, sm, fluid.mu_liquid(Tw))["h"]
        return h
    hv = martin(G, geom, sm)["h"]
    if not heated and fluid.is_ref:
        s = sm["sat"]
        Tw_dry = sm["T"] - q / hv
        if Tw_dry < s["Tdew"]:  # wall below the dew point: Webb (1998)

            def flux(Tw):
                q_lat = longo(G, 1.0, geom, s, dT=s["Tdew"] - Tw) * (s["Tdew"] - Tw)
                return q_lat + (sm["T"] - s["Tdew"]) * (hv + sm["cp"] * q_lat / s["hlv"])

            if flux(Tw_dry) - q > 0 and flux(s["Tdew"]) - q < 0:
                Tw = bisect(lambda t: flux(t) - q, Tw_dry, s["Tdew"], 60)
                return q / (sm["T"] - Tw)
    return hv


def solve_segment(case, geom, fl, G, smH, smC, dT, Rfix):
    mult = case["mult"]

    def overall(q):
        hh = film("hot", fl["hot"], G["hot"], smH, q, geom, case["xDryout"]) * mult["hHot"]
        hc = film("cold", fl["cold"], G["cold"], smC, q, geom, case["xDryout"]) * mult["hCold"]
        return 1.0 / (1.0 / hh + Rfix + 1.0 / hc), hh, hc

    # the flux lies between 0 and dT / Rfix because U < 1 / Rfix
    u = bisect(lambda lnq: overall(math.exp(lnq))[0] * dT - math.exp(lnq), math.log(1e-9 * dT / Rfix), math.log(dT / Rfix), 60)
    q = math.exp(u)
    U, hh, hc = overall(q)
    return U, q, hh, hc


def log_mean(a, b):
    if abs(a / b - 1) < 1e-6:
        return 0.5 * (a + b)
    return (a - b) / math.log(a / b)


def interp(xs, ys, x):
    if x <= xs[0]:
        return ys[0]
    if x >= xs[-1]:
        return ys[-1]
    lo, hi = 0, len(xs) - 1
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if xs[mid] <= x:
            lo = mid
        else:
            hi = mid
    return ys[lo] + (x - xs[lo]) / (xs[hi] - xs[lo]) * (ys[hi] - ys[lo])


# ---------------------------------------------------------------------------------------------
# One case
# ---------------------------------------------------------------------------------------------

def rel(a, b):
    return abs(a - b) / max(abs(a), abs(b), 1e-300)


def verify(case, fluids_cache):
    r = case["result"]
    g = r["geom"]
    prof = r["profile"]
    dev = {}

    # --- geometry ---
    pl = g["plate"]
    phi = enlargement(pl["b"], pl["pitch"])
    geom = dict(beta=g["beta"], dh=2 * pl["b"] / phi, de=2 * pl["b"], Lht=pl["Lht"], Lp=pl["Lp"], Ach=pl["b"] * pl["W"],
                Aport=math.pi * pl["Dport"] ** 2 / 4)
    Aplate = pl["areaPerPlate"] if pl.get("areaPerPlate") else phi * pl["W"] * pl["Lht"]
    Atotal = (g["N"] - 2) * Aplate
    inner = (g["N"] - 1) // 2
    outer = (g["N"] - 1) - inner
    channels = {case["outerSide"]: outer, ("cold" if case["outerSide"] == "hot" else "hot"): inner}
    dev["geometry (relative)"] = max(rel(phi, g["phi"]), rel(geom["dh"], g["dh"]), rel(geom["Ach"], g["Ach"]), rel(geom["Aport"], g["Aport"]),
                                     rel(Atotal, g["Atotal"]), rel(channels["hot"], g["channels"]["hot"]), rel(channels["cold"], g["channels"]["cold"]),
                                     rel(pl["t"] / pl["kPlate"], g["Rwall"]))
    Rfix = case["fouling"]["hot"] + case["fouling"]["cold"] + pl["t"] / pl["kPlate"]

    # --- fluids, end states, heat balance ---
    Q = r["Q"]
    s_nodes = prof["s"]
    n = len(s_nodes) - 1
    fl, G, hIn, hOut, sIn, pn = {}, {}, {}, {}, {}, {}
    dev["reference dew temperature [K]"] = 0.0
    dev["specified outlet state [K or -]"] = 0.0
    for side in ("hot", "cold"):
        spec, rep = case[side], r[side]
        key = (spec["kind"], spec["id"], spec.get("conc"))
        if key not in fluids_cache:
            fluids_cache[key] = Refrigerant(spec["id"]) if spec["kind"] == "refrigerant" else Liquid(spec["id"], spec.get("conc"))
        f = fl[side] = fluids_cache[key]
        mdot = rep["mdot"]
        G[side] = mdot / (channels[side] * geom["Ach"])
        sIn[side] = 0.0 if side == "hot" or case["flow"] == "parallel" else 1.0
        pn[side] = prof["ph"] if side == "hot" else prof["pc"]
        sign = -1 if side == "hot" else 1
        if f.is_ref:
            # the reference nozzle carries the dew pressure of the specified saturation temperature
            p_ref_nozzle = rep["pOut"] if side == "cold" else rep["pIn"]
            dev["reference dew temperature [K]"] = abs(f.T_sat(1.0, p_ref_nozzle) - spec["Tsat"])
            hIn[side] = f.h_spec(rep["pIn"], spec["inlet"])
            hOut[side] = hIn[side] + sign * Q / mdot
            # the outlet the user specified must come out of the heat balance
            out = f.state(rep["pOut"], hOut[side])
            so = out["sat"]
            ok, ov = spec["outlet"]["kind"], spec["outlet"]["value"]
            if ok == "SH":
                d = abs((out["T"] - so["Tdew"] if out["phase"] == "V" else 0.0) - max(ov, 0.0))
            elif ok == "SC":
                d = abs((so["Tbub"] - out["T"] if out["phase"] == "L" else 0.0) - max(ov, 0.0))
            else:
                d = abs((hOut[side] - so["hl"]) / so["hlv"] - ov)
            dev["specified outlet state [K or -]"] = max(dev["specified outlet state [K or -]"], d)
            if spec["mdot"] is not None:
                dev["specified outlet state [K or -]"] = max(dev["specified outlet state [K or -]"], rel(spec["mdot"], mdot))
        else:
            hIn[side] = f.h(spec["Tin"])
            hOut[side] = hIn[side] + sign * Q / mdot
            if spec["Tout"] is not None:
                d = abs(f.state(None, hOut[side])["T"] - spec["Tout"])
                dev["specified outlet state [K or -]"] = max(dev["specified outlet state [K or -]"], d)

    def state_at(side, s):
        h = hIn[side] + (hOut[side] - hIn[side]) * abs(s - sIn[side])
        return fl[side].state(interp(s_nodes, pn[side], s), h)

    # --- node temperatures ---
    nodeH = [state_at("hot", s) for s in s_nodes]
    nodeC = [state_at("cold", s) for s in s_nodes]
    dev["node temperature [K]"] = max(max(abs(a["T"] - b) for a, b in zip(nodeH, prof["Th"])), max(abs(a["T"] - b) for a, b in zip(nodeC, prof["Tc"])))
    dT = [a["T"] - b["T"] for a, b in zip(nodeH, nodeC)]
    info = {"closest approach [K] (program / here)": (r["minApproach"]["dT"], min(dT))}

    # --- segments ---
    segs = []
    Areq = 0.0
    dU = 0.0
    for i in range(n):
        sm = 0.5 * (s_nodes[i] + s_nodes[i + 1])
        smH, smC = state_at("hot", sm), state_at("cold", sm)
        lm = log_mean(dT[i], dT[i + 1])
        U, q, hh, hc = solve_segment(case, geom, fl, G, smH, smC, lm, Rfix)
        dA = Q * (s_nodes[i + 1] - s_nodes[i]) / (U * lm)
        Areq += dA
        segs.append(dict(dA=dA, smH=smH, smC=smC))
        dU = max(dU, rel(U, prof["U"][i]))
    dev["overall coefficient U of a segment (relative)"] = dU
    dev["required area (relative)"] = rel(Areq, r["Areq"])
    info["margin [%] (program / here)"] = (100 * r["margin"], 100 * (Atotal / Areq - 1))

    # --- pressure drops and the pressure profile ---
    dpd = 0.0
    dpn = 0.0
    for side in ("hot", "cold"):
        f, rep = fl[side], r[side]
        node = nodeH if side == "hot" else nodeC
        direction = 1 if sIn[side] == 0.0 else -1
        mult = case["mult"]["dpHot" if side == "hot" else "dpCold"]
        drop, fr, ac, st = [], 0.0, 0.0, 0.0
        for i, seg in enumerate(segs):
            sm = seg["smH"] if side == "hot" else seg["smC"]
            dL = geom["Lp"] * seg["dA"] / Areq
            if sm["phase"] == "TP":
                dpdz = amalfi_dpdz(G[side], min(max(sm["x"], 1e-3), 1.0), geom, sm["sat"])
            else:
                dpdz = martin(G[side], geom, sm)["dpdz"]
            fi = dpdz * dL * mult
            up, dn = (i, i + 1) if direction == 1 else (i + 1, i)
            ai = G[side] ** 2 * (1 / node[dn]["rho"] - 1 / node[up]["rho"])
            gi = (1 if side == "cold" else -1) * sm["rho"] * G_ACC * dL if f.is_ref else 0.0
            drop.append(fi + ai + gi)
            fr, ac, st = fr + fi, ac + ai, st + gi
        iIn, iOut = (0, n) if direction == 1 else (n, 0)
        Gp = rep["mdot"] / geom["Aport"]
        port_in = 0.75 * Gp ** 2 / (2 * node[iIn]["rho"])
        port_out = 0.75 * Gp ** 2 / (2 * node[iOut]["rho"])
        total = fr + ac + st + port_in + port_out
        jd = rep["dp"]
        scale = max(abs(jd["total"]), abs(jd["friction"]))
        dpd = max(dpd, abs(total - jd["total"]) / scale, abs(fr - jd["friction"]) / scale, abs(ac - jd["accel"]) / scale,
                  abs(st - jd["static"]) / scale, abs(port_in - jd["portIn"]) / scale, abs(port_out - jd["portOut"]) / scale)
        info[f"{side} pressure drop [kPa] (program / here)"] = (jd["total"] / 1000, total / 1000)
        if f.is_ref:
            # pressures at the nodes from the reference nozzle and the drops computed here
            spec = case[side]
            p_ref = f.p_dew(spec["Tsat"])
            p = [0.0] * (n + 1)
            p[iIn] = p_ref - port_in if side == "hot" else p_ref + port_out + fr + ac + st
            if direction == 1:
                for i in range(n):
                    p[i + 1] = p[i] - drop[i]
            else:
                for i in range(n - 1, -1, -1):
                    p[i] = p[i + 1] - drop[i]
            dpn = max(dpn, max(abs(a - b) for a, b in zip(p, pn[side])))
    dev["pressure drop (relative)"] = dpd
    dev["pressure at a node [Pa]"] = dpn
    return dev, info


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not args:
        sys.exit(__doc__)
    with open(args[0], encoding="utf-8") as fh:
        cases = json.load(fh)
    print(f"CoolProp {CoolProp.__version__}; {len(cases)} cases")
    cache = {}
    worst = {k: (0.0, "") for k in LIMITS}
    report = []
    failed = 0
    for case in cases:
        dev, info = verify(case, cache)
        bad = [k for k, v in dev.items() if not v <= LIMITS[k]]
        failed += bool(bad)
        print(f"\n{'FAIL' if bad else 'ok  '}  {case['name']}  [{case['mode']}, N={case['result']['geom']['N']}, {case['flow']}]")
        for k, v in dev.items():
            print(f"        {k:48s} {v:11.3e}   (limit {LIMITS[k]:g}){'   <-- over the limit' if k in bad else ''}")
            if v > worst[k][0]:
                worst[k] = (v, case["name"])
        for k, (a, b) in info.items():
            print(f"        {k:48s} {a:11.4f} / {b:.4f}")
        report.append(dict(name=case["name"], deviations=dev, info=info, failed=bad))
    print("\nLargest deviation over all cases")
    for k, (v, name) in worst.items():
        print(f"  {k:48s} {v:11.3e}   (limit {LIMITS[k]:g})   {name}")
    print(f"\n{len(cases) - failed} of {len(cases)} cases within the limits")
    if "--json" in sys.argv:
        with open(sys.argv[sys.argv.index("--json") + 1], "w", encoding="utf-8") as fh:
            json.dump(dict(coolprop=CoolProp.__version__, limits=LIMITS, cases=report), fh, ensure_ascii=False, indent=1)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
