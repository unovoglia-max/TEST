// Input form: draws the parts that depend on duty and mode, and moves values
// between the controls and the state object (controls carry data-bind="path").

import { getPath } from './state.js';
import { CAPACITY_UNITS, FLOW_UNITS, MASS_FLOW_UNITS, fx } from './units.js';
import { liquidFrom } from './case.js';
import { makeGeometry } from '../core/geometry.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const idOf = (path) => 'f-' + path.replace(/\./g, '-');

function numField(path, label, unit, o = {}) {
  const id = idOf(path);
  const attrs = [
    o.min != null ? `min="${o.min}"` : '',
    o.max != null ? `max="${o.max}"` : '',
    `step="${o.step ?? 'any'}"`,
    o.placeholder ? `placeholder="${esc(o.placeholder)}"` : '',
  ].join(' ');
  const unitHtml = o.unitSelect ?? `<span class="unit">${unit}</span>`;
  return `<div class="field${o.wide ? ' wide' : ''}">
    <label class="label" for="${id}">${label}${o.small ? ` <small>${o.small}</small>` : ''}</label>
    <div class="inline"><input type="number" inputmode="decimal" id="${id}" data-bind="${path}" ${attrs}>${unitHtml}</div>
    ${o.hint ? `<p class="hint calc" id="${id}-hint"></p>` : ''}
  </div>`;
}

function unitSelect(path, units, valuePath, kind) {
  const opts = Object.entries(units)
    .map(([k, u]) => `<option value="${k}">${u.label}</option>`)
    .join('');
  return `<select id="${idOf(path)}" data-bind="${path}" data-unit-for="${valuePath}" data-unit-kind="${kind}" aria-label="단위">${opts}</select>`;
}

function selectField(path, label, options, o = {}) {
  const id = idOf(path);
  const opts = options.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
  return `<div class="field${o.wide ? ' wide' : ''}">
    <label class="label" for="${id}">${label}</label>
    <select id="${id}" data-bind="${path}"${o.structural ? ' data-structural' : ''}>${opts}</select>
    ${o.hint ? `<p class="hint calc" id="${id}-hint"></p>` : ''}
  </div>`;
}

function segField(path, label, options, o = {}) {
  const id = idOf(path);
  const items = options
    .map(([v, t]) => `<label><input type="radio" name="${id}" id="${id}-${v}" value="${v}" data-bind="${path}"${o.structural ? ' data-structural' : ''}><span>${t}</span></label>`)
    .join('');
  return `<div class="field${o.wide ? ' wide' : ''}">
    <span class="label" id="${id}-lbl">${label}</span>
    <div class="seg" role="radiogroup" aria-labelledby="${id}-lbl">${items}</div>
  </div>`;
}

const SIDE = { hot: '고온측', cold: '저온측' };

function dutyCard(P, d, duty) {
  const options =
    duty === 'evaporator'
      ? [['Q', '열량을 직접 입력'], ['hot', '2차 유체 유량과 온도로 계산'], ['cold', '냉매 유량으로 계산']]
      : duty === 'condenser'
        ? [['Q', '열량을 직접 입력'], ['cold', '2차 유체 유량과 온도로 계산'], ['hot', '냉매 유량으로 계산']]
        : [['Q', '열량을 직접 입력'], ['hot', '고온측 유량과 온도로 계산'], ['cold', '저온측 유량과 온도로 계산']];
  const q =
    d.basis === 'Q'
      ? numField(`${P}.Q`, '열량', '', { min: 0, unitSelect: unitSelect(`${P}.Qunit`, CAPACITY_UNITS, `${P}.Q`, 'capacity') })
      : '';
  return `<section class="card">
    <header class="card-head"><h2>열량</h2></header>
    <div class="grid2">
      ${selectField(`${P}.basis`, '정하는 방법', options, { structural: true, wide: d.basis !== 'Q' })}
      ${q}
    </div>
  </section>`;
}

