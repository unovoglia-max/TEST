#!/usr/bin/env python3
"""Benchmark of the transport-property mixing rules in gen_fluid_data.py.

CoolProp has dedicated viscosity / conductivity / surface-tension models for
the pseudo-pure blends R410A, R407C, R404A and R507A. The same blends are
also available as multi-fluid mixtures ("R410A.mix", ...), for which the
generator has to estimate transport properties from the pure components.
This script applies the generator's estimate to those four blends and prints
the deviation from the dedicated models along the saturation line, from
-40 C up to 8 K below the critical temperature.

    .venv/bin/python tools/bench_mixing_rules.py

The deviations printed here are the basis for the uncertainty quoted for the
"mixing-rule" refrigerants (R454B, R452B, R513A, R448A, R449A, R454C). Note
that the reference models are themselves correlations with a few per cent
uncertainty and without critical enhancement of the conductivity.
"""
import os
import sys

import CoolProp.CoolProp as CP
from CoolProp.CoolProp import AbstractState

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gen_fluid_data as g  # noqa: E402


def main():
    stats = {}
    for name in ["R410A", "R407C", "R404A", "R507A"]:
        ref = AbstractState("HEOS", name)
        mix = g.MixtureModel(name + ".mix")
        Tc = ref.T_critical()
        temps = [T for T in (233.15 + 10 * i for i in range(40)) if T < Tc - 8] + [Tc - 12, Tc - 8]
        print(f"\n{name}  (Tc = {Tc - 273.15:.1f} C)   deviation of the mixing-rule estimate [%]")
        print("   T [C]   mu_liq    k_liq    sigma   mu_vap    k_vap")
        for T in sorted(set(temps)):
            ref.update(CP.QT_INPUTS, 0.0, T)
            ml, kl, sg = ref.viscosity(), ref.conductivity(), ref.surface_tension()
            ref.update(CP.QT_INPUTS, 1.0, T)
            p_dew = ref.p()
            mv, kv = g.vapour_transport(ref, T, p_dew)
            el = mix.mixture_transport_liquid(T)
            ev = mix.mixture_transport_vapour(T, p_dew)
            dev = [100 * (a / b - 1) for a, b in zip(el + ev, (ml, kl, sg, mv, kv))]
            print(f"  {T - 273.15:6.1f} " + " ".join(f"{d:8.1f}" for d in dev))
            for key, d in zip(("mu_liq", "k_liq", "sigma", "mu_vap", "k_vap"), dev):
                stats.setdefault(key, []).append(abs(d))
                if T <= 313.16:
                    stats.setdefault(key + " (<= 40 C)", []).append(abs(d))
    print("\nsummary over all four blends")
    for key in sorted(stats):
        v = stats[key]
        print(f"  {key:18s} mean |dev| {sum(v) / len(v):5.2f} %   max {max(v):5.1f} %   n = {len(v)}")


if __name__ == "__main__":
    main()
