// Shared by the browser checks (browser_check.mjs, browser_monkey.mjs, webkit_check.mjs):
// what the source modules, run here in Node, make of the form state a page has stored.

import { refIndex, secondary, plates, loadAllRefrigerants } from '../tests/helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { restoreState, knownOptions, STORAGE_KEY } from '../js/ui/state.js';
import { buildCase } from '../js/ui/case.js';
import { solveCase, assess, angleRow, sweepAngles } from '../js/core/design.js';
import { describe, textReport, angleTable, angleFinding, angleSub } from '../js/ui/results.js';

loadAllRefrigerants();
export const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };
const known = knownOptions(base);

/** Text that must never reach the screen. */
export const BAD_TEXT = /NaN|undefined|Infinity|∞|\[object|null/;

const option = (name) => (process.argv.indexOf(`--${name}`) > 0 ? process.argv[process.argv.indexOf(`--${name}`) + 1] : null);
/** How the browser checks start Chromium: Playwright's own build, or with `--channel msedge` (or chrome) the browser installed on the machine. */
export const launchOptions = () => (option('channel') ? { channel: option('channel') } : {});
/** With --annotate, the outcome of a check as GitHub workflow commands: a summary and the first failures. */
export function annotate(title, summary, failures) {
  if (!process.argv.includes('--annotate')) return;
  const oneLine = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::notice title=${oneLine(title)}::${oneLine(summary)}`);
  failures.slice(0, 8).forEach((f) => console.log(`::error title=${oneLine(title)}::${oneLine(String(f).slice(0, 1200))}`));
}

/** The report text for a stored state, or the message of the refusal. An unexpected error is thrown on. */
export async function expected(stateJson) {
  const state = restoreState(JSON.parse(stateJson), base.plateRecords, known);
  try {
    const c = await buildCase(state, base);
    const out = solveCase(c);
    const vm = describe(c, out, assess(c, out));
    return { ok: true, text: textReport(vm), vm, out };
  } catch (e) {
    if (!(e instanceof RangeError || e?.name === 'SpecError' || e?.name === 'InfeasibleError')) throw e;
    return { ok: false, message: e.message };
  }
}

/** Lines in which the page's copied report differs from the report of the sources. */
export function diffLines(pageText, nodeText) {
  const a = String(pageText ?? '').split('\n');
  const b = nodeText.split('\n');
  const diff = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) diff.push(`line ${i + 1}\n  page: ${a[i]}\n  node: ${b[i]}`);
  return diff;
}

/** The headline as the page shows it: "36 매". */
export const headline = (vm) => `${vm.hero.value}${vm.hero.unit ? ' ' + vm.hero.unit : ''}`.replace(/−/g, '-');
/** One line for a log. */
export const outcome = (exp) => (exp.ok ? `${exp.vm.hero.label} ${headline(exp.vm)} · ${exp.vm.status.text}` : `거절: ${exp.message}`);

// ── a Playwright page ────────────────────────────────────────────────────────

/** Waits until the result on screen belongs to the inputs on screen (debounce, calculation, scan and the two comparisons). */
export async function settled(page, timeout = 90000) {
  await page.waitForTimeout(280);
  await page.waitForFunction(
    () => {
      const q = (s) => document.querySelector(s);
      if (q('#hero-value').textContent.trim() === '–') return false;
      if (!q('#banner').hidden) return true;
      const busy = (card) => !card.hidden && /계산 중/.test(card.textContent);
      return !busy(q('#scan-card')) && !busy(q('#angle-card')) && !busy(q('#compare-card'));
    },
    null,
    { timeout, polling: 40 },
  );
}

export const bannerText = (page) => page.evaluate(() => (document.querySelector('#banner').hidden ? null : document.querySelector('#banner').textContent));
export const storedState = (page) => page.evaluate((k) => localStorage.getItem(k), STORAGE_KEY);

/**
 * Layout: what leaves its card or the window. Returns short descriptions, an empty list when all is well.
 * An element counts when its box ends beyond the inner edge of the card it is in (or the window, for
 * anything outside a card). Content of a box that scrolls or clips sideways on purpose is skipped, and
 * so are the parts of a drawing (svg), which the drawing itself clips.
 */
export function stickingOut(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out = [];
    if (document.documentElement.scrollWidth - vw > 1) out.push(`the page is ${document.documentElement.scrollWidth - vw} px wider than the window`);
    const clipsSideways = (e) => /auto|scroll|hidden|clip/.test(getComputedStyle(e).overflowX);
    for (const e of document.querySelectorAll('body *')) {
      if (e.namespaceURI !== 'http://www.w3.org/1999/xhtml' || e.closest('svg')) continue;
      if (!e.getClientRects().length) continue;
      const style = getComputedStyle(e);
      if (style.visibility === 'hidden' || style.position === 'fixed') continue;
      let skip = false;
      for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
        if (clipsSideways(p)) {
          skip = true;
          break;
        }
      }
      if (skip) continue;
      const r = e.getBoundingClientRect();
      if (!r.width) continue;
      const card = e.parentElement?.closest('.card');
      let left = 0;
      let right = vw;
      if (card) {
        const c = card.getBoundingClientRect();
        const cs = getComputedStyle(card);
        left = c.left + parseFloat(cs.borderLeftWidth);
        right = c.right - parseFloat(cs.borderRightWidth);
      }
      if (r.right > right + 1 || r.left < left - 1) {
        const name = e.tagName.toLowerCase() + (e.id ? '#' + e.id : typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0] : '');
        const text = (e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24);
        out.push(`${name}${text ? ` "${text}"` : ''} reaches ${Math.round(r.left)}..${Math.round(r.right)} px, its ${card ? 'card' : 'window'} is ${Math.round(left)}..${Math.round(right)} px`);
      }
    }
    return [...new Set(out)].slice(0, 6);
  });
}

/** Presses "결과 복사" and returns what arrived on the clipboard (the context needs clipboard permissions). */
export async function clipboardText(page) {
  await page.evaluate(() => navigator.clipboard.writeText('(empty)'));
  await page.click('#btn-copy');
  await page.waitForFunction(async () => (await navigator.clipboard.readText()) !== '(empty)', null, { timeout: 5000 }).catch(() => {});
  // Windows keeps clipboard text with CR LF line ends, whatever the page wrote: the page writes LF
  return (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
}

/**
 * The page against the sources, for whatever is in the form now.
 * Returns { exp, problems: [text] }: an empty list when screen, copied report and headline agree.
 */
export async function pageVersusSources(page) {
  await settled(page);
  const problems = [];
  const exp = await expected(await storedState(page));
  const shown = await bannerText(page);
  const visible = (await page.evaluate(() => document.querySelector('#results').innerText)).replace(/계산 방법과 한계[\s\S]*$/, '');
  if (BAD_TEXT.test(visible)) problems.push(`broken text on screen: ${(visible.match(/.{0,40}(NaN|undefined|Infinity|∞|\[object|null).{0,40}/) || [''])[0]}`);
  if (!exp.ok) {
    if (shown !== '입력을 확인하세요. ' + exp.message) problems.push(`refusal differs\n  page: ${shown}\n  node: ${exp.message}`);
    return { exp, problems };
  }
  if (shown !== null) {
    problems.push(`the sources give a result but the page shows: ${shown}`);
    return { exp, problems };
  }
  const diff = diffLines(await clipboardText(page), exp.text);
  if (diff.length) problems.push(`copied report differs from the sources in ${diff.length} line(s)\n${diff.slice(0, 4).join('\n')}`);
  const hero = await page.evaluate(() => `${document.querySelector('#hero-value').textContent.trim()} ${document.querySelector('#hero-unit').textContent.trim()}`.trim());
  if (hero.replace(/−/g, '-') !== headline(exp.vm)) problems.push(`headline: page "${hero}", node "${headline(exp.vm)}"`);
  return { exp, problems };
}

// ── the chevron-angle comparison ─────────────────────────────────────────────

/** Runs inside a page: what its chevron-angle card shows. (Also handed to the WebKit driver as text.) */
export function readAngleCard() {
  const q = (s) => document.querySelector(s);
  const text = (e) => (e ? e.textContent.trim().replace(/\s+/g, ' ') : null);
  const card = q('#angle-card');
  return {
    hidden: card.hidden,
    sub: text(q('#angle-sub-text')),
    note: text(q('#angle-note')),
    caption: text(q('#angle-main-cap')),
    hint: text(q('#angle-hint')),
    head: [...card.querySelectorAll('#angle-table thead th')].map(text),
    rows: [...card.querySelectorAll('#angle-table tbody tr')].map((tr) => ({
      key: tr.dataset.key ?? null,
      pending: tr.classList.contains('pending'),
      current: tr.classList.contains('current'),
      dim: tr.classList.contains('dim'),
      best: !!tr.querySelector('.tag.best'),
      role: tr.getAttribute('role'),
      tabIndex: tr.tabIndex,
      label: tr.getAttribute('aria-label'),
      name: text(tr.querySelector('th')),
      cells: [...tr.querySelectorAll('td')].map(text),
    })),
    charts: ['#angle-main', '#angle-dp'].map((s) => ({ drawn: !!q(`${s} svg`), message: text(q(`${s} p.empty`)), label: q(`${s} svg`)?.getAttribute('aria-label') ?? null })),
    legend: [...q('#angle-dp-legend').querySelectorAll('.legend-item b')].map(text),
  };
}

/** What the page shows in the chevron-angle card. */
export const angleCard = (page) => page.evaluate(readAngleCard);

/**
 * An angle card as a page showed it (readAngleCard) against the sources, for the form state the page had stored.
 * The state must be one the sources accept. Returns { applies, problems, rows, c, out }: applies says
 * whether the case has an angle comparison at all (a design or a rating).
 */
export async function angleProblems(stateJson, shown) {
  const problems = [];
  const state = restoreState(JSON.parse(stateJson), base.plateRecords, known);
  const c = await buildCase(state, base);
  const out = solveCase(c);
  const applies = c.mode !== 'performance' && !!out.prob;
  if (shown.hidden !== !applies) problems.push(`the angle card is ${shown.hidden ? 'hidden' : 'shown'} for ${c.duty}/${c.mode}`);
  if (!applies || shown.hidden) return { applies, problems, rows: [], c, out };

  const rows = sweepAngles(c.beta).map((b) => angleRow(c, b, out.prob));
  const table = angleTable(c, rows);
  const same = (what, page_, node) => {
    if (JSON.stringify(page_) !== JSON.stringify(node)) problems.push(`${what}\n  page: ${JSON.stringify(page_)}\n  node: ${JSON.stringify(node)}`);
  };
  same('subtitle', shown.sub, angleSub(c));
  same('finding', shown.note, angleFinding(c, rows));
  same('caption of the first chart', shown.caption, c.mode === 'rating' ? '전열면적 여유율 (%)' : '필요 판 수 (매)');
  same('table head', shown.head, table.head);
  same('number of rows', shown.rows.length, table.rows.length);
  table.rows.forEach((t, i) => {
    const s = shown.rows[i];
    if (!s) return;
    same(`row ${t.name}`, { key: s.key, name: s.name, cells: s.cells, current: s.current, dim: s.dim, best: s.best }, { key: t.key, name: t.name + (t.current ? ' 현재' : ''), cells: [...t.cells, t.verdict], current: t.current, dim: t.dim, best: t.best });
    if (s.role !== 'button' || s.tabIndex !== 0 || s.label !== `쉐브론 각 ${t.name} 적용`) problems.push(`row ${t.name} is not a labelled button: ${s.role}, ${s.tabIndex}, ${s.label}`);
  });
  if (shown.rows.filter((r) => r.current).length !== 1) problems.push(`${shown.rows.filter((r) => r.current).length} rows are marked as the present angle`);
  // the charts: drawn when there is something to plot, a sentence otherwise
  const plotted = rows.filter((r) => (c.mode === 'rating' ? r.feasible : r.found)).length;
  for (const [i, chart] of shown.charts.entries()) {
    if (plotted > 0 && !chart.drawn) problems.push(`chart ${i + 1} is not drawn: ${chart.message}`);
    if (plotted === 0 && (chart.drawn || !chart.message || chart.message.length < 6)) problems.push(`chart ${i + 1}: nothing to plot, but it shows ${chart.drawn ? 'a drawing' : JSON.stringify(chart.message)}`);
  }
  same('legend of the pressure-drop chart', shown.legend, plotted > 0 ? ['고온측', '저온측'] : []);
  if (!shown.hint || shown.hint.length < 40) problems.push(`hint: ${shown.hint}`);
  if ((c.duty === 'condenser') !== /Longo/.test(shown.hint ?? '')) problems.push('the note on the condensation equation is shown for the wrong duty');
  const all = [shown.sub, shown.note, shown.hint, ...shown.head, ...shown.rows.flatMap((r) => [r.name, ...r.cells])].join(' | ');
  if (BAD_TEXT.test(all)) problems.push(`broken text in the angle card: ${(all.match(/.{0,30}(NaN|undefined|Infinity|∞|\[object|null).{0,30}/) || [''])[0]}`);
  return { applies, problems, rows, c, out };
}

/**
 * The chevron-angle card on screen against the sources, for whatever is in the form now.
 * Returns { applies, problems, shown, rows }: applies is null while a refusal is on screen (the card
 * then belongs to the result before it), otherwise whether the case has an angle comparison at all.
 */
export async function anglesVersusSources(page) {
  await settled(page);
  const shown = await angleCard(page);
  if ((await bannerText(page)) !== null) return { applies: null, problems: [], shown, rows: [] };
  return { shown, ...(await angleProblems(await storedState(page), shown)) };
}