function liquidCard(P, block, side, mode, role, base) {
  const sols = base.secondary.solutions;
  const fluids = [['water', '물'], ...Object.entries(sols).map(([k, v]) => [k, v.label]), ['custom', '사용자 정의 액체']];
  const isSol = block.fluid in sols;
  const cmax = isSol ? sols[block.fluid].conc[sols[block.fluid].conc.length - 1] * 100 : 60;
  const flow = numField(`${P}.flow`, '유량', '', { min: 0, unitSelect: unitSelect(`${P}.flowUnit`, FLOW_UNITS, `${P}.flow`, 'flow') });
  const tout = numField(`${P}.Tout`, '출구 온도', '°C');
  let spec;
  if (mode === 'performance') spec = flow;
  else if (role === 'driver') spec = tout + flow;
  else {
    spec =
      segField(`${P}.given`, '정해 둘 값 <small>나머지는 계산</small>', [['Tout', '출구 온도'], ['flow', '유량']], { structural: true }) +
      (block.given === 'flow' ? flow : tout);
  }
  const custom =
    block.fluid === 'custom'
      ? `<div class="grid2">
          <div class="field wide"><label class="label" for="${idOf(`${P}.custom.label`)}">이름</label><input type="text" id="${idOf(`${P}.custom.label`)}" data-bind="${P}.custom.label" maxlength="30"></div>
          ${numField(`${P}.custom.rho`, '밀도', 'kg/m³', { min: 0 })}
          ${numField(`${P}.custom.cp`, '비열', 'kJ/kg·K', { min: 0 })}
          ${numField(`${P}.custom.k`, '열전도도', 'W/m·K', { min: 0 })}
          ${numField(`${P}.custom.mu1`, '점도 1', 'mPa·s', { min: 0 })}
          ${numField(`${P}.custom.T1`, '점도 1의 온도', '°C')}
          ${numField(`${P}.custom.mu2`, '점도 2', 'mPa·s', { min: 0, small: '선택', placeholder: '일정 점도' })}
          ${numField(`${P}.custom.T2`, '점도 2의 온도', '°C', { small: '선택' })}
        </div>`
      : '';
  return `<section class="card side side-${side}" data-side="${side}">
    <header class="card-head"><h2>${SIDE[side]} <span class="role">${side === 'hot' ? '열을 주는 액체' : '열을 받는 액체'}</span></h2></header>
    <div class="grid2">
      ${selectField(`${P}.fluid`, '유체', fluids, { structural: true, wide: !isSol })}
      ${isSol ? numField(`${P}.conc`, '농도', 'wt%', { min: 0, max: cmax, hint: true }) : ''}
    </div>
    ${custom}
    <div class="grid2">
      ${numField(`${P}.Tin`, '입구 온도', '°C')}
      ${spec}
    </div>
    <div class="grid2">
      ${numField(`${P}.foul`, '오염계수', 'm²K/W', { min: 0, step: '0.00001' })}
      ${mode === 'performance' ? '' : numField(`${P}.dpMax`, '허용 압력강하', 'kPa', { min: 0, placeholder: '제한 없음' })}
    </div>
  </section>`;
}

