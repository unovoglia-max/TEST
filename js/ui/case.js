// Form state (display units) -> calculation case (SI) for js/core/design.js.

import { makeWater, makeSolution, makeCustomLiquid } from '../core/fluids/liquid.js';
import { SpecError } from '../core/design.js';
import { ensureRefrigerant } from './data.js';
import { capacityToW, flowToKgs } from './units.js';

const K = (c) => c + 273.15;
const SIDE = { hot: '고온측', cold: '저온측' };
// far beyond any brazed plate exchanger; larger numbers are typing mistakes and lose all precision
const MDOT_MAX = 1e4; // kg/s
const Q_MAX = 1e9; // W
// an allowed pressure drop: empty or 0 means no limit; a limit outside these is a typing mistake
const DP_LIMIT_MIN = 0.01; // kPa
const DP_LIMIT_MAX = 1e4; // kPa
// viscosity of a liquid the user describes, mPa·s (water at 20 °C is 1, a heavy oil 1e4)
const MU = { min: 1e-4, max: 1e7 };

function massFlow(value, unit, rho, name) {
  const mdot = flowToKgs(num(value, name, { min: 1e-9 }), unit, rho);
  if (!(mdot <= MDOT_MAX)) throw new SpecError(`${name}이 너무 큽니다 (${MDOT_MAX.toLocaleString('en-US')} kg/s 초과). 단위를 확인하세요.`);
  return mdot;
}

function num(v, name, { min = -Infinity, max = Infinity, optional = false } = {}) {
  if (v === null || v === undefined || v === '' || Number.isNaN(v)) {
    if (optional) return null;
    throw new SpecError(`${name} 값을 입력하세요.`);
  }
  if (!Number.isFinite(v)) throw new SpecError(`${name} 값이 올바르지 않습니다.`);
  if (v < min || v > max) {
    const range =
      Number.isFinite(min) && Number.isFinite(max)
        ? `${min} ~ ${max} 범위의 값`
        : Number.isFinite(min)
          ? min > 0 && min < 1e-3
            ? '0보다 큰 값'
            : `${min} 이상의 값`
          : `${max} 이하의 값`;
    throw new SpecError(`${name}: ${range}을 입력하세요.`);
  }
  return v;
}

/** The liquid chosen in one side block of the form. */
export function liquidFrom(block, secondary) {
  if (block.fluid === 'water') return makeWater(secondary);
  if (block.fluid === 'custom') {
    const c = block.custom;
    // the second viscosity point is optional: empty or 0 means a viscosity that does not change with temperature
    const mu2 = num(c.mu2, '사용자 정의 액체 점도 2', { optional: true, min: 0, max: MU.max });
    if (mu2 > 0 && mu2 < MU.min) throw new SpecError(`사용자 정의 액체 점도 2: ${MU.min} ~ ${MU.max} 범위의 값을 입력하세요. 점도가 일정하면 비워 두세요.`);
    const T2 = num(c.T2, '사용자 정의 액체 점도 2의 온도', { optional: true, min: -200, max: 1000 });
    return makeCustomLiquid({
      label: (c.label || '').trim() || '사용자 정의 액체',
      rho: num(c.rho, '사용자 정의 액체 밀도', { min: 1, max: 30000 }),
      cp: num(c.cp, '사용자 정의 액체 비열', { min: 0.01, max: 100 }) * 1000,
      k: num(c.k, '사용자 정의 액체 열전도도', { min: 0.001, max: 1000 }),
      mu1: num(c.mu1, '사용자 정의 액체 점도 1', MU) * 1e-3,
      T1: K(num(c.T1, '사용자 정의 액체 점도 1의 온도', { min: -200, max: 1000 })),
      mu2: mu2 > 0 ? mu2 * 1e-3 : undefined,
      T2: T2 != null ? K(T2) : undefined,
    });
  }
  return makeSolution(secondary, block.fluid, num(block.conc, '농도', { min: 0, max: 100 }) / 100);
}

