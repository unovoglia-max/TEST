// BPHE 설계 계산서 — page controller: state, form events, calculation runs.

import { loadBase } from './ui/data.js';
import { defaultState, restoreState, knownOptions, getPath, setPath, loadStored, store, plateStateFromRecord, CHEVRON_PRESETS } from './ui/state.js';
import { renderDynamic, fillPlateOptions, fillValues, readControl, updateHints, setSaturationHint, showCustomAngle, idOf } from './ui/form.js';
import { buildCase, liquidFrom, plateDims } from './ui/case.js';
import { describe, renderResults, renderSummary, renderScan, scanMessage, scanPending, renderCompare, renderAngles, angleFailed, angleName, textReport } from './ui/results.js';
import { renderSketch } from './ui/plateSketch.js';
import { solveCase, assess, scanCounts, ratePoint, designRow, bestRow, angleRow, sweepAngles } from './core/design.js';
import { CAPACITY_UNITS, FLOW_UNITS, flowToKgs, kgsToFlow, convertKept, fx } from './ui/units.js';
import { VERSION } from './ui/version.js';

// the page's own start-up check (index.html) looks for this
window.__bpheStarted = true;

const form = document.getElementById('inputs');
const results = document.getElementById('results');
const banner = document.getElementById('banner');
const jump = document.getElementById('jump');
const toastEl = document.getElementById('toast');

let base = null;
let state = null;
let last = null; // { vm, c, out } of the latest successful calculation
let stale = false; // the inputs on screen were refused: the result shown belongs to earlier inputs
let extra = null; // { steps } unfinished plate-count scan and comparisons (chevron angles, plates) of the result shown
let generation = 0;
let timer = 0;

const idle = () =>
  new Promise((r) => {
    setTimeout(r, 0);
  });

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
  const host = document.getElementById('plate-sketch');
  const p = state.plate;
  try {
    plateDims(p);
  } catch {
    host.replaceChildren(); // a dimension is missing or outside its range: nothing to draw to scale
    return;
  }
  renderSketch(host, { W: p.W, Lp: p.Lp, Dport: p.Dport, pitch: p.pitch }, state.beta, state.duty, state.flow);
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
    stale = false;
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
    stale = true;
    if (last) {
      results.classList.add('stale');
      // the earlier result stays on screen, greyed: let its interrupted scan and comparison finish
      runExtras(gen);
    } else {
      renderSummary(results, {
        hero: { label: '계산하지 못했습니다', value: '입력 확인', text: true, unit: '', sub: e.message },
        status: { state: 'critical', text: '계산 불가' },
        title: [],
      });
      for (const id of ['tiles', 'notes-card', 'tq-card', 'streams-card', 'zones-card', 'scan-card', 'angle-card', 'compare-card', 'basis-card']) document.getElementById(id).hidden = true;
    }
  }
}

/**
 * Plate-count scan, chevron-angle comparison and plate comparison of a result, in slices: each
 * `yield` is a point where the work may pause (to keep the page responsive) or be dropped (the
 * inputs changed).
 */
function* extraSteps(c, out) {
  // No part may leave its card saying "계산 중" for good, whatever goes wrong inside.
  try {
    const points = [];
    for (const N of scanCounts(c, out.N)) {
      points.push(ratePoint(c, out.prob, N));
      if (points.length % 5 === 0) yield;
    }
    renderScan(results, c, out, points);
  } catch (e) {
    console.error(e);
    scanMessage(results, '판 수에 따른 변화를 계산하지 못했습니다.');
  }

  const angles = sweepAngles(c.beta);
  const angleRows = [];
  try {
    for (const beta of angles) {
      yield;
      angleRows.push(angleRow(c, beta, out.prob));
      renderAngles(results, c, angleRows, angles, pickAngle);
    }
  } catch (e) {
    console.error(e);
    angleFailed(results);
  }

  const ids = base.plates.map((p) => p.id);
  const rows = [];
  let brokeOff = false;
  try {
    for (const plate of base.plates) {
      yield;
      rows.push(designRow(c, plate));
      renderCompare(results, rows, null, c.plate.id, ids, pickPlate);
    }
  } catch (e) {
    console.error(e);
    brokeOff = true;
  }
  // the finished table: the rows that were calculated, with the best of them marked
  renderCompare(
    results,
    rows,
    bestRow(rows),
    c.plate.id,
    rows.map((r) => r.plate.id),
    pickPlate,
    brokeOff,
  );
}

