// Heat-transfer and pressure-drop correlations for chevron plate channels.
// Everything here is a pure function of dimensionless groups / SI properties.
// All heat-transfer coefficients refer to the DEVELOPED plate area.
//
//   single phase   Martin (1996), form of the VDI Heat Atlas
//   evaporation    Amalfi, Vakili-Farahani & Thome (2016)
//   2-phase dp     Amalfi, Vakili-Farahani & Thome (2016)
//   condensation   Longo, Righetti & Zilio (2015); superheated vapour: Webb (1998)
//   zeotropes      Silver / Bell-Ghaly resistance
//
// See docs/theory.md for sources, definitions and what was (not) verified.

import { G_ACC, clamp } from './util.js';

const DEG = Math.PI / 180;

/** Largest chevron angle of the Amalfi data base; beta* = beta / 70 deg. */
export const AMALFI_BETA_MAX = 70;
/** Longo: gravity-controlled below, forced-convection condensation above. */
export const LONGO_RE_EQ_TRANSITION = 1600;

// ---------------------------------------------------------------------------
// Single phase: Martin
// ---------------------------------------------------------------------------

/**
 * Darcy friction factor of a chevron channel (Martin 1996 / VDI Heat Atlas).
 * Re = G dh / mu with dh = 2 b / phi, beta = chevron angle to the flow direction.
 */
export function martinFriction(Re, betaDeg) {
  const phi = betaDeg * DEG;
  let f0;
  let f1;
  if (Re < 2000) {
    f0 = 64 / Re;
    f1 = 597 / Re + 3.85;
  } else {
    f0 = Math.pow(1.8 * Math.log10(Re) - 1.5, -2);
    f1 = 39 / Math.pow(Re, 0.289);
  }
  const c = Math.cos(phi);
  const inv = c / Math.sqrt(0.18 * Math.tan(phi) + 0.36 * Math.sin(phi) + f0 / c) + (1 - c) / Math.sqrt(3.8 * f1);
  return 1 / (inv * inv);
}

/**
 * Nusselt number Nu = h dh / k (Martin 1996).
 * muRatio = mu_bulk / mu_wall (liquids only).
 */
export function martinNu(Re, Pr, betaDeg, muRatio = 1) {
  const f = martinFriction(Re, betaDeg);
  return 0.122 * Math.cbrt(Pr) * Math.pow(muRatio, 1 / 6) * Math.pow(f * Re * Re * Math.sin(2 * betaDeg * DEG), 0.374);
}

/**
 * Single-phase film coefficient and friction for mass flux G [kg/m2/s].
 * props: { rho, mu, k, Pr }, muWall optional (liquid viscosity at the wall).
 */
export function singlePhase(G, geom, props, muWall) {
  const Re = (G * geom.dh) / props.mu;
  const ratio = muWall > 0 ? clamp(props.mu / muWall, 0.2, 5) : 1;
  const f = martinFriction(Re, geom.beta);
  const Nu = 0.122 * Math.cbrt(props.Pr) * Math.pow(ratio, 1 / 6) * Math.pow(f * Re * Re * Math.sin(2 * geom.beta * DEG), 0.374);
  return {
    h: (Nu * props.k) / geom.dh,
    Re,
    Nu,
    f,
    // frictional pressure gradient [Pa/m] along the port-to-port length
    dpdz: (f / geom.dh) * ((G * G) / (2 * props.rho)),
  };
}

// ---------------------------------------------------------------------------
// Two-phase helpers
// ---------------------------------------------------------------------------

/** Homogeneous two-phase density. */
export function homogeneousDensity(x, rhol, rhov) {
  return 1 / (x / rhov + (1 - x) / rhol);
}

// ---------------------------------------------------------------------------
// Flow boiling: Amalfi et al. (2016)
// ---------------------------------------------------------------------------

/**
 * Local flow-boiling coefficient.
 * G mass flux, x vapour quality, q heat flux [W/m2] (developed area),
 * sat = { rhol, rhov, mul, muv, kl, sigma, hlv }.
 */
export function amalfiBoiling(G, x, q, geom, sat) {
  const dh = geom.dh;
  const betaStar = geom.beta / AMALFI_BETA_MAX;
  const rhoStar = sat.rhol / sat.rhov;
  const Bd = ((sat.rhol - sat.rhov) * G_ACC * dh * dh) / sat.sigma;
  const Bo = q / (G * sat.hlv);
  let Nu;
  let regime;
  if (Bd < 4) {
    const rhom = homogeneousDensity(x, sat.rhol, sat.rhov);
    const We = (G * G * dh) / (rhom * sat.sigma);
    Nu = 982 * Math.pow(betaStar, 1.101) * Math.pow(We, 0.315) * Math.pow(Bo, 0.32) * Math.pow(rhoStar, -0.224);
    regime = 'micro';
  } else {
    const Rev = (G * x * dh) / sat.muv;
    const Relo = (G * dh) / sat.mul;
    Nu =
      18.495 *
      Math.pow(betaStar, 0.248) *
      Math.pow(Rev, 0.135) *
      Math.pow(Relo, 0.351) *
      Math.pow(Bd, 0.235) *
      Math.pow(Bo, 0.198) *
      Math.pow(rhoStar, -0.223);
    regime = 'macro';
  }
  return { h: (Nu * sat.kl) / dh, Nu, Bd, Bo, regime };
}