function liquidStream(block, side, mode, role, secondary) {
  const fluid = liquidFrom(block, secondary);
  const Tin = K(num(block.Tin, `${SIDE[side]} 입구 온도`, { min: -100, max: 300 }));
  const rhoIn = fluid.props(Tin).rho;
  const flowOf = () => massFlow(block.flow, block.flowUnit, rhoIn, `${SIDE[side]} 유량`);
  const ToutOf = () => K(num(block.Tout, `${SIDE[side]} 출구 온도`, { min: -100, max: 300 }));
  let Tout = null;
  let mdot = null;
  if (mode === 'performance') mdot = flowOf();
  else if (role === 'driver') {
    Tout = ToutOf();
    mdot = flowOf();
  } else if (block.given === 'flow') mdot = flowOf();
  else Tout = ToutOf();
  if (fluid.Tfreeze != null && Tin < fluid.Tfreeze) throw new SpecError(`${SIDE[side]} 입구 온도가 ${fluid.label}의 어는점보다 낮습니다.`);
  if (fluid.Tfreeze != null && Tout != null && Tout < fluid.Tfreeze) throw new SpecError(`${SIDE[side]} 출구 온도가 ${fluid.label}의 어는점보다 낮습니다.`);
  return { fluid, Tin, Tout, mdot };
}

async function refrigerantStream(ref, duty, mode, role, base) {
  const fluid = await ensureRefrigerant(base, ref.fluid);
  const evap = duty === 'evaporator';
  const Tsat = K(num(ref.Tsat, evap ? '증발온도' : '응축온도'));
  let inlet;
  let outlet;
  if (evap) {
    inlet = ref.inlet === 'Tliq' ? { kind: 'Tliq', value: K(num(ref.Tliq, '팽창밸브 전 액온도')) } : { kind: 'x', value: num(ref.xIn, '입구 건도', { min: 0, max: 0.99 }) };
    outlet = ref.outlet === 'x' ? { kind: 'x', value: num(ref.xOut, '출구 건도', { min: 0.05, max: 1 }) } : { kind: 'SH', value: num(ref.SH, '과열도', { min: 0, max: 60 }) };
    if (inlet.kind === 'x' && outlet.kind === 'x' && outlet.value <= inlet.value) throw new SpecError('출구 건도는 입구 건도보다 커야 합니다.');
  } else {
    inlet =
      ref.inlet === 'SH'
        ? { kind: 'SH', value: num(ref.SHin, '입구 과열도', { min: 0, max: 150 }) }
        : ref.inlet === 'sat'
          ? { kind: 'x', value: 1 }
          : { kind: 'T', value: K(num(ref.Tgas, '토출가스 온도')) };
    outlet = ref.outlet === 'x' ? { kind: 'x', value: num(ref.xOut, '출구 건도', { min: 0, max: 0.95 }) } : { kind: 'SC', value: num(ref.SC, '과냉도', { min: 0, max: 40 }) };
  }
  let mdot = null;
  if (mode !== 'performance' && role === 'driver') mdot = massFlow(ref.mdot, ref.mdotUnit, 1, '냉매 유량');
  return { fluid, Tsat, inlet, outlet, mdot };
}

/**
 * The dimensions of the plate of the form in SI units, without the plate-count range and the design
 * pressure. Throws SpecError for a dimension outside its range. The plate summary and the sketch of
 * the form use it, so that they show nothing derived from a dimension the calculation would refuse.
 */
export function plateDims(p) {
  const mm = (v, name, lim) => num(v, name, lim) / 1000;
  const Lp = mm(p.Lp, '포트 중심거리', { min: 30, max: 3000 });
  const Dport = mm(p.Dport, '포트 지름', { min: 3, max: 400 });
  const Lht = num(p.Lht, '유효 전열길이', { optional: true, min: 10, max: 3000 });
  return {
    id: p.id,
    name: p.id === 'custom' ? '사용자 정의' : p.id,
    W: mm(p.W, '유로 폭', { min: 20, max: 2000 }),
    Lp,
    Lht: Lht != null ? Lht / 1000 : Lp - Dport,
    Dport,
    b: mm(p.b, '프레스 깊이', { min: 0.8, max: 6 }),
    pitch: mm(p.pitch, '주름 피치', { min: 3, max: 20 }),
    t: mm(p.t, '판 두께', { min: 0.1, max: 2 }),
    kPlate: num(p.k, '판 열전도도', { min: 1, max: 500 }),
    areaPerPlate: num(p.area, '판당 전열면적', { optional: true, min: 1e-4, max: 10 }),
  };
}

/** The plate of the form in SI units. Throws SpecError for a dimension or a count outside its range. */
export function plateFrom(p) {
  return {
    ...plateDims(p),
    Nmin: Math.round(num(p.Nmin, '최소 판 수', { min: 3, max: 1000 })),
    Nmax: Math.round(num(p.Nmax, '최대 판 수', { min: 3, max: 1000 })),
    pMax: num(p.pMax, '설계압력', { optional: true, min: 1, max: 200 }),
  };
}

