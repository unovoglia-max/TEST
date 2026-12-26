// Results: a view model built from the calculation, its rendering into the
// page, the chart specifications and the plain-text report.

import { fx, sig, signed, degC, CAPACITY_UNITS } from './units.js';
import { lineChart, chartMessage, chartPending } from './charts.js';
import { VERSION, PROGRAM } from './version.js';
import { candidateCounts, fewestPlates, ANGLE_SWEEP } from '../core/design.js';
import { CHEVRON_PRESETS } from './state.js';

const DUTY = { evaporator: '증발기', condenser: '응축기', liquid: '액–액' };
const MODE = { design: '설계', rating: '검토', performance: '성능' };
const FLOW = { counter: '대향류', parallel: '병류' };
const HOT = 'var(--hot)';
const COLD = 'var(--cold)';
const AUX = 'var(--aux)';

const HOT_PROCESS = { V: '증기 냉각', TP: '응축', L: '액 냉각' };
const COLD_PROCESS = { L: '액 가열', TP: '증발', V: '증기 과열' };

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

/** An allowed pressure drop (given in Pa) in kPa: a whole number as it is, otherwise with the one or two decimals it has. */
function kPaLimit(pa) {
  const s = (pa / 1000).toFixed(2);
  return fx(pa / 1000, s.endsWith('00') ? 0 : s.endsWith('0') ? 1 : 2);
}

/** The channel type of a chevron angle that is one of the three presets: 'H', 'M', 'L' or undefined. */
const channelOf = (beta) => Object.keys(CHEVRON_PRESETS).find((k) => CHEVRON_PRESETS[k] === beta);

/** A chevron angle as a table names it: 'H 65°' for a preset, '40°' otherwise. */
export function angleName(beta) {
  const ch = channelOf(beta);
  return ch ? `${ch} ${beta}°` : `${beta}°`;
}