/**
 * Two-phase frictional pressure gradient [Pa/m] (Amalfi et al. 2016).
 * f is a Fanning friction factor: dp/dz = 2 f G^2 / (dh rho_m).
 */
export function amalfiFriction(G, x, geom, sat) {
  const dh = geom.dh;
  const betaStar = geom.beta / AMALFI_BETA_MAX;
  const rhom = homogeneousDensity(x, sat.rhol, sat.rhov);
  const We = (G * G * dh) / (rhom * sat.sigma);
  const Bd = ((sat.rhol - sat.rhov) * G_ACC * dh * dh) / sat.sigma;
  const C = 2.125 * Math.pow(betaStar, 9.993) + 0.955;
  const f = C * 15.698 * Math.pow(We, -0.475) * Math.pow(Bd, 0.255) * Math.pow(sat.rhol / sat.rhov, -0.571);
  return { f, dpdz: (2 * f * G * G) / (dh * rhom), We, Bd, rhom };
}

// ---------------------------------------------------------------------------
// Condensation: Longo et al. (2015)
// ---------------------------------------------------------------------------

/** Equivalent Reynolds number (Akers), based on de = 2 b. */
export function equivalentReynolds(G, x, geom, sat) {
  return (G * (1 - x + x * Math.sqrt(sat.rhol / sat.rhov)) * geom.de) / sat.mul;
}

/**
 * Local condensation coefficient of saturated vapour.
 *
 * The gravity-controlled (Nusselt) branch needs the wall subcooling
 * dT = Tsat - Twall. Pass either `dT` directly or the heat flux `q` [W/m2,
 * developed area]; with q the Nusselt equation is solved for h:
 *     h = 0.943 (K / dT)^(1/4)  and  q = h dT   =>   h = (0.943^4 K / q)^(1/3)
 *
 * Longo switches from the Nusselt equation to the forced-convection equation
 * at Re_eq = 1600. The larger of the two values is used here, which follows
 * the same regimes but keeps h continuous at the transition.
 * Longo's equations give h on the projected area with a factor phi; on the
 * developed area used here that factor drops out.
 */
export function longoCondensation(G, x, geom, sat, prL, { q, dT } = {}) {
  const Reeq = equivalentReynolds(G, x, geom, sat);
  const hForced = 1.875 * (sat.kl / geom.de) * Math.pow(Reeq, 0.445) * Math.cbrt(prL);
  const K = (sat.kl ** 3 * sat.rhol ** 2 * G_ACC * sat.hlv) / (sat.mul * geom.Lht);
  // the wall subcooling is never taken below 0.1 K (h stays finite as q -> 0)
  const hCap = 0.943 * Math.pow(K / 0.1, 0.25);
  let hGravity = hCap;
  if (dT !== undefined) hGravity = 0.943 * Math.pow(K / Math.max(dT, 0.1), 0.25);
  else if (q > 0) hGravity = Math.min(hCap, Math.cbrt((0.943 ** 4 * K) / q));
  const forced = hForced >= hGravity;
  return { h: forced ? hForced : hGravity, Reeq, hForced, hGravity, regime: forced ? 'forced' : 'gravity' };
}

/**
 * Heat flux from superheated vapour to a wall colder than the dew point
 * (Webb 1998): latent flux plus sensible flux enhanced by the condensing
 * mass flux. Tb bulk vapour temperature, Tsat dew temperature, Tw wall.
 */
export function webbSuperheatedFlux(hSat, hVap, cpV, hlv, Tb, Tsat, Tw) {
  const qLat = hSat * (Tsat - Tw);
  return qLat + (Tb - Tsat) * (hVap + (cpV * qLat) / hlv);
}

// ---------------------------------------------------------------------------
// Zeotropic mixtures: Silver / Bell-Ghaly
// ---------------------------------------------------------------------------

/**
 * Effective two-phase coefficient of a zeotropic mixture.
 * 1/h_eff = 1/h + Z/h_v with Z = x cp_v (dT/dh)_equilibrium = x cp_v glide / h_lv.
 */
export function silverBellGhaly(h, hVapour, x, cpV, glide, hlv) {
  if (!(glide > 0)) return h;
  const Z = (x * cpV * glide) / hlv;
  return 1 / (1 / h + Z / hVapour);
}
