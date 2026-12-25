// BPHE 설계 계산서 — page controller: state, form events, calculation runs.

import { loadBase } from './ui/data.js';
import { defaultState, restoreState, getPath, setPath, loadStored, store, plateStateFromRecord, CHEVRON_PRESETS } from './ui/state.js';
import { renderDynamic, fillPlateOptions, fillValues, readControl, updateHints, setSaturationHint, idOf } from './ui/form.js';
import { buildCase, liquidFrom } from './ui/case.js';
import { describe, renderResults, renderSummary, renderScan, scanMessage, renderCompare, textReport } from './ui/results.js';
import { renderSketch } from './ui/plateSketch.js';
import { solveCase, assess, scanCounts, ratePoint, designRow, bestRow } from './core/design.js';
import { CAPACITY_UNITS, FLOW_UNITS, flowToKgs, kgsToFlow, roundSig, fx } from './ui/units.js';

const form = document.getElementById('inputs');
const results = document.getElementById('results');
const banner = document.getElementById('banner');
const jump = document.getElementById('jump');
const toastEl = document.getElementById('toast');

let base = null;
let state = null;
let last = null; // { vm, c, out } of the latest successful calculation
let generation = 0;
let timer = 0;

const idle = () => new Promise((r) => setTimeout(r, 0));

// ── small UI helpers ─────────────────────────────────────────

let toastTimer = 0;
function toast(text) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 3200);
}

function showBanner(title, message) {
  banner.replaceChildren();
  banner.hidden = !title;
  if (!title) return;
  const strong = document.createElement('strong');
  strong.textContent = title;
  banner.append(strong, document.createTextNode(message));
}

function drawSketch() {
  const p = state.plate;
  renderSketch(document.getElementById('plate-sketch'), { W: p.W, Lp: p.Lp, Dport: p.Dport, pitch: p.pitch }, state.beta, state.duty, state.flow);
}

// ── calculation ──────────────────────────────────────────────

function schedule(delay = 220) {
  clearTimeout(timer);
  timer = setTimeout(recompute, delay);
}

async function recompute() {
  clearTimeout(timer);
  const gen = ++generation;
  store(state);
  updateHints(form, state, base);
  drawSketch();
  try {
    const c = await buildCase(state, base);
    if (gen !== generation) return;
    if (c.duty !== 'liquid') {
      const ref = c.duty === 'evaporator' ? c.cold : c.hot;
      let hint = '';
      try {
        hint = `포화압력 ${fx(ref.fluid.pDew(ref.Tsat) / 1e5, 2)} bar(a)`;
      } catch {
        /* out of the table range: the calculation below reports it */
      }
      setSaturationHint(form, state, hint);
    }
    const out = solveCase(c);
    const notes = assess(c, out);
    const vm = describe(c, out, notes);
    last = { vm, c, out };
    showBanner(null);
    results.classList.remove('stale');
    renderResults(results, c, out, vm);
    document.getElementById('jump-text').textContent = vm.jump;
    deferred(gen, c, out);
  } catch (e) {
    if (gen !== generation) return;
    const known = e instanceof RangeError || e?.name === 'SpecError' || e?.name === 'InfeasibleError';
    if (!known) console.error(e);
    const title = known ? '입력을 확인하세요. ' : '계산 중 오류가 났습니다. ';
    showBanner(title, e.message);
    document.getElementById('jump-text').textContent = '입력을 확인하세요';
    if (last) results.classList.add('stale');
    else {
      renderSummary(results, {
        hero: { label: '계산하지 못했습니다', value: '입력 확인', text: true, unit: '', sub: e.message },
        status: { state: 'critical', text: '계산 불가' },
        title: [],
      });
      for (const id of ['tiles', 'notes-card', 'tq-card', 'streams-card', 'zones-card', 'scan-card', 'compare-card', 'basis-card']) document.getElementById(id).hidden = true;
    }
  }
}

/** Plate-count scan and plate comparison: slower, so they run in slices after the main result. */
async function deferred(gen, c, out) {
  const scanCard = document.getElementById('scan-card');
  const cmpCard = document.getElementById('compare-card');
  const applies = c.mode !== 'performance' && !!out.prob;
  scanCard.hidden = !applies;
  cmpCard.hidden = !applies;
  if (!applies) return;
  document.getElementById('scan-sub').textContent =
    c.mode === 'design' ? '같은 조건에서 판 수만 바꾼 결과. 점은 선정된 판 수입니다.' : '같은 조건에서 판 수만 바꾼 결과. 점은 입력한 판 수입니다.';
  scanMessage(results, '계산 중');
  renderCompare(results, [], null, c.plate.id, base.plates.length, pickPlate);
  await idle();
  if (gen !== generation) return;

  const points = [];
  for (const N of scanCounts(c, out.N)) {
    points.push(ratePoint(c, out.prob, N));
    if (points.length % 5 === 0) {
      await idle();
      if (gen !== generation) return;
    }
  }
  renderScan(results, c, out, points);

  const rows = [];
  for (const plate of base.plates) {
    await idle();
    if (gen !== generation) return;
    rows.push(designRow(c, plate));
    renderCompare(results, rows, null, c.plate.id, base.plates.length - rows.length, pickPlate);
  }
  renderCompare(results, rows, bestRow(rows), c.plate.id, 0, pickPlate);
}