/** Runs the unfinished scan and comparisons in the background for as long as `gen` is the latest calculation. */
async function runExtras(gen) {
  const mine = extra;
  if (!mine) return;
  for (;;) {
    await idle();
    if (gen !== generation || extra !== mine) return;
    if (mine.steps.next().done) break;
  }
  if (extra === mine) extra = null;
}

/** Finishes the scan and comparisons at once: a saved sheet must not say "계산 중". */
function finishExtras() {
  if (!extra) return;
  const { steps } = extra;
  extra = null;
  while (!steps.next().done);
}

/** Starts the slower parts of a new result: the plate-count scan, the chevron-angle comparison and the plate comparison. */
function deferred(gen, c, out) {
  const applies = c.mode !== 'performance' && !!out.prob;
  for (const id of ['scan-card', 'angle-card', 'compare-card']) document.getElementById(id).hidden = !applies;
  extra = null;
  if (!applies) return;
  document.getElementById('scan-sub').textContent =
    c.mode === 'design' ? '같은 조건에서 판 수만 바꾼 결과. 점은 선정된 판 수입니다.' : '같은 조건에서 판 수만 바꾼 결과. 점은 입력한 판 수입니다.';
  // what the cards showed for the result before stays, greyed, until its place is taken
  scanPending(results);
  renderAngles(results, c, [], sweepAngles(c.beta), pickAngle);
  renderCompare(
    results,
    [],
    null,
    c.plate.id,
    base.plates.map((p) => p.id),
    pickPlate,
  );
  extra = { steps: extraSteps(c, out) };
  runExtras(gen);
}

// A row of a comparison applies what it shows. A row that changes nothing (it is applied already:
// a second click) says so and starts no calculation.

/**
 * The plate count a plate needs for the result on screen. A rating takes it over together with the
 * plate. It is calculated when the row is pressed: the row itself may still be waiting for its numbers.
 */
function plateCountFor(id) {
  const plate = base.plates.find((p) => p.id === id);
  if (!last || !plate) return null;
  try {
    return designRow(last.c, plate).N;
  } catch (e) {
    console.error(e);
    return null;
  }
}

function pickPlate(id) {
  const rec = base.plateRecords.find((p) => p.id === id);
  if (!rec) return;
  const before = JSON.stringify(state);
  state.plate = plateStateFromRecord(rec);
  if (state.mode !== 'design') {
    const N = plateCountFor(id);
    if (N) state.N = N;
  }
  if (JSON.stringify(state) === before) {
    toast(`${rec.id} 판형은 이미 적용되어 있습니다.`);
    return;
  }
  fillValues(form, state);
  toast(`${rec.id} 판형을 적용했습니다.`);
  recompute();
}

