#!/usr/bin/env python3
"""Reference values for the correlation unit tests (tests/fixtures/correlation_refs.json).

Two kinds of numbers are written:

  "library"      values computed by the open-source packages `fluids` and `ht`
                 (Caleb Bell). They are an independent implementation of the
                 Martin correlation and of the plate enlargement factor, so
                 agreement checks more than a transcription.

  "transcribed"  values computed here directly from the published equations
                 (Amalfi et al. 2016, Longo et al. 2015). No independent
                 implementation was available for these, so the tests that
                 use them only guard against regressions and typing errors
                 in the JavaScript code. (`ht.h_boiling_Amalfi` exists but
                 uses beta_max = 45 deg and an exponent that contradicts its
                 own documentation, so it is not used as a reference.)

    .venv/bin/pip install fluids ht
    .venv/bin/python tools/gen_reference_values.py
"""
import json
import math
import os

import fluids
import ht
from fluids.friction import friction_plate_Martin_VDI
from fluids.geometry import PlateExchanger
from ht.conv_plate import Nu_plate_Martin

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "fixtures", "correlation_refs.json")
G_ACC = 9.80665


def amalfi_boiling(G, x, q, dh, beta, s):
    bs = beta / 70.0
    rs = s["rhol"] / s["rhov"]
    Bd = (s["rhol"] - s["rhov"]) * G_ACC * dh ** 2 / s["sigma"]
    Bo = q / (G * s["hlv"])
    if Bd < 4:
        rhom = 1.0 / (x / s["rhov"] + (1 - x) / s["rhol"])
        We = G ** 2 * dh / (rhom * s["sigma"])
        Nu = 982 * bs ** 1.101 * We ** 0.315 * Bo ** 0.320 * rs ** -0.224
    else:
        Rev = G * x * dh / s["muv"]
        Relo = G * dh / s["mul"]
        Nu = 18.495 * bs ** 0.248 * Rev ** 0.135 * Relo ** 0.351 * Bd ** 0.235 * Bo ** 0.198 * rs ** -0.223
    return Nu * s["kl"] / dh


def amalfi_dpdz(G, x, dh, beta, s):
    bs = beta / 70.0
    rhom = 1.0 / (x / s["rhov"] + (1 - x) / s["rhol"])
    We = G ** 2 * dh / (rhom * s["sigma"])
    Bd = (s["rhol"] - s["rhov"]) * G_ACC * dh ** 2 / s["sigma"]
    C = 2.125 * bs ** 9.993 + 0.955
    f = C * 15.698 * We ** -0.475 * Bd ** 0.255 * (s["rhol"] / s["rhov"]) ** -0.571
    return 2 * f * G ** 2 / (dh * rhom)


def longo(G, x, de, L, s, dT):
    Reeq = G * ((1 - x) + x * math.sqrt(s["rhol"] / s["rhov"])) * de / s["mul"]
    Pr = s["cpl"] * s["mul"] / s["kl"]
    forced = 1.875 * s["kl"] / de * Reeq ** 0.445 * Pr ** (1 / 3)
    gravity = 0.943 * (s["kl"] ** 3 * s["rhol"] ** 2 * G_ACC * s["hlv"] / (s["mul"] * dT * L)) ** 0.25
    return Reeq, forced, gravity


def main():
    out = {"versions": {"fluids": fluids.__version__, "ht": ht.__version__}, "library": {}, "transcribed": {}}

    rows = []
    for Re in (50, 400, 1999, 2000, 5000, 20000, 80000):
        for beta in (30, 45, 60, 65, 75):
            rows.append(dict(Re=Re, beta=beta, f=friction_plate_Martin_VDI(Re, beta),
                             Nu=Nu_plate_Martin(Re, 6.2, chevron_angle=beta, variant="VDI"), Pr=6.2))
    out["library"]["martin"] = rows

    geo = []
    for amp, wl in ((5e-4, 3.7e-3), (1.0e-3, 7.0e-3), (1.1e-3, 8.0e-3), (1.2e-3, 9.0e-3)):
        pe = PlateExchanger(amplitude=amp, wavelength=wl, chevron_angle=45)
        geo.append(dict(b=2 * amp, pitch=wl, phi=pe.plate_enlargement_factor))
    out["library"]["enlargement"] = geo

    # saturation properties (rounded) of R134a at 5 C and R410A at 40 C, only used as inputs here
    r134a = dict(rhol=1278.1, rhov=17.13, mul=2.504e-4, muv=1.091e-5, kl=0.0898, kv=0.01195, cpl=1355.0, cpv=921.0,
                 sigma=0.01084, hlv=194.7e3)
    r410a = dict(rhol=975.2, rhov=103.8, mul=9.56e-5, muv=1.492e-5, kl=0.0806, kv=0.0186, cpl=1921.0, cpv=1688.0,
                 sigma=0.00327, hlv=159.2e3)
    cases = []
    for name, s in (("R134a_5C", r134a), ("R410A_40C", r410a)):
        for G, x, q, dh, beta in ((30.0, 0.5, 8000.0, 3.4e-3, 65.0), (60.0, 0.2, 15000.0, 3.4e-3, 47.5), (15.0, 0.9, 3000.0, 1.6e-3, 30.0)):
            Reeq, forced, gravity = longo(G, x, 4.0e-3, 0.455, s, 3.0)
            cases.append(dict(fluid=name, sat=s, G=G, x=x, q=q, dh=dh, beta=beta,
                              h_boiling=amalfi_boiling(G, x, q, dh, beta, s),
                              dpdz=amalfi_dpdz(G, x, dh, beta, s),
                              de=4.0e-3, Lht=0.455, dT=3.0, Reeq=Reeq, h_forced=forced, h_gravity=gravity))
    out["transcribed"]["two_phase"] = cases

    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=1)
    print("written", OUT, "-", len(rows), "Martin points,", len(cases), "two-phase points")


if __name__ == "__main__":
    main()