function pickPlate(row) {
  const rec = base.plateRecords.find((p) => p.id === row.plate.id);
  if (!rec) return;
  state.plate = plateStateFromRecord(rec);
  if (state.mode !== 'design' && row.N) state.N = row.N;
  fillValues(form, state);
  toast(`${rec.id} 판형을 적용했습니다.`);
  recompute();
}

// ── form events ──────────────────────────────────────────────

const isDiscrete = (el) => el.tagName === 'SELECT' || el.type === 'radio' || el.type === 'checkbox';

function markCustomPlate(el) {
  if (el.dataset.plateDim === undefined || state.plate.id === 'custom') return;
  state.plate.id = 'custom';
  document.getElementById('f-plate-id').value = 'custom';
}

function onInput(e) {
  const el = e.target;
  if (!el.dataset?.bind || isDiscrete(el)) return;
  setPath(state, el.dataset.bind, readControl(el));
  markCustomPlate(el);
  schedule();
}

function convertUnit(el, path) {
  const from = getPath(state, path);
  const to = el.value;
  const vPath = el.dataset.unitFor;
  const v = getPath(state, vPath);
  if (v == null || from === to) return;
  let next = v;
  if (el.dataset.unitKind === 'capacity') next = (v * CAPACITY_UNITS[from].toW) / CAPACITY_UNITS[to].toW;
  else {
    let rho = 1000;
    if (FLOW_UNITS[from].kind !== FLOW_UNITS[to].kind) {
      try {
        const block = getPath(state, vPath.slice(0, vPath.lastIndexOf('.')));
        rho = liquidFrom(block, base.secondary).props(block.Tin + 273.15).rho;
      } catch {
        /* keep water density */
      }
    }
    next = kgsToFlow(flowToKgs(v, from, rho), to, rho);
  }
  next = roundSig(next, 6); // enough digits that changing the unit does not change the result
  setPath(state, vPath, next);
  const input = document.getElementById(idOf(vPath));
  if (input) input.value = next;
}

function onChange(e) {
  const el = e.target;
  const path = el.dataset?.bind;
  if (!path || !isDiscrete(el)) return;
  if (el.type === 'radio' && !el.checked) return;
  const value = readControl(el);
  if (el.dataset.unitFor) convertUnit(el, path);

  if (path === 'plate.id') {
    const rec = base.plateRecords.find((p) => p.id === value);
    if (rec) state.plate = plateStateFromRecord(rec);
    else state.plate.id = 'custom';
  } else if (path === 'betaSel') {
    state.betaSel = value;
    if (value in CHEVRON_PRESETS) state.beta = CHEVRON_PRESETS[value];
  } else setPath(state, path, value);

  if (el.dataset.structural !== undefined) renderDynamic(form, state, base);
  recompute();
}

// ── export ───────────────────────────────────────────────────

async function copyReport() {
  if (!last) return toast('복사할 결과가 아직 없습니다.');
  const text = textReport(last.vm);
  try {
    await navigator.clipboard.writeText(text);
    toast('결과를 복사했습니다. 엑셀이나 문서에 붙여 넣으세요.');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-999px;top:0';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    toast(ok ? '결과를 복사했습니다.' : '복사하지 못했습니다. 브라우저가 클립보드 사용을 막았습니다.');
  }
}

function collectCss() {
  let out = '';
  for (const sheet of document.styleSheets) {
    try {
      for (const rule of sheet.cssRules) out += rule.cssText + '\n';
    } catch {
      /* cross-origin sheet (web fonts): the report falls back to system fonts */
    }
  }
  return out;
}

