// Plate and channel geometry of a single-pass brazed plate heat exchanger.
//
// Definitions (all lengths in metres, angles in degrees):
//   W      flow width of a channel (inside the brazed edge)
//   Lp     vertical distance between port centres (flow length for pressure drop)
//   Lht    effective heat-transfer length (default Lp - Dport)
//   Dport  port diameter
//   b      pressing depth = mean plate gap
//   pitch  corrugation wavelength (crest to crest)
//   beta   chevron angle measured from the main flow direction
//          (large angle = "hard" high-theta plate, small angle = "soft" low-theta plate)
//   t      plate thickness, kPlate plate conductivity
//
//   phi    surface enlargement factor (developed / projected area)
//   dh     hydraulic diameter 2 b / phi      (Martin, Amalfi)
//   de     equivalent diameter 2 b           (Longo)
//
// N plates form N - 1 channels. The two end plates transfer no heat, so the
// heat-transfer area is (N - 2) plates.

export const PLATE_LIMITS = {
  beta: [10, 80],
  b: [0.0008, 0.006],
  pitch: [0.003, 0.02],
};

/**
 * Enlargement factor of a sinusoidal corrugation z = (b/2) sin(2 pi x / pitch):
 * arc length over one wavelength divided by the wavelength.
 */
export function enlargementFactor(b, pitch) {
  const X = (Math.PI * b) / pitch;
  // midpoint rule; converges spectrally for a smooth periodic integrand
  const n = 64;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const c = Math.cos((2 * Math.PI * (i + 0.5)) / n);
    s += Math.sqrt(1 + X * X * c * c);
  }
  return s / n;
}

/** Common three-point approximation of the same integral (Martin 1996). */
export function enlargementFactorApprox(b, pitch) {
  const X = (Math.PI * b) / pitch;
  return (1 + Math.sqrt(1 + X * X) + 4 * Math.sqrt(1 + (X * X) / 2)) / 6;
}

/** Convert a plate record with millimetre fields (data/plates.json) to SI. */
export function plateFromRecord(r) {
  return {
    id: r.id,
    name: r.name,
    note: r.note ?? '',
    W: r.W_mm / 1000,
    Lp: r.Lp_mm / 1000,
    Lht: (r.Lht_mm ?? r.Lp_mm - r.Dport_mm) / 1000,
    Dport: r.Dport_mm / 1000,
    b: r.b_mm / 1000,
    pitch: r.pitch_mm / 1000,
    t: r.t_mm / 1000,
    kPlate: r.kPlate ?? 15,
    areaPerPlate: r.area_m2 ?? null,
    Nmin: r.Nmin ?? 4,
    Nmax: r.Nmax ?? 200,
    pMax: r.pMax_bar ?? null,
  };
}

function need(cond, msg) {
  if (!cond) throw new RangeError(msg);
}

/**
 * Derived geometry for a plate type, chevron angle and plate count.
 * outerSide: which stream ('hot' | 'cold') flows in the two outermost channels
 * and therefore gets the extra channel when N is even.
 */
export function makeGeometry(plate, beta, N, outerSide = 'cold') {
  need(Number.isInteger(N) && N >= 3, '판 수는 3 이상의 정수여야 합니다.');
  need(plate.W > 0 && plate.Lp > 0 && plate.Lht > 0, '판 폭·길이가 올바르지 않습니다.');
  need(plate.Lht <= plate.Lp * 1.0001, '유효 전열 길이는 포트 중심간 거리보다 클 수 없습니다.');
  need(plate.Dport > 0 && plate.Dport < plate.W, '포트 지름이 올바르지 않습니다.');
  need(plate.b >= PLATE_LIMITS.b[0] && plate.b <= PLATE_LIMITS.b[1], '프레스 깊이(b)는 0.8 ~ 6 mm 범위여야 합니다.');
  need(plate.pitch >= PLATE_LIMITS.pitch[0] && plate.pitch <= PLATE_LIMITS.pitch[1], '주름 피치는 3 ~ 20 mm 범위여야 합니다.');
  need(beta >= PLATE_LIMITS.beta[0] && beta <= PLATE_LIMITS.beta[1], '쉐브론 각은 10 ~ 80° 범위여야 합니다 (Martin 상관식 유효 범위).');
  need(plate.t > 0 && plate.kPlate > 0, '판 두께·열전도도가 올바르지 않습니다.');

  const phi = enlargementFactor(plate.b, plate.pitch);
  const nChannels = N - 1;
  const inner = Math.floor(nChannels / 2);
  const outer = nChannels - inner;
  const Aplate = plate.areaPerPlate > 0 ? plate.areaPerPlate : phi * plate.W * plate.Lht;
  return {
    plate,
    N,
    beta,
    W: plate.W,
    Lp: plate.Lp,
    Lht: plate.Lht,
    Dport: plate.Dport,
    b: plate.b,
    pitch: plate.pitch,
    t: plate.t,
    phi,
    dh: (2 * plate.b) / phi,
    de: 2 * plate.b,
    Ach: plate.b * plate.W, // flow cross-section of one channel
    Aport: (Math.PI * plate.Dport * plate.Dport) / 4,
    Aplate,
    Atotal: (N - 2) * Aplate,
    Rwall: plate.t / plate.kPlate,
    nChannels,
    channels: outerSide === 'hot' ? { hot: outer, cold: inner } : { hot: inner, cold: outer },
    // hold-up volume per side (channel volume only)
    volumePerChannel: plate.b * plate.W * plate.Lp,
  };
}