function refCard(P, ref, side, duty, mode, role, base) {
  const fluids = base.index.map((r) => [r.id, r.kind === 'pure' ? r.id : `${r.id} · ${r.composition}`]);
  const evap = duty === 'evaporator';
  let state;
  if (evap) {
    state =
      numField(`${P}.Tsat`, '증발온도', '°C', { small: '출구 이슬점', hint: true }) +
      selectField(`${P}.inlet`, '입구 조건', [['x', '건도'], ['Tliq', '팽창밸브 전 액온도']], { structural: true }) +
      (ref.inlet === 'Tliq' ? numField(`${P}.Tliq`, '액온도', '°C') : numField(`${P}.xIn`, '입구 건도', '–', { min: 0, max: 0.99, step: '0.01' })) +
      selectField(`${P}.outlet`, '출구 조건', [['SH', '과열도'], ['x', '건도 (만액식)']], { structural: true }) +
      (ref.outlet === 'x' ? numField(`${P}.xOut`, '출구 건도', '–', { min: 0.05, max: 1, step: '0.01' }) : numField(`${P}.SH`, '과열도', 'K', { min: 0 }));
  } else {
    state =
      numField(`${P}.Tsat`, '응축온도', '°C', { small: '입구 이슬점', hint: true }) +
      selectField(`${P}.inlet`, '입구 조건', [['T', '토출가스 온도'], ['SH', '과열도'], ['sat', '포화 증기']], { structural: true }) +
      (ref.inlet === 'SH' ? numField(`${P}.SHin`, '입구 과열도', 'K', { min: 0 }) : ref.inlet === 'sat' ? '<div class="field"></div>' : numField(`${P}.Tgas`, '토출가스 온도', '°C')) +
      selectField(`${P}.outlet`, '출구 조건', [['SC', '과냉도'], ['x', '건도 (부분 응축)']], { structural: true }) +
      (ref.outlet === 'x' ? numField(`${P}.xOut`, '출구 건도', '–', { min: 0, max: 0.95, step: '0.01' }) : numField(`${P}.SC`, '과냉도', 'K', { min: 0 }));
  }
  const flow =
    mode !== 'performance' && role === 'driver'
      ? numField(`${P}.mdot`, '냉매 유량', '', { min: 0, unitSelect: unitSelect(`${P}.mdotUnit`, MASS_FLOW_UNITS, `${P}.mdot`, 'mass') })
      : '';
  return `<section class="card side side-${side}" data-side="${side}">
    <header class="card-head"><h2>${SIDE[side]} <span class="role">${evap ? '증발하는 냉매' : '응축하는 냉매'}</span></h2></header>
    <div class="grid2">
      ${selectField(`${P}.fluid`, '냉매', fluids, { wide: true })}
      ${state}
      ${flow}
    </div>
    <div class="grid2">
      ${numField(`${P}.foul`, '오염계수', 'm²K/W', { min: 0, step: '0.00001' })}
      ${mode === 'performance' ? '' : numField(`${P}.dpMax`, '허용 압력강하', 'kPa', { min: 0, placeholder: '제한 없음' })}
    </div>
  </section>`;
}

const MODE_HINT = {
  design: '조건을 만족하는 가장 적은 판 수를 찾습니다.',
  rating: '판 수를 정해 두고 면적 여유율과 압력강하를 확인합니다.',
  performance: '판 수, 입구 온도, 유량을 정해 두고 실제로 교환되는 열량을 구합니다.',
};

function roleOf(d, mode, side) {
  return mode !== 'performance' && d.basis === side ? 'driver' : 'follower';
}

/** Draw the duty card, the two stream cards and the plate-count row for the current duty and mode. */
export function renderDynamic(root, state, base) {
  const { duty, mode } = state;
  const d = state.cases[duty];
  const P = `cases.${duty}`;
  let html = mode === 'performance' ? '' : dutyCard(P, d, duty);
  if (duty === 'evaporator') {
    html += liquidCard(`${P}.liq`, d.liq, 'hot', mode, roleOf(d, mode, 'hot'), base);
    html += refCard(`${P}.ref`, d.ref, 'cold', duty, mode, roleOf(d, mode, 'cold'), base);
  } else if (duty === 'condenser') {
    html += refCard(`${P}.ref`, d.ref, 'hot', duty, mode, roleOf(d, mode, 'hot'), base);
    html += liquidCard(`${P}.liq`, d.liq, 'cold', mode, roleOf(d, mode, 'cold'), base);
  } else {
    html += liquidCard(`${P}.hot`, d.hot, 'hot', mode, roleOf(d, mode, 'hot'), base);
    html += liquidCard(`${P}.cold`, d.cold, 'cold', mode, roleOf(d, mode, 'cold'), base);
  }
  root.querySelector('#streams').innerHTML = html;

  const count =
    mode === 'design'
      ? numField('margin', '요구 여유율', '%', { small: '면적 기준' }) +
        `<div class="field"><span class="label">판 수 선택</span><label class="check" for="f-evenOnly"><input type="checkbox" id="f-evenOnly" data-bind="evenOnly">짝수 판만</label></div>`
      : mode === 'rating'
        ? numField('N', '판 수', '매', { min: 3, step: 1 }) + numField('margin', '요구 여유율', '%', { small: '판정 기준' })
        : numField('N', '판 수', '매', { min: 3, step: 1 });
  root.querySelector('#count-row').innerHTML = count;

  root.querySelector('#mode-hint').textContent = MODE_HINT[mode];
  root.querySelector('#beta-custom-row').hidden = state.betaSel !== 'custom';
  fillValues(root, state);
  updateHints(root, state, base);
}