function chevronLabel(beta) {
  return channelOf(beta) ? angleName(beta) : `β ${beta}°`;
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function phaseText(s, end) {
  if (s.pIn == null) return '액체';
  const ph = s['phase' + end];
  if (ph === 'TP') return `2상 · 건도 ${fx(s['x' + end], 2)}`;
  if (ph === 'V') {
    const sh = end === 'Out' ? s.superheatOut : s.superheatIn;
    return sh < 0.05 ? '포화 증기' : `과열 증기 · 과열도 ${fx(sh, 1)} K`;
  }
  if (end === 'Out') return s.subcoolOut < 0.05 ? '포화 액' : `과냉 액 · 과냉도 ${fx(s.subcoolOut, 1)} K`;
  return '과냉 액';
}

function zoneBandLabel(duty, z) {
  if (duty === 'evaporator') return { L: '예열', TP: '증발', V: '과열' }[z.cold];
  if (duty === 'condenser') return { V: '과열 제거', TP: '응축', L: '과냉' }[z.hot];
  return '';
}

/**
 * Everything the results panel shows, as plain values.
 * c: calculation case, out: solveCase() result, notes: assess() result.
 */
export function describe(c, out, notes) {
  const r = out.result;
  const errors = notes.filter((n) => n.level === 'error').length;
  const warns = notes.filter((n) => n.level === 'warn').length;
  const plateName = c.plate.id === 'custom' ? '사용자 정의 판' : c.plate.id;
  const title = [
    ['용도', `${DUTY[c.duty]} · ${FLOW[c.flow]}`],
    ['계산', MODE[c.mode]],
    ['계산일', today()],
    ['고온측', c.hot.fluid.label],
    ['저온측', c.cold.fluid.label],
    ['판형', `${plateName} · ${chevronLabel(c.beta)}`],
  ];
  const vm = { duty: c.duty, mode: c.mode, feasible: r.feasible, title, notes, N: out.N, plateName, basis: basisOf(c, out) };

  if (!r.feasible) {
    vm.hero = { label: '계산할 수 없는 조건', value: '조건 확인', text: true, unit: '', sub: r.message };
    vm.status = { state: 'critical', text: '계산 불가' };
    vm.jump = '조건을 확인하세요';
    return vm;
  }

  const base = `${plateName} · ${chevronLabel(c.beta)} · ${out.N}매`;
  if (c.mode === 'design') {
    if (out.found) {
      vm.hero = { label: '필요 판 수', value: String(out.N), unit: '매', sub: `${plateName} · ${chevronLabel(c.beta)} · 전열면적 ${fx(r.Aavail, 2)} m² · 여유율 ${fx(r.margin * 100, 1)} %` };
      vm.jump = `필요 판 수 ${out.N}매`;
    } else {
      vm.hero = { label: '필요 판 수', value: '해 없음', text: true, unit: '', sub: `${plateName} 최대 ${out.N}매로도 조건을 만족하지 못합니다. 아래 값은 ${out.N}매일 때의 결과입니다.` };
      vm.jump = '이 판형으로는 해가 없습니다';
    }
  } else if (c.mode === 'rating') {
    vm.hero = { label: '면적 여유율', value: signed(r.margin * 100, 1), unit: '%', sub: `${base} · 필요 ${fx(r.Areq, 2)} m² / 설치 ${fx(r.Aavail, 2)} m²` };
    vm.jump = `여유율 ${signed(r.margin * 100, 1)} %`;
  } else if (notes.some((n) => n.code === 'range-limited')) {
    // the search ran out of property data or pressure range: not the performance of the exchanger
    vm.hero = { label: '계산 범위의 끝 (성능 아님)', value: sig(r.Q / 1000, 3), unit: 'kW', sub: `${base} · 이 열량 위로는 계산할 수 없어 성능을 구하지 못했습니다. 아래 검토 의견을 보세요.` };
    vm.jump = '성능을 구하지 못했습니다';
  } else {
    vm.hero = { label: '교환 열량', value: sig(r.Q / 1000, 3), unit: 'kW', sub: `${base} · 고온측 출구 ${fx(degC(r.hot.Tout), 1)} °C · 저온측 출구 ${fx(degC(r.cold.Tout), 1)} °C` };
    vm.jump = `교환 열량 ${sig(r.Q / 1000, 3)} kW`;
  }

  const word = { design: ['조건 충족', '조건 미충족'], rating: ['적합', '부적합'], performance: ['계산 완료', '확인 필요'] }[c.mode];
  if (errors) vm.status = { state: 'critical', text: word[1] };
  else if (warns) vm.status = { state: 'warning', text: `${word[0]} · 주의 ${warns}건` };
  else vm.status = { state: 'good', text: word[0] };

  // tiles
  const dpTile = (side, s) => {
    const limit = c.dpMax?.[side];
    const t = {
      label: side === 'hot' ? '고온측 압력강하' : '저온측 압력강하',
      swatch: side,
      value: fx(s.dp.total / 1000, 1),
      unit: 'kPa',
      // a pressure gain (negative drop: static head of a condensing refrigerant) uses none of the allowance
      sub: limit ? `허용 ${kPaLimit(limit)} kPa의 ${fx((Math.max(0, s.dp.total) / limit) * 100, 0)} %` : `포트 ${fx(s.dp.port / 1000, 1)} kPa 포함`,
    };
    if (limit) t.meter = { f: Math.min(1, Math.max(0, s.dp.total / limit)), state: s.dp.total > limit ? 'critical' : 'ok' };
    return t;
  };
  vm.tiles = [
    { label: '열량', value: sig(r.Q / 1000, 3), unit: 'kW', sub: `${fx(r.Q / CAPACITY_UNITS.RT.toW, 1)} USRT` },
    { label: '총괄 열전달계수', value: fx(r.Uavg, 0), unit: 'W/m²K', sub: `설치 면적 기준 필요값 ${fx(r.Ureq, 0)}` },
    { label: '유효 평균온도차', value: fx(r.mtd, 2), unit: 'K', sub: `최소 접근 ${fx(r.minApproach.dT, 2)} K` },
    { label: '전열면적', value: fx(r.Aavail, 2), unit: 'm²', sub: `필요 ${fx(r.Areq, 2)} m² · 여유율 ${signed(r.margin * 100, 1)} %` },
    dpTile('hot', r.hot),
    dpTile('cold', r.cold),
    { label: '평균 열유속', value: fx(r.Q / r.Aavail / 1000, 1), unit: 'kW/m²', sub: `판 ${out.N}매 · 채널 ${r.hot.nCh} / ${r.cold.nCh}` },
  ];
  const refSide = c.duty === 'evaporator' ? 'cold' : c.duty === 'condenser' ? 'hot' : null;
  if (refSide) {
    const s = r[refSide];
    vm.tiles.push({ label: '냉매 유량', swatch: refSide, value: fx(s.mdot * 3600, 0), unit: 'kg/h', sub: `질량유속 ${fx(s.G, 1)} kg/m²s` });
  } else {
    // temperature effectiveness of the stream that changes temperature the most (the smaller heat capacity rate)
    const dT = Math.max(r.hot.Tin - r.hot.Tout, r.cold.Tout - r.cold.Tin);
    vm.tiles.push({ label: '온도 효율', value: fx((dT / (r.hot.Tin - r.cold.Tin)) * 100, 1), unit: '%', sub: `최대 온도 변화 ${fx(dT, 1)} K ÷ 입구 온도차 ${fx(r.hot.Tin - r.cold.Tin, 1)} K` });
  }

  // stream table
  const both = (f) => [f(r.hot, 'hot'), f(r.cold, 'cold')];
  const isRef = (s) => s.pIn != null;
  const rows = [];
  const add = (label, unit, f, o = {}) => rows.push({ label, unit, values: both(f), ...o });
  const group = (label) => rows.push({ group: label });
  add('유체', '', (s) => s.fluid, { text: true });
  add('질량유량', 'kg/h', (s) => fx(s.mdot * 3600, s.mdot * 3600 < 100 ? 1 : 0));
  add('체적유량 (입구)', 'm³/h', (s) => (isRef(s) ? '–' : fx((s.mdot / s.rhoIn) * 3600, 2)));
  add('입구 온도', '°C', (s) => fx(degC(s.Tin), 2));
  add('출구 온도', '°C', (s) => fx(degC(s.Tout), 2));
  add('입구 상태', '', (s) => phaseText(s, 'In'), { text: true });
  add('출구 상태', '', (s) => phaseText(s, 'Out'), { text: true });
  if (refSide) {
    add('압력 입구 → 출구', 'bar(a)', (s) => (isRef(s) ? `${fx(s.pIn / 1e5, 2)} → ${fx(s.pOut / 1e5, 2)}` : '–'));
    add('이슬점 입구 → 출구', '°C', (s) => (isRef(s) ? `${fx(degC(s.TdewIn), 2)} → ${fx(degC(s.TdewOut), 2)}` : '–'));
    if (r[refSide].glide > 0.3) add('온도 구배 (글라이드)', 'K', (s) => (isRef(s) ? fx(s.glide, 1) : '–'));
  }
  group('유동');
  add('채널 수', '', (s) => String(s.nCh));
  add('질량유속', 'kg/m²s', (s) => fx(s.G, 1));
  add('채널 유속 입구 → 출구', 'm/s', (s) => `${fx(s.uChIn, 2)} → ${fx(s.uChOut, 2)}`);
  add('포트 유속 입구 → 출구', 'm/s', (s) => `${fx(s.uPortIn, 2)} → ${fx(s.uPortOut, 2)}`);
  add('레이놀즈수 범위', '', (s) => `${fx(s.ReMin, 0)} ~ ${fx(s.ReMax, 0)}`);
  group('열전달');
  add('평균 열전달계수', 'W/m²K', (s) => fx(s.hAvg, 0));
  add('벽면 온도 범위', '°C', (s) => `${fx(degC(s.TwallMin), 1)} ~ ${fx(degC(s.TwallMax), 1)}`);
  add('오염계수', 'm²K/W', (s, side) => (c.fouling[side] > 0 ? String(c.fouling[side]) : '0'));
  group('압력강하');
  add('합계', 'kPa', (s) => fx(s.dp.total / 1000, 2));
  add('채널 마찰', 'kPa', (s) => fx(s.dp.friction / 1000, 2), { sub: true });
  add('포트', 'kPa', (s) => fx(s.dp.port / 1000, 2), { sub: true });
  add('가속', 'kPa', (s) => fx(s.dp.accel / 1000, 2), { sub: true });
  add('정수두', 'kPa', (s) => fx(s.dp.static / 1000, 2), { sub: true });
  group('기타');
  add('채널 보유 체적', 'L', (s) => fx(s.holdUp * 1000, 2));
  vm.streams = rows;

  vm.zones = r.zones.map((z) => ({
    hot: HOT_PROCESS[z.hot],
    cold: COLD_PROCESS[z.cold],
    Q: z.Q,
    Qf: z.Q / r.Q,
    A: z.A,
    Af: z.A / r.Areq,
    U: z.U,
    mtd: z.mtd,
    hHot: z.hHot,
    hCold: z.hCold,
  }));
  return vm;
}

/** What the calculation was based on: plate dimensions and settings, as [label, value] pairs. */
function basisOf(c, out) {
  const p = c.plate;
  const r = out.result;
  const mm = (v, d = 1) => `${fx(v * 1000, d)} mm`;
  const list = [
    ['판형', p.id === 'custom' ? '사용자 정의' : p.id],
    ['쉐브론 각 β', `${c.beta}°`],
    ['유로 폭 W', mm(p.W, 0)],
    ['포트 중심거리 Lp', mm(p.Lp, 0)],
    ['유효 전열길이', mm(p.Lht, 0)],
    ['포트 지름', mm(p.Dport, 0)],
    ['프레스 깊이 b', mm(p.b, 2)],
    ['주름 피치 Λ', mm(p.pitch, 2)],
    ['판 두께', mm(p.t, 2)],
    ['판 열전도도', `${fx(p.kPlate, 1)} W/m·K`],
  ];
  if (r.feasible) {
    const g = r.geom;
    list.push(
      ['면적 확대계수 Φ', fx(g.phi, 3)],
      ['수력지름 2b/Φ', mm(g.dh, 2)],
      ['판당 전열면적', `${fx(g.Aplate, 4)} m²${p.areaPerPlate ? ' (입력값)' : ''}`],
      ['판 수 · 유효 판', `${g.N}매 · ${g.N - 2}매`],
      ['채널 수 고온측 / 저온측', `${g.channels.hot} / ${g.channels.cold}`],
    );
  }
  const lim = (v) => (v ? `${kPaLimit(v)} kPa` : '제한 없음');
  list.push(['유동 배열', FLOW[c.flow]]);
  if (c.mode !== 'performance') {
    list.push(['요구 여유율', `${fx(c.margin * 100, 0)} %`], ['허용 압력강하 고온측', lim(c.dpMax.hot)], ['허용 압력강하 저온측', lim(c.dpMax.cold)]);
  }
  if (c.mode === 'design') {
    const Ns = candidateCounts(c);
    list.push(['판 수 후보', `${Ns[0]}~${Ns[Ns.length - 1]}매${c.evenOnly ? ', 짝수' : ''}`]);
  }
  list.push(
    ['오염계수 고온측 / 저온측', `${c.fouling.hot} / ${c.fouling.cold} m²K/W`],
    ['열전달 보정 고온측 / 저온측', `${c.mult.hHot} / ${c.mult.hCold}`],
    ['압력강하 보정 고온측 / 저온측', `${c.mult.dpHot} / ${c.mult.dpCold}`],
  );
  if (c.duty === 'evaporator') list.push(['드라이아웃 시작 건도', String(c.options.xDryout)]);
  return list;
}

// ── rendering ────────────────────────────────────────────────

export function renderSummary(root, vm) {
  const hero = root.querySelector('.hero');
  hero.classList.toggle('text', !!vm.hero.text);
  root.querySelector('#hero-label').textContent = vm.hero.label;
  root.querySelector('#hero-value').textContent = vm.hero.value;
  root.querySelector('#hero-unit').textContent = vm.hero.unit;
  root.querySelector('#hero-sub').textContent = vm.hero.sub;
  const pill = root.querySelector('#status-pill');
  pill.dataset.state = vm.status.state;
  root.querySelector('#status-text').textContent = vm.status.text;

  const tb = root.querySelector('#titleblock');
  tb.replaceChildren();
  for (const [k, v] of vm.title) {
    const cell = el('div');
    cell.append(el('dt', null, k), el('dd', null, v));
    tb.append(cell);
  }
}

function renderTiles(host, tiles) {
  host.replaceChildren();
  for (const t of tiles) {
    const tile = el('div', 'tile');
    const label = el('div', 'tile-label');
    if (t.swatch) label.append(el('i', `swatch ${t.swatch}`));
    label.append(document.createTextNode(t.label));
    const value = el('div', 'tile-value', t.value);
    value.append(el('small', null, t.unit));
    tile.append(label, value);
    if (t.sub) tile.append(el('div', 'tile-sub', t.sub));
    if (t.meter) {
      const m = el('div', 'meter');
      m.dataset.state = t.meter.state;
      const f = el('span');
      f.style.setProperty('--f', t.meter.f.toFixed(3));
      m.append(f);
      tile.append(m);
    }
    host.append(tile);
  }
}

const LEVEL = { error: '오류', warn: '주의', info: '참고' };

function renderNotes(card, list, notes) {
  card.hidden = notes.length === 0;
  list.replaceChildren();
  for (const n of notes) {
    const li = el('li');
    li.dataset.level = n.level;
    const tag = el('span', 'note-tag');
    tag.append(el('i'), document.createTextNode(LEVEL[n.level]));
    li.append(tag, el('span', null, n.text));
    list.append(li);
  }
}

function renderStreamTable(table, rows) {
  table.replaceChildren();
  const thead = el('thead');
  const hr = el('tr');
  hr.append(el('th', null, '항목'));
  for (const [cls, name] of [['hot', '고온측'], ['cold', '저온측']]) {
    const th = el('th');
    th.append(el('i', `swatch ${cls}`), document.createTextNode(name));
    hr.append(th);
  }
  hr.append(el('th', 'unit-col', '단위'));
  thead.append(hr);
  const tbody = el('tbody');
  for (const row of rows) {
    const tr = el('tr');
    if (row.group) {
      tr.className = 'group';
      const th = el('th', null, row.group);
      th.colSpan = 4;
      tr.append(th);
    } else {
      if (row.sub) tr.className = 'sub';
      const th = el('th', null, row.label);
      // shown in place of the unit column when the table is narrow
      if (row.unit) th.append(el('small', 'u', row.unit));
      tr.append(th);
      for (const v of row.values) tr.append(el('td', row.text ? 'text' : null, v));
      tr.append(el('td', 'unit-col', row.unit));
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
}

function shareCell(text, f) {
  const td = el('td', null, text);
  const bar = el('span', 'share');
  const fill = el('span');
  fill.style.setProperty('--f', Math.max(0, Math.min(1, f)).toFixed(3));
  bar.append(fill);
  td.append(bar);
  return td;
}

function renderZoneTable(table, zones) {
  table.replaceChildren();
  const thead = el('thead');
  const hr = el('tr');
  for (const t of ['고온측', '저온측', '열량 kW', '열량 비율', '면적 m²', '면적 비율', 'U W/m²K', '평균온도차 K', 'h 고온측', 'h 저온측']) hr.append(el('th', null, t));
  thead.append(hr);
  const tbody = el('tbody');
  for (const z of zones) {
    const tr = el('tr');
    tr.append(el('th', null, z.hot), el('td', 'text', z.cold));
    tr.append(el('td', null, fx(z.Q / 1000, 2)), shareCell(`${fx(z.Qf * 100, 1)} %`, z.Qf));
    tr.append(el('td', null, fx(z.A, 3)), shareCell(`${fx(z.Af * 100, 1)} %`, z.Af));
    tr.append(el('td', null, fx(z.U, 0)), el('td', null, fx(z.mtd, 2)), el('td', null, fx(z.hHot, 0)), el('td', null, fx(z.hCold, 0)));
    tbody.append(tr);
  }
  table.append(thead, tbody);
}

function renderBasis(host, list) {
  host.replaceChildren();
  for (const [k, v] of list) {
    const row = el('div');
    row.append(el('dt', null, k), el('dd', null, v));
    host.append(row);
  }
}

/** Draw everything that follows directly from one calculation. */
export function renderResults(root, c, out, vm) {
  renderSummary(root, vm);
  renderBasis(root.querySelector('#basis'), vm.basis);
  root.querySelector('#basis-card').hidden = false;
  const show = (id, on) => {
    root.querySelector(id).hidden = !on;
  };
  const ok = vm.feasible;
  show('#tiles', ok);
  show('#tq-card', ok);
  show('#streams-card', ok);
  show('#zones-card', ok);
  renderNotes(root.querySelector('#notes-card'), root.querySelector('#notes'), vm.notes);
  if (!ok) return;
  renderTiles(root.querySelector('#tiles'), vm.tiles);
  renderStreamTable(root.querySelector('#stream-table'), vm.streams);
  renderZoneTable(root.querySelector('#zone-table'), vm.zones);
  lineChart(root.querySelector('#tq-chart'), tqSpec(c, out.result));
}

// ── chart specifications ─────────────────────────────────────

export function tqSpec(c, r) {
  const Q = r.Q / 1000;
  const p = r.profile;
  const n = p.s.length - 1;
  const xs = p.s.map((s) => s * Q);
  const hot = xs.map((x, i) => [x, degC(p.Th[i])]);
  const cold = xs.map((x, i) => [x, degC(p.Tc[i])]);
  const coldOut = r.flow === 'counter' ? 0 : n;
  let iMin = 0;
  for (let i = 1; i <= n; i++) if (p.Th[i] - p.Tc[i] < p.Th[iMin] - p.Tc[iMin]) iMin = i;
  const bands = r.zones.length > 1 ? r.zones.map((z) => ({ x0: z.s0 * Q, x1: z.s1 * Q, label: zoneBandLabel(c.duty, z) })) : [];
  const seg = (i) => Math.min(i, n - 1);
  const quality = (i) => {
    const x = c.duty === 'evaporator' ? p.xc[i] : c.duty === 'condenser' ? p.xh[i] : null;
    return x == null || !Number.isFinite(x) ? null : Math.min(1, Math.max(0, x));
  };
  return {
    label: `온도–열량 선도. 고온측 ${fx(degC(r.hot.Tin), 1)}에서 ${fx(degC(r.hot.Tout), 1)} °C, 저온측 ${fx(degC(r.cold.Tin), 1)}에서 ${fx(degC(r.cold.Tout), 1)} °C.`,
    height: 330,
    xs,
    x: {
      label: `고온측 입구에서 누적한 열량 (kW) · 저온측은 ${r.flow === 'counter' ? '오른쪽에서 왼쪽으로' : '왼쪽에서 오른쪽으로'} 흐름`,
      labelShort: `누적 열량 (kW) · 저온측 ${r.flow === 'counter' ? '←' : '→'}`,
      format: (v) => sig(v, 3),
    },
    y: { label: '온도 (°C)', format: (v) => fx(v, Math.abs(v) < 10 && !Number.isInteger(v) ? 1 : 0) },
    series: [
      { name: '고온측', color: HOT, points: hot, dotAt: n },
      { name: '저온측', color: COLD, points: cold, dotAt: coldOut },
    ],
    legend: [
      { name: '고온측', detail: `${r.hot.fluid} · ${fx(degC(r.hot.Tin), 1)} → ${fx(degC(r.hot.Tout), 1)} °C`, color: HOT },
      { name: '저온측', detail: `${r.cold.fluid} · ${fx(degC(r.cold.Tin), 1)} → ${fx(degC(r.cold.Tout), 1)} °C`, color: COLD },
    ],
    bands,
    pinch: { x: xs[iMin], y0: degC(p.Tc[iMin]), y1: degC(p.Th[iMin]), label: `최소 ${fx(p.Th[iMin] - p.Tc[iMin], 1)} K` },
    tooltip: (i) => {
      const rows = [
        { value: `${fx(degC(p.Th[i]), 2)} °C`, name: '고온측', color: HOT },
        { value: `${fx(degC(p.Tc[i]), 2)} °C`, name: '저온측', color: COLD },
        { value: `${fx(p.Th[i] - p.Tc[i], 2)} K`, name: '온도차' },
      ];
      const x = quality(i);
      if (x != null) rows.push({ value: fx(x, 2), name: '냉매 건도' });
      rows.push({ value: `${fx(p.U[seg(i)], 0)} W/m²K`, name: '국소 U' });
      return { title: `누적 열량 ${sig(xs[i], 3)} kW (${fx(p.s[i] * 100, 0)} %)`, rows };
    },
    table: {
      head: ['누적 열량 kW', '고온측 °C', '저온측 °C', '온도차 K', '냉매 건도', '국소 U W/m²K', '면적 위치 %'],
      rows: xs.map((x, i) => [
        sig(x, 3),
        fx(degC(p.Th[i]), 2),
        fx(degC(p.Tc[i]), 2),
        fx(p.Th[i] - p.Tc[i], 2),
        quality(i) == null ? '–' : fx(quality(i), 2),
        fx(p.U[seg(i)], 0),
        fx(p.z[i] * 100, 1),
      ]),
    },
  };
}

const intTicks = (xs) => {
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  const span = Math.max(1, hi - lo);
  const step = [1, 2, 4, 5, 10, 20, 40, 50, 100].find((s) => span / s <= 7) ?? 100;
  const out = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) out.push(t);
  return out;
};

/** The allowed pressure drops of a case as reference lines; lineChart() names one at the edge when it is far above the curves. */
function dpRefs(c) {
  const refs = [];
  for (const [side, name] of [['hot', '고온측'], ['cold', '저온측']]) {
    const lim = c.dpMax?.[side];
    if (lim) refs.push({ y: lim / 1000, label: `${name} 허용 ${kPaLimit(lim)} kPa` });
  }
  if (refs.length === 2 && refs[0].y === refs[1].y) refs.splice(0, 2, { y: refs[0].y, label: `허용 ${kPaLimit(refs[0].y * 1000)} kPa` });
  return refs;
}

/**
 * The two charts over the plate count: area margin and pressure drops. Pure data, like tqSpec();
 * `legendHost` of the second chart is added by renderScan().
 */
export function scanSpecs(c, out, points) {
  const xs = points.map((p) => p.N);
  const cur = points.find((p) => p.N === out.N && p.feasible);
  const tooltip = (i) => {
    const p = points[i];
    if (!p.feasible) return { title: `${p.N}매`, rows: [{ value: '계산 불가', name: p.reason === 'pinch' ? '온도 교차' : '범위 밖' }] };
    return {
      title: `${p.N}매 · 전열면적 ${fx(p.Aavail, 2)} m²`,
      rows: [
        { value: `${signed(p.margin * 100, 1)} %`, name: '여유율', color: AUX },
        { value: `${fx(p.dpHot / 1000, 1)} kPa`, name: '고온측 압력강하', color: HOT },
        { value: `${fx(p.dpCold / 1000, 1)} kPa`, name: '저온측 압력강하', color: COLD },
        { value: `${fx(p.U, 0)} W/m²K`, name: 'U' },
      ],
    };
  };
  const table = {
    head: ['판 수', '전열면적 m²', '여유율 %', '고온측 kPa', '저온측 kPa', 'U W/m²K', '판정'],
    rows: points.map((p) =>
      p.feasible
        ? [String(p.N), fx(p.Aavail, 2), signed(p.margin * 100, 1), fx(p.dpHot / 1000, 1), fx(p.dpCold / 1000, 1), fx(p.U, 0), p.ok ? '충족' : p.converged === false ? '수렴 안 됨' : '미충족']
        : [String(p.N), '–', '–', '–', '–', '–', '계산 불가'],
    ),
  };
  const x = { label: '판 수 (매)', format: (v) => String(v), ticks: intTicks(xs) };
  const empty = '이 범위에서는 계산 가능한 판 수가 없습니다.';
  const margin = {
    label: '판 수에 따른 전열면적 여유율',
    height: 230,
    xs,
    x,
    y: { format: (v) => fx(v, 0) },
    series: [{ name: '여유율', color: AUX, points: points.map((p) => (p.feasible ? [p.N, p.margin * 100] : null)) }],
    hRefs: [{ y: c.margin * 100, label: `요구 여유율 ${fx(c.margin * 100, 0)} %` }],
    marks: cur ? [{ x: cur.N, y: cur.margin * 100, label: `${cur.N}매`, color: AUX }] : [],
    tooltip,
    table,
    empty,
  };
  const dp = {
    label: '판 수에 따른 양측 압력강하',
    height: 230,
    xs,
    x,
    y: { format: (v) => fx(v, 0), include: [0], floor: 0 },
    series: [
      { name: '고온측', color: HOT, points: points.map((p) => (p.feasible ? [p.N, p.dpHot / 1000] : null)) },
      { name: '저온측', color: COLD, points: points.map((p) => (p.feasible ? [p.N, p.dpCold / 1000] : null)) },
    ],
    legend: [
      { name: '고온측', color: HOT },
      { name: '저온측', color: COLD },
    ],
    hRefs: dpRefs(c),
    marks: cur
      ? [
          { x: cur.N, y: cur.dpHot / 1000, color: HOT },
          { x: cur.N, y: cur.dpCold / 1000, color: COLD },
        ]
      : [],
    tooltip,
    table,
    empty,
  };
  return { margin, dp };
}

export function renderScan(root, c, out, points) {
  const spec = scanSpecs(c, out, points);
  lineChart(root.querySelector('#scan-margin'), spec.margin);
  const legend = root.querySelector('#scan-dp-legend');
  lineChart(root.querySelector('#scan-dp'), { ...spec.dp, legendHost: legend });
  releaseLegend(legend);
}

/** What a card says while its numbers are being calculated. */
const PENDING = '계산 중';

// The second chart of a pair has its legend in its caption, and a caption with a legend is a few
// pixels taller than one without (how many depends on the fonts of the machine).

/**
 * Takes the legend of a chart away. With keepRoom the caption keeps the height it has, for a
 * chart that is about to be drawn again: the card must not shrink and grow again by that little.
 */
function clearLegend(legend, keepRoom = false) {
  const caption = legend.parentElement;
  const height = keepRoom ? caption.getBoundingClientRect().height : 0;
  legend.replaceChildren();
  caption.style.minHeight = height > 0 ? `${height}px` : '';
}

/** The legend is drawn again, or stays away for good: its caption takes its own height. */
function releaseLegend(legend) {
  legend.parentElement.style.minHeight = '';
}

/** A sentence in place of the two charts of the scan: it could not be calculated. */
export function scanMessage(root, text) {
  chartMessage(root.querySelector('#scan-margin'), text);
  chartMessage(root.querySelector('#scan-dp'), text);
  clearLegend(root.querySelector('#scan-dp-legend'));
}

/** The scan is being calculated anew: the charts of the result before stay, greyed, until it is there. */
export function scanPending(root) {
  chartPending(root.querySelector('#scan-margin'), PENDING);
  chartPending(root.querySelector('#scan-dp'), PENDING);
  if (!root.querySelector('#scan-dp svg')) clearLegend(root.querySelector('#scan-dp-legend'), true);
}

// ── comparison tables whose rows can be picked ───────────────
//
// A table has all its rows as soon as it is known which they are, and a row is made once and then
// kept: when its numbers come, its cells are rewritten in place. So the row under the pointer and
// the button with the keyboard focus stay the same elements while a comparison is calculated anew,
// the table keeps its height, and a row can be pressed at any time. Until a row has been
// calculated it is greyed ("stale") and says so in its last cell; the numbers it showed for the
// result before stay until then. What pressing a row does depends on what the row stands for (an
// angle, a plate), never on those numbers.
//
// The row is an ordinary table row, so that its cells are read with their column headings. What
// can be operated is a button in its first cell; a click anywhere in the row does the same.

// what the last cell of a row says: why the row does not meet the case, or else one of these
const LIMIT = { thermal: '면적 부족', 'pressure-drop': '압력강하 초과', convergence: '수렴 안 됨', pinch: '온도 조건 불가', pressure: '압력 범위 밖', range: '물성 범위 밖', spec: '조건 불가' };
const VERDICT = { possible: '가능', fewestPlates: '최소 판 수', smallestArea: '최소 면적', met: '충족', none: '불가' };

/**
 * Everything the last cell of a comparison row can say. The column keeps room for the widest of
 * them (the stylesheet lays them out, unseen, in its heading cell), so that a table is as wide
 * while its rows wait ("계산 중") as when they are calculated. Otherwise, in a window where the
 * table just fits its card, a horizontal scrollbar comes and goes at every calculation, and where
 * scrollbars take room the card grows and shrinks with it.
 */
export const VERDICTS = [PENDING, ...Object.values(VERDICT), ...Object.values(LIMIT)];

/**
 * Those of them that can mark the best row of a table. Only these are ever set in bold, and the
 * column keeps room for them in bold as well: bold text is not as wide as plain text, and in some
 * fonts it is the narrower of the two.
 */
export const BEST = [VERDICT.fewestPlates, VERDICT.smallestArea];

const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

function pickRow(key, columns) {
  const tr = el('tr', 'clickable');
  tr.dataset.key = key;
  const th = el('th');
  th.scope = 'row';
  const button = el('button', 'rowpick');
  button.type = 'button';
  th.append(button);
  tr.append(th);
  for (let i = 0; i < columns - 2; i++) tr.append(el('td'));
  const verdict = el('td', 'text');
  verdict.append(el('span', 'tag'));
  tr.append(verdict);
  // Enter or Space on the button is a click on it, which arrives here as well
  tr.addEventListener('click', () => tr._pick?.());
  // a key that is held down applies the row once, not over and over
  button.addEventListener('keydown', (e) => {
    if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
  });
  return tr;
}

/** Marks a row as the one of the case on screen, or takes the mark away. */
function markCurrent(tr, current) {
  tr.classList.toggle('current', current);
  const th = tr.firstElementChild;
  if (current && !tr._mark) {
    tr._mark = [document.createTextNode(' '), el('span', 'tag', '현재')];
    th.append(...tr._mark);
  } else if (!current && tr._mark) {
    for (const node of tr._mark) node.remove();
    tr._mark = null;
  }
}

/** What a row stands for: the text and the accessible name of its button, and what pressing it does. */
function nameRow(tr, item) {
  const button = tr.firstElementChild.firstElementChild;
  setText(button, item.name);
  if (button.getAttribute('aria-label') !== item.action) button.setAttribute('aria-label', item.action);
  tr._pick = item.pick;
}

/** The numbers of a row that has been calculated. */
function fillRow(tr, row) {
  tr.classList.remove('stale');
  tr.classList.toggle('dim', !!row.dim);
  row.cells.forEach((text, i) => setText(tr.children[i + 1], text));
  const verdict = tr.lastElementChild.firstElementChild;
  setText(verdict, row.verdict);
  verdict.classList.toggle('best', !!row.best && BEST.includes(row.verdict));
}

/** A row that is not calculated yet: its last cell says so, and the numbers it showed before stay, greyed. */
function waitRow(tr) {
  tr.classList.add('stale');
  const verdict = tr.lastElementChild.firstElementChild;
  setText(verdict, PENDING);
  verdict.classList.remove('best');
}

/**
 * A comparison table whose rows apply what they stand for.
 * items: every row of the table, in order: { key, name, action (the accessible name of its button),
 *        pick(), row: null while it is not calculated yet, else { dim, cells: string[], verdict, best } }
 * currentKey: the row of the case on screen
 * The table has all its rows from the start and keeps the elements of the rows it had, so that
 * nothing moves while the numbers come in and a row can be pressed at any time.
 */
function pickTable(table, head, items, currentKey) {
  const columns = head.join('\u0001');
  if (table._columns !== columns) {
    // other columns: another table
    const hr = el('tr');
    for (const t of head) {
      const th = el('th', null, t);
      th.scope = 'col';
      hr.append(th);
    }
    // the last column holds words, and its heading stands over them as the headings of numbers
    // stand over theirs; it keeps room for the widest thing a row can say there (see VERDICTS, BEST)
    hr.lastElementChild.className = 'text';
    hr.lastElementChild.dataset.room = VERDICTS.join('\n');
    hr.lastElementChild.dataset.best = BEST.join('\n');
    const thead = el('thead');
    thead.append(hr);
    table.replaceChildren(thead, el('tbody'));
    table._columns = columns;
  }
  const tbody = table.tBodies[0];
  const keys = new Set(items.map((item) => item.key));
  const kept = new Map();
  for (const tr of [...tbody.rows]) {
    const key = tr.dataset.key;
    if (key !== undefined && keys.has(key) && !kept.has(key)) kept.set(key, tr);
    else tr.remove(); // a row the table no longer has
  }
  let at = tbody.firstElementChild;
  let waiting = 0;
  for (const item of items) {
    const tr = kept.get(item.key) ?? pickRow(item.key, head.length);
    nameRow(tr, item);
    if (item.row) fillRow(tr, item.row);
    else {
      waitRow(tr);
      waiting++;
    }
    markCurrent(tr, item.key === currentKey);
    if (tr === at) at = at.nextElementSibling;
    else tbody.insertBefore(tr, at);
  }
  if (waiting) table.setAttribute('aria-busy', 'true');
  else table.removeAttribute('aria-busy');
}

/** A comparison could not be finished: the rows that were still waiting for their numbers go. */
function endTable(table) {
  for (const tr of table.querySelectorAll('tr.stale')) tr.remove();
  table.removeAttribute('aria-busy');
}

const COMPARE_FAILED = '판형 비교를 끝까지 계산하지 못했습니다. 아래 표에는 계산된 판형만 있습니다.';

/**
 * Plate comparison table. rows are the plates calculated so far; ids names every plate of the
 * table, in order. best is the row to mark, known once all are there. onPick(id) applies a plate.
 */
export function renderCompare(root, rows, best, currentId, ids, onPick, failed = false) {
  // a comparison that broke off says so: the table then holds only the plates that were calculated
  const note = root.querySelector('#compare-note');
  note.hidden = !failed;
  setText(note, failed ? COMPARE_FAILED : '');
  const done = new Map(rows.map((r) => [r.plate.id, r]));
  pickTable(
    root.querySelector('#compare-table'),
    ['판형', '판 수', '전열면적 m²', '여유율 %', '고온측 kPa', '저온측 kPa', 'U W/m²K', '판정'],
    ids.map((id) => {
      const r = done.get(id);
      return {
        key: id,
        name: id,
        action: `${id} 판형 적용`,
        pick: () => onPick(id),
        row: r && {
          dim: !r.found,
          cells: r.feasible ? [String(r.N), fx(r.area, 2), signed(r.margin * 100, 1), fx(r.dpHot / 1000, 1), fx(r.dpCold / 1000, 1), fx(r.U, 0)] : Array(6).fill('–'),
          verdict: r.found ? (best && r === best ? VERDICT.smallestArea : VERDICT.possible) : (LIMIT[r.limiting] ?? VERDICT.none),
          best: !!(r.found && best && r === best),
        },
      };
    }),
    currentId,
  );
}

// ── chevron-angle comparison ─────────────────────────────────

// The widest step between two angles of the comparison: a range is not named across a wider gap.
const ANGLE_STEP = Math.max(...ANGLE_SWEEP.slice(1).map((b, i) => b - ANGLE_SWEEP[i]));

/**
 * The angles of `subset`, named in the order of `rows`. Three or more neighbours are named as a
 * range, but only where no angle between them was left out and none lies further from the next
 * than the angles of the comparison do: an angle typed in far outside them is named by itself.
 */
function nameAngles(rows, subset) {
  const parts = [];
  let run = [];
  const flush = () => {
    if (run.length >= 3) parts.push(`${angleName(run[0].beta)}~${angleName(run[run.length - 1].beta)}`);
    else parts.push(...run.map((r) => angleName(r.beta)));
    run = [];
  };
  for (const r of rows) {
    if (!subset.includes(r)) {
      flush();
      continue;
    }
    if (run.length && r.beta - run[run.length - 1].beta > ANGLE_STEP + 1e-9) flush();
    run.push(r);
  }
  flush();
  return parts.join(', ');
}

/** What the angle comparison of a case found, in one or two sentences. rows: angleRow() of every angle compared. */
export function angleFinding(c, rows) {
  const cur = rows.find((r) => r.beta === c.beta);
  const ok = rows.filter((r) => r.found);
  if (c.mode === 'rating') {
    if (!ok.length) return `${c.N}매로는 비교한 각 가운데 요구 조건을 만족하는 것이 없습니다.`;
    if (ok.length === rows.length) return `${c.N}매로 비교한 모든 각이 요구 조건을 만족합니다.`;
    const own = !cur || cur.found ? '' : cur.limiting === 'convergence' ? ` 현재 각 ${angleName(cur.beta)}는 반복 계산이 수렴하지 않아 판정하지 못했습니다.` : ` 현재 각 ${angleName(cur.beta)}는 만족하지 못합니다.`;
    return `${c.N}매로 요구 조건을 만족하는 각은 ${nameAngles(rows, ok)}입니다.${own}`;
  }
  if (!ok.length) return '비교한 각 가운데 요구 조건을 만족하는 것이 없습니다.';
  const best = fewestPlates(rows);
  const n = best[0].N;
  const names = nameAngles(rows, best);
  if (!cur?.found) return `현재 각${cur ? ` ${angleName(cur.beta)}` : ''}로는 요구 조건을 만족하지 못하지만 ${names}로는 ${n}매로 만족합니다.`;
  if (!best.includes(cur)) return `판 수가 가장 적은 각은 ${names}(${n}매)입니다. 현재 각 ${angleName(cur.beta)}(${cur.N}매)보다 ${cur.N - n}매 적습니다.`;
  if (best.length === rows.length) return `비교한 모든 각에서 판 수가 ${n}매로 같습니다.`;
  if (best.length === 1) return `현재 각 ${angleName(cur.beta)}에서 판 수가 가장 적습니다(${n}매).`;
  return `판 수가 가장 적은 각은 현재 각 ${angleName(cur.beta)}를 포함한 ${names}입니다(${n}매).`;
}

/**
 * The two charts over the chevron angle: plate count (design) or area margin (rating), and the two
 * pressure drops. Pure data, like scanSpecs(); `legendHost` of the second chart is added by renderAngles().
 * A design case plots the angles that have a solution, a rating case every angle that can be calculated.
 */
export function angleSpecs(c, rows) {
  const design = c.mode !== 'rating';
  const xs = rows.map((r) => r.beta);
  const plotted = (r) => (design ? r.found : r.feasible);
  const cur = rows.find((r) => r.beta === c.beta && plotted(r));
  const tooltip = (i) => {
    const r = rows[i];
    if (!r.feasible) return { title: angleName(r.beta), rows: [{ value: '계산 불가', name: LIMIT[r.limiting] ?? '조건 불가' }] };
    const list = [
      { value: `${signed(r.margin * 100, 1)} %`, name: '여유율', color: design ? undefined : AUX },
      { value: `${fx(r.dpHot / 1000, 1)} kPa`, name: '고온측 압력강하', color: HOT },
      { value: `${fx(r.dpCold / 1000, 1)} kPa`, name: '저온측 압력강하', color: COLD },
      { value: `${fx(r.U, 0)} W/m²K`, name: 'U' },
    ];
    if (design) list.unshift({ value: `${r.N}매`, name: r.found ? '필요 판 수' : '최대 판 수', color: r.found ? AUX : undefined });
    if (!r.found) list.push({ value: LIMIT[r.limiting] ?? '미충족', name: '판정' });
    return { title: `${angleName(r.beta)} · 전열면적 ${fx(r.area, 2)} m²`, rows: list };
  };
  const x = { label: '쉐브론 각 β (°)', format: (v) => String(v) };
  // the reference lines are named at the end away from the angle of the case, whose points are marked
  const refSide = cur && cur.beta > (xs[0] + xs[xs.length - 1]) / 2 ? 'left' : 'right';
  const main = design
    ? {
        label: '쉐브론 각에 따른 필요 판 수',
        height: 230,
        xs,
        x,
        y: { format: (v) => fx(v, 0), whole: true },
        series: [{ name: '필요 판 수', color: AUX, points: rows.map((r) => (plotted(r) ? [r.beta, r.N] : null)) }],
        marks: cur ? [{ x: cur.beta, y: cur.N, label: `현재 ${cur.N}매`, color: AUX }] : [],
        tooltip,
        empty: '비교한 각 가운데 요구 조건을 만족하는 것이 없습니다.',
      }
    : {
        label: '쉐브론 각에 따른 전열면적 여유율',
        height: 230,
        xs,
        x,
        y: { format: (v) => fx(v, 0) },
        series: [{ name: '여유율', color: AUX, points: rows.map((r) => (plotted(r) ? [r.beta, r.margin * 100] : null)) }],
        hRefs: [{ y: c.margin * 100, label: `요구 여유율 ${fx(c.margin * 100, 0)} %` }],
        refSide,
        marks: cur ? [{ x: cur.beta, y: cur.margin * 100, label: '현재', color: AUX }] : [],
        tooltip,
        empty: '비교한 각 가운데 계산할 수 있는 것이 없습니다.',
      };
  const dp = {
    label: '쉐브론 각에 따른 양측 압력강하',
    height: 230,
    xs,
    x,
    y: { format: (v) => fx(v, 0), include: [0], floor: 0 },
    series: [
      { name: '고온측', color: HOT, points: rows.map((r) => (plotted(r) ? [r.beta, r.dpHot / 1000] : null)) },
      { name: '저온측', color: COLD, points: rows.map((r) => (plotted(r) ? [r.beta, r.dpCold / 1000] : null)) },
    ],
    legend: [
      { name: '고온측', color: HOT },
      { name: '저온측', color: COLD },
    ],
    hRefs: dpRefs(c),
    refSide,
    marks: cur
      ? [
          { x: cur.beta, y: cur.dpHot / 1000, color: HOT },
          { x: cur.beta, y: cur.dpCold / 1000, color: COLD },
        ]
      : [],
    tooltip,
    empty: main.empty,
  };
  return { main, dp };
}

const ANGLE_HINT =
  '각이 클수록(H 쪽) 열전달과 압력강하가 함께 커집니다. 판 수가 같으면 대체로 각이 작은 쪽이 압력강하가 작고, 큰 쪽이 여유율이 큽니다. ' +
  'M 47.5°는 H판과 L판을 번갈아 겹친 혼합 채널을 두 각의 평균으로 계산한 값입니다.';
const ANGLE_HINT_CONDENSER =
  ' 응축 구간의 열전달식(Longo)에는 쉐브론 각이 들어 있지 않습니다. 그래서 응축기에서 각에 따라 달라지는 것은 2차 유체측 열전달과 양측 압력강하, ' +
  '그리고 냉매측 가운데 과열 증기 구간과 과냉 액 구간(단상식)입니다. 보통 열량의 대부분을 차지하는 응축 구간의 냉매측 열전달은 그대로입니다(혼합냉매는 보정 때문에 조금 달라집니다). ' +
  '실제로는 각이 클수록 응축 열전달도 좋아지는 경향이 보고되어 있으므로, 여기서는 작은 각이 실제보다 유리하게 나올 수 있습니다.';

/** A sentence in place of the finding and the two charts of the angle comparison. */
function angleMessage(root, text) {
  const note = root.querySelector('#angle-note');
  note.textContent = '';
  note.style.minHeight = '';
  note.classList.remove('pending');
  chartMessage(root.querySelector('#angle-main'), text);
  chartMessage(root.querySelector('#angle-dp'), text);
  clearLegend(root.querySelector('#angle-dp-legend'));
}

/** The comparison is being calculated anew: the finding and the charts of the result before stay, greyed. */
function anglePending(root) {
  root.querySelector('#angle-note').classList.add('pending');
  chartPending(root.querySelector('#angle-main'), PENDING);
  chartPending(root.querySelector('#angle-dp'), PENDING);
  if (!root.querySelector('#angle-dp svg')) clearLegend(root.querySelector('#angle-dp-legend'), true);
}

/**
 * The comparison is being calculated for the other kind of case (a design plots plate counts, a
 * rating margins): what the result before said does not belong here, so the finding and the
 * charts are emptied, but they keep the room they took, so that the card does not shrink and grow again.
 */
function angleBlank(root) {
  const note = root.querySelector('#angle-note');
  const height = note.getBoundingClientRect().height;
  note.style.minHeight = height > 0 ? `${height}px` : '';
  note.textContent = '';
  note.classList.remove('pending');
  chartMessage(root.querySelector('#angle-main'), PENDING, true);
  chartMessage(root.querySelector('#angle-dp'), PENDING, true);
  clearLegend(root.querySelector('#angle-dp-legend'), true);
}

/** The comparison could not be finished: say so, and take away what was still waiting for its numbers. */
export function angleFailed(root) {
  endTable(root.querySelector('#angle-table'));
  angleMessage(root, '쉐브론 각 비교를 계산하지 못했습니다.');
}

/** The key of the row of an angle. */
export const angleKey = (beta) => String(beta);

/**
 * The table of an angle comparison as text: { head: [..], rows: [{ key, name, current, dim, cells, verdict, best }] }.
 * While angles are still being calculated (pending > 0) no row is marked as the one with the fewest plates.
 */
export function angleTable(c, rows, pending = 0) {
  const design = c.mode !== 'rating';
  const best = design && !pending ? fewestPlates(rows) : [];
  return {
    head: design ? ['쉐브론 각', '판 수', '전열면적 m²', '여유율 %', '고온측 kPa', '저온측 kPa', 'U W/m²K', '판정'] : ['쉐브론 각', '여유율 %', '고온측 kPa', '저온측 kPa', 'U W/m²K', '판정'],
    rows: rows.map((r) => {
      const values = r.feasible ? [signed(r.margin * 100, 1), fx(r.dpHot / 1000, 1), fx(r.dpCold / 1000, 1), fx(r.U, 0)] : Array(4).fill('–');
      return {
        key: angleKey(r.beta),
        name: angleName(r.beta),
        current: r.beta === c.beta,
        dim: !r.found,
        cells: design ? [...(r.feasible ? [String(r.N), fx(r.area, 2)] : ['–', '–']), ...values] : values,
        verdict: r.found ? (!design ? VERDICT.met : best.includes(r) ? VERDICT.fewestPlates : VERDICT.possible) : (LIMIT[r.limiting] ?? VERDICT.none),
        best: best.includes(r),
      };
    }),
  };
}

/** The line under the heading of the angle comparison. */
export const angleSub = (c) =>
  c.mode !== 'rating' ? '같은 조건과 판형에서 쉐브론 각만 바꿔 설계한 결과. 점은 현재 각입니다.' : `같은 조건과 판 수(${c.N}매)에서 쉐브론 각만 바꿔 계산한 결과. 점은 현재 각입니다.`;

/**
 * Chevron-angle comparison of a design or rating case. rows are the angles calculated so far;
 * angles names every angle of the comparison. The finding and the two charts follow once all are
 * there; until then those of the result before stay, greyed, unless they showed another quantity.
 * onPick(beta) applies an angle.
 */
export function renderAngles(root, c, rows, angles, onPick) {
  const pending = angles.length - rows.length;
  root.querySelector('#angle-sub-text').textContent = angleSub(c);
  root.querySelector('#angle-main-cap').textContent = c.mode !== 'rating' ? '필요 판 수 (매)' : '전열면적 여유율 (%)';
  root.querySelector('#angle-hint').textContent = ANGLE_HINT + (c.duty === 'condenser' ? ANGLE_HINT_CONDENSER : '');
  const table = angleTable(c, rows, pending);
  const done = new Map(table.rows.map((t) => [t.key, t]));
  pickTable(
    root.querySelector('#angle-table'),
    table.head,
    angles.map((beta) => {
      const name = angleName(beta);
      return { key: angleKey(beta), name, action: `쉐브론 각 ${name} 적용`, pick: () => onPick(beta), row: done.get(angleKey(beta)) ?? null };
    }),
    angleKey(c.beta),
  );
  // a design plots plate counts, a rating margins: the drawing of the one says nothing in the other
  const card = root.querySelector('#angle-card');
  const sameKind = card._kind === c.mode;
  card._kind = c.mode;
  if (pending > 0) {
    if (sameKind) anglePending(root);
    else angleBlank(root);
    return;
  }
  const note = root.querySelector('#angle-note');
  note.textContent = angleFinding(c, rows);
  note.style.minHeight = '';
  note.classList.remove('pending');
  const spec = angleSpecs(c, rows);
  lineChart(root.querySelector('#angle-main'), spec.main);
  const legend = root.querySelector('#angle-dp-legend');
  lineChart(root.querySelector('#angle-dp'), { ...spec.dp, legendHost: legend });
  releaseLegend(legend);
}

// ── plain-text report ────────────────────────────────────────

/** Tab-separated text of the results, for the clipboard. */
export function textReport(vm) {
  const L = [];
  L.push(`${PROGRAM} v${VERSION} (예비 설계)`);
  for (const [k, v] of vm.title) L.push(`${k}\t${v}`);
  L.push('');
  L.push(`${vm.hero.label}\t${vm.hero.value}${vm.hero.unit ? ' ' + vm.hero.unit : ''}`);
  L.push(`판정\t${vm.status.text}`);
  L.push(vm.hero.sub);
  if (vm.feasible) {
    L.push('', '[요약]');
    for (const t of vm.tiles) L.push(`${t.label}\t${t.value} ${t.unit}\t${t.sub ?? ''}`);
    L.push('', '[유체별 결과]', '항목\t고온측\t저온측\t단위');
    for (const r of vm.streams) L.push(r.group ? `[${r.group}]` : `${r.sub ? '  ' : ''}${r.label}\t${r.values[0]}\t${r.values[1]}\t${r.unit}`);
    L.push('', '[구간별 열전달]', '고온측\t저온측\t열량 kW\t열량 %\t면적 m²\t면적 %\tU W/m²K\t평균온도차 K\th 고온측\th 저온측');
    for (const z of vm.zones) {
      L.push([z.hot, z.cold, fx(z.Q / 1000, 2), fx(z.Qf * 100, 1), fx(z.A, 3), fx(z.Af * 100, 1), fx(z.U, 0), fx(z.mtd, 2), fx(z.hHot, 0), fx(z.hCold, 0)].join('\t'));
    }
  }
  if (vm.notes.length) {
    L.push('', '[검토 의견]');
    for (const n of vm.notes) L.push(`${LEVEL[n.level]}\t${n.text}`);
  }
  L.push('', '[계산 기준]');
  for (const [k, v] of vm.basis) L.push(`${k}\t${v}`);
  L.push('', '공개 상관식으로 계산한 예비 설계값입니다. 제조사 선정 결과와 ±20~30 %, 2상 압력강하는 그 이상 차이 날 수 있습니다.');
  return L.join('\n').replace(/−/g, '-');
}