function dutyW(value, unit) {
  const Q = capacityToW(num(value, '열량', { min: 1e-9 }), unit);
  if (!(Q <= Q_MAX)) throw new SpecError('열량이 너무 큽니다 (1,000,000 kW 초과). 단위를 확인하세요.');
  return Q;
}

/** Roles of the two sides for the duty block d: which one fixes the heat duty. */
function roles(d, mode) {
  if (mode === 'performance' || d.basis === 'Q') return { hot: 'follower', cold: 'follower' };
  return { hot: d.basis === 'hot' ? 'driver' : 'follower', cold: d.basis === 'cold' ? 'driver' : 'follower' };
}

/**
 * Build the calculation case. Loads refrigerant tables on demand.
 * Throws SpecError / RangeError with a message for the form.
 */
export async function buildCase(state, base) {
  const d = state.cases[state.duty];
  const mode = state.mode;
  const role = roles(d, mode);
  const sec = base.secondary;
  let hot;
  let cold;
  let foulHot;
  let foulCold;
  let dpHot;
  let dpCold;
  if (state.duty === 'evaporator') {
    hot = liquidStream(d.liq, 'hot', mode, role.hot, sec);
    cold = await refrigerantStream(d.ref, 'evaporator', mode, role.cold, base);
    [foulHot, foulCold, dpHot, dpCold] = [d.liq.foul, d.ref.foul, d.liq.dpMax, d.ref.dpMax];
  } else if (state.duty === 'condenser') {
    hot = await refrigerantStream(d.ref, 'condenser', mode, role.hot, base);
    cold = liquidStream(d.liq, 'cold', mode, role.cold, sec);
    [foulHot, foulCold, dpHot, dpCold] = [d.ref.foul, d.liq.foul, d.ref.dpMax, d.liq.dpMax];
  } else {
    hot = liquidStream(d.hot, 'hot', mode, role.hot, sec);
    cold = liquidStream(d.cold, 'cold', mode, role.cold, sec);
    [foulHot, foulCold, dpHot, dpCold] = [d.hot.foul, d.cold.foul, d.hot.dpMax, d.cold.dpMax];
  }
  const plate = plateFrom(state.plate);
  if (plate.Nmax < plate.Nmin) throw new SpecError('최대 판 수가 최소 판 수보다 작습니다.');
  const kPa = (v, name) => {
    const x = num(v, name, { optional: true, min: 0, max: DP_LIMIT_MAX });
    if (x == null || x === 0) return null;
    if (x < DP_LIMIT_MIN) throw new SpecError(`${name}: ${DP_LIMIT_MIN} kPa 이상의 값을 입력하세요. 제한이 없으면 비워 두세요.`);
    return x * 1000;
  };
  const a = state.adv;
  const c = {
    duty: state.duty,
    mode,
    flow: state.flow,
    plate,
    beta: num(state.beta, '쉐브론 각', { min: 10, max: 80 }),
    N: mode === 'design' ? null : Math.round(num(state.N, '판 수', { min: 3, max: 1000 })),
    Q: mode !== 'performance' && d.basis === 'Q' ? dutyW(d.Q, d.Qunit) : null,
    hot,
    cold,
    fouling: {
      hot: num(foulHot, '고온측 오염계수', { optional: true, min: 0, max: 0.01 }) ?? 0,
      cold: num(foulCold, '저온측 오염계수', { optional: true, min: 0, max: 0.01 }) ?? 0,
    },
    margin: mode === 'performance' ? 0 : num(state.margin, '여유율', { min: -50, max: 500 }) / 100,
    dpMax: mode === 'performance' ? { hot: null, cold: null } : { hot: kPa(dpHot, '고온측 허용 압력강하'), cold: kPa(dpCold, '저온측 허용 압력강하') },
    mult: {
      hHot: num(a.hHot, '열전달 보정(고온측)', { min: 0.1, max: 10 }),
      hCold: num(a.hCold, '열전달 보정(저온측)', { min: 0.1, max: 10 }),
      dpHot: num(a.dpHot, '압력강하 보정(고온측)', { min: 0.1, max: 10 }),
      dpCold: num(a.dpCold, '압력강하 보정(저온측)', { min: 0.1, max: 10 }),
    },
    options: { xDryout: num(a.xDryout, '드라이아웃 시작 건도', { min: 0.5, max: 1 }) },
    outerSide: a.outer === 'hot' || a.outer === 'cold' ? a.outer : null,
    evenOnly: state.evenOnly !== false,
  };
  return c;
}