/** Options of the plate select; called once the library is loaded. */
export function fillPlateOptions(select, base) {
  select.replaceChildren();
  for (const r of base.plateRecords) {
    const o = document.createElement('option');
    o.value = r.id;
    o.textContent = `${r.id} · ${r.name.replace(/\s+/g, ' ')}`;
    select.append(o);
  }
  const o = document.createElement('option');
  o.value = 'custom';
  o.textContent = '사용자 정의';
  select.append(o);
}

/** Write state values into every bound control under root. */
export function fillValues(root, state) {
  root.querySelectorAll('[data-bind]').forEach((el) => {
    const v = getPath(state, el.dataset.bind);
    if (el.type === 'radio') el.checked = el.value === String(v);
    else if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v ?? '';
  });
}

/** The value a control holds, in the form the state stores it. */
export function readControl(el) {
  if (el.type === 'checkbox') return el.checked;
  if (el.type === 'number') {
    if (el.value.trim() === '') return null;
    const n = Number(el.value);
    return Number.isFinite(n) ? n : null;
  }
  return el.value;
}

/** Small computed notes under some fields: freezing point, derived plate geometry. */
export function updateHints(root, state, base) {
  const d = state.cases[state.duty];
  const blocks = state.duty === 'liquid' ? { hot: d.hot, cold: d.cold } : { liq: d.liq };
  for (const [key, block] of Object.entries(blocks)) {
    const el = root.querySelector(`#${idOf(`cases.${state.duty}.${key}.conc`)}-hint`);
    if (!el) continue;
    try {
      const f = liquidFrom(block, base.secondary);
      el.textContent = f.Tfreeze != null ? `어는점 ${fx(f.Tfreeze - 273.15, 1)} °C` : '';
    } catch {
      el.textContent = '';
    }
  }
  const rec = base.plateRecords.find((p) => p.id === state.plate.id);
  root.querySelector('#plate-note').textContent = rec ? '범용 치수로 만든 예시 판형입니다. 실제 제품과 다릅니다.' : '직접 입력한 치수로 계산합니다.';

  const facts = root.querySelector('#geom-facts');
  const rows = [];
  try {
    const p = state.plate;
    const plate = {
      W: p.W / 1000,
      Lp: p.Lp / 1000,
      Lht: (p.Lht ?? p.Lp - p.Dport) / 1000,
      Dport: p.Dport / 1000,
      b: p.b / 1000,
      pitch: p.pitch / 1000,
      t: p.t / 1000,
      kPlate: p.k,
      areaPerPlate: p.area,
    };
    const g = makeGeometry(plate, state.beta, 10);
    rows.push(['판당 전열면적', `${fx(g.Aplate, 4)} m²`], ['면적 확대계수 Φ', fx(g.phi, 3)], ['수력지름', `${fx(g.dh * 1000, 2)} mm`], ['채널 단면적', `${fx(g.Ach * 1e6, 0)} mm²`]);
  } catch {
    rows.push(['치수', '확인 필요']);
  }
  facts.replaceChildren();
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    facts.append(dt, dd);
  }
}

/** Saturation pressure note under the refrigerant temperature, once the result is known. */
export function setSaturationHint(root, state, text) {
  if (state.duty === 'liquid') return;
  const el = root.querySelector(`#${idOf(`cases.${state.duty}.ref.Tsat`)}-hint`);
  if (el) el.textContent = text;
}