/** The results panel as a self-contained HTML file that prints well. */
function reportHtml() {
  const clone = results.cloneNode(true);
  clone.classList.remove('stale');
  clone.querySelectorAll('.tooltip, #banner, [hidden]').forEach((n) => n.remove());
  clone.querySelectorAll('[tabindex]').forEach((n) => n.removeAttribute('tabindex'));
  clone.querySelectorAll('tr.clickable').forEach((n) => n.classList.remove('clickable'));
  clone.querySelectorAll('details').forEach((d) => {
    d.open = d.id === 'method' || d.id === 'basis-card';
  });
  const pick = clone.querySelector('#compare-card .card-sub');
  if (pick) pick.textContent = '같은 조건을 판형 라이브러리 전체에 설계해 본 결과.';
  const date = last?.vm.title.find(([k]) => k === '계산일')?.[1] ?? '';
  const css = collectCss().replace(/<\/style/gi, '<\\/style');
  return `<!DOCTYPE html>
<html lang="ko" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BPHE 설계 계산서 ${date}</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&amp;family=IBM+Plex+Sans+KR:wght@400;500;600;700&amp;display=swap">
<style>
${css}
.layout { display: block; max-width: 1040px; }
.results { gap: 14px; }
</style>
</head>
<body>
<header class="topbar"><div class="brand"><div class="brand-text"><h1>BPHE 설계 계산서</h1><p>브레이징 판형 열교환기 예비 선정 · ${date}</p></div></div></header>
<main class="layout">
${clone.outerHTML}
</main>
</body>
</html>
`;
}

const SAVE_ERRORS = {
  host_unavailable: '이 앱에서는 파일을 저장할 수 없습니다. 브라우저나 컴퓨터에서 열어 저장하세요.',
  rate_limited: '저장 요청이 겹쳤습니다. 잠시 뒤 다시 누르세요.',
  too_large: '파일이 너무 커서 저장하지 못했습니다.',
};

async function initSave() {
  const btn = document.getElementById('btn-save');
  // ASCII only: some browsers and locales drop a non-ASCII suggested file name
  const name = () => `BPHE-design-sheet-${(last?.vm.title.find(([k]) => k === '계산일')?.[1] ?? '').replace(/-/g, '')}.html`;
  if (window.claude?.use) {
    const downloads = await window.claude.use('downloads');
    if (!downloads) return;
    btn.hidden = false;
    btn.addEventListener('click', async () => {
      if (!last) return toast('저장할 결과가 아직 없습니다.');
      try {
        await downloads.save({ filename: name(), data: reportHtml() });
        toast('계산서를 저장했습니다.');
      } catch (err) {
        if (err?.code === 'declined') return;
        toast(SAVE_ERRORS[err?.code] ?? '계산서를 저장하지 못했습니다.');
      }
    });
  } else {
    // opened outside Claude (local server or the single-file build): an ordinary download
    btn.hidden = false;
    btn.addEventListener('click', () => {
      if (!last) return toast('저장할 결과가 아직 없습니다.');
      const url = URL.createObjectURL(new Blob([reportHtml()], { type: 'text/html' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = name();
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
  }
}

// ── boot ─────────────────────────────────────────────────────

function wire() {
  form.addEventListener('submit', (e) => e.preventDefault());
  form.addEventListener('input', onInput);
  form.addEventListener('change', onChange);

  document.getElementById('btn-copy').addEventListener('click', copyReport);

  const reset = document.getElementById('btn-reset');
  let armed = 0;
  reset.addEventListener('click', () => {
    if (!armed) {
      reset.textContent = '한 번 더 누르면 되돌립니다';
      armed = setTimeout(() => {
        armed = 0;
        reset.textContent = '예제값으로 되돌리기';
      }, 3500);
      return;
    }
    clearTimeout(armed);
    armed = 0;
    reset.textContent = '예제값으로 되돌리기';
    state = defaultState(base.plateRecords);
    renderDynamic(form, state, base);
    toast('예제값으로 되돌렸습니다.');
    recompute();
  });

  jump.addEventListener('click', () => results.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  if (typeof IntersectionObserver !== 'undefined') {
    new IntersectionObserver(
      ([entry]) => {
        jump.hidden = entry.isIntersecting;
      },
      { rootMargin: '0px 0px -30% 0px' },
    ).observe(document.getElementById('summary'));
  }
}

async function start(saved) {
  try {
    base = await loadBase();
  } catch (e) {
    console.error(e);
    showBanner('물성 데이터를 불러오지 못했습니다. ', `${e.message} 페이지를 새로 고쳐 보세요.`);
    document.getElementById('hero-sub').textContent = '데이터 파일(data 폴더)을 읽지 못했습니다.';
    return;
  }
  const hot = saved && typeof saved === 'object' && saved.v ? saved : null;
  state = restoreState(hot ?? loadStored(), base.plateRecords);
  fillPlateOptions(document.getElementById('f-plate-id'), base);
  renderDynamic(form, state, base);
  wire();
  initSave();
  await recompute();
}

// keep what was typed across a republish of the page
window.claude?.hot?.snapshot?.(() => state ?? {});
if (window.claude?.hot?.ready) window.claude.hot.ready(start);
else start(window.claude?.hot?.data ?? {});