function pickAngle(beta) {
  const before = JSON.stringify(state);
  state.betaSel = Object.keys(CHEVRON_PRESETS).find((k) => CHEVRON_PRESETS[k] === beta) ?? 'custom';
  state.beta = beta;
  if (JSON.stringify(state) === before) {
    toast(`쉐브론 각 ${angleName(beta)}는 이미 적용되어 있습니다.`);
    return;
  }
  showCustomAngle(form, state);
  fillValues(form, state);
  toast(`쉐브론 각 ${angleName(beta)}를 적용했습니다.`);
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

/** The unrounded values behind converted numbers (see convertKept), by field path. */
const keptValues = new Map();

function convertUnit(el, path) {
  const from = getPath(state, path);
  const to = el.value;
  const vPath = el.dataset.unitFor;
  const v = getPath(state, vPath);
  if (v == null || from === to) return;
  let convert;
  if (el.dataset.unitKind === 'capacity') convert = (x) => (x * CAPACITY_UNITS[from].toW) / CAPACITY_UNITS[to].toW;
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
    convert = (x) => kgsToFlow(flowToKgs(x, from, rho), to, rho);
  }
  // six digits on screen: enough that changing the unit does not change the result
  const next = convertKept(keptValues.get(vPath), v, convert);
  keptValues.set(vPath, next);
  setPath(state, vPath, next.shown);
  const input = document.getElementById(idOf(vPath));
  if (input) input.value = next.shown;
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

/** Why nothing can be exported right now, or '' when the result on screen belongs to the inputs on screen. */
const exportBlocked = (what) => (!last ? `${what} 결과가 아직 없습니다.` : stale ? `입력값에 오류가 있어 화면의 결과는 이전 입력의 것입니다. 입력을 고친 뒤 다시 누르세요.` : '');

async function copyReport() {
  const blocked = exportBlocked('복사할');
  if (blocked) return toast(blocked);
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
    let ok;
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

/** The web-font link of this page, if it has one. The single-file build has none, so its reports make no web request either. */
function webFontLink() {
  const link = document.querySelector('link[rel="stylesheet"][href^="https://fonts.googleapis.com/"]');
  return link ? `\n<link rel="stylesheet" href="${link.getAttribute('href').replace(/&/g, '&amp;')}">` : '';
}

/** The results panel as a self-contained HTML file that prints well. */
function reportHtml() {
  finishExtras();
  const clone = results.cloneNode(true);
  clone.classList.remove('stale');
  clone.querySelectorAll('.tooltip, #banner, [hidden]').forEach((n) => n.remove());
  clone.querySelectorAll('[tabindex]').forEach((n) => n.removeAttribute('tabindex'));
  clone.querySelectorAll('details').forEach((d) => {
    d.open = d.id === 'method' || d.id === 'basis-card';
  });
  // in a saved sheet the rows of the comparisons cannot be picked: their buttons become their text
  clone.querySelectorAll('.pick-hint').forEach((n) => n.remove());
  clone.querySelectorAll('button.rowpick').forEach((b) => b.replaceWith(b.textContent));
  clone.querySelectorAll('tr.clickable').forEach((n) => {
    n.classList.remove('clickable');
    n.removeAttribute('data-key');
  });
  // nor are they calculated anew: the column needs no room for words that a saved row never shows,
  // and the file should not hold them where a search for such a word would find them
  clone.querySelectorAll('[data-room], [data-best]').forEach((n) => {
    n.removeAttribute('data-room');
    n.removeAttribute('data-best');
  });
  const date = last?.vm.title.find(([k]) => k === '계산일')?.[1] ?? '';
  const css = collectCss().replace(/<\/style/gi, '<\\/style');
  return `<!DOCTYPE html>
<html lang="ko" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BPHE 설계 계산서 ${date}</title>${webFontLink()}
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
      const blocked = exportBlocked('저장할');
      if (blocked) return toast(blocked);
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
      const blocked = exportBlocked('저장할');
      if (blocked) return toast(blocked);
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
  state = restoreState(hot ?? loadStored(), base.plateRecords, knownOptions(base));
  fillPlateOptions(document.getElementById('f-plate-id'), base);
  renderDynamic(form, state, base);
  document.getElementById('app-version').textContent = `v${VERSION}`;
  wire();
  initSave();
  await recompute();
}

// keep what was typed across a republish of the page
window.claude?.hot?.snapshot?.(() => state ?? {});
if (window.claude?.hot?.ready) window.claude.hot.ready(start);
else start(window.claude?.hot?.data ?? {});
