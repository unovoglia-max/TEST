// Shared by the browser checks (browser_check.mjs, browser_monkey.mjs, webkit_check.mjs):
// what the source modules, run here in Node, make of the form state a page has stored.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { refIndex, secondary, plates, loadAllRefrigerants, ROOT } from '../tests/helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { restoreState, knownOptions, STORAGE_KEY } from '../js/ui/state.js';
import { buildCase } from '../js/ui/case.js';
import { solveCase, assess, angleRow, sweepAngles } from '../js/core/design.js';
import { describe, textReport, angleTable, angleFinding, angleSub, VERDICTS, BEST } from '../js/ui/results.js';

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
    headScopes: [...card.querySelectorAll('#angle-table thead th')].map((th) => th.getAttribute('scope')),
    busy: q('#angle-table').getAttribute('aria-busy'),
    notePending: q('#angle-note').classList.contains('pending'),
    rows: [...card.querySelectorAll('#angle-table tbody tr')].map((tr) => {
      const buttons = [...tr.querySelectorAll('button')];
      const b = buttons[0];
      return {
        key: tr.dataset.key ?? null,
        stale: tr.classList.contains('stale'),
        current: tr.classList.contains('current'),
        dim: tr.classList.contains('dim'),
        best: !!tr.querySelector('.tag.best'),
        // a row is a row of the table; what can be pressed is one button in its first cell
        role: tr.getAttribute('role'),
        tabindex: tr.getAttribute('tabindex'),
        scope: tr.querySelector('th')?.getAttribute('scope') ?? null,
        buttons: buttons.length,
        button: b ? { text: text(b), label: b.getAttribute('aria-label'), type: b.getAttribute('type'), disabled: b.disabled, inHead: b.parentElement === tr.firstElementChild } : null,
        name: text(tr.querySelector('th')),
        cells: [...tr.querySelectorAll('td')].map(text),
      };
    }),
    charts: ['#angle-main', '#angle-dp'].map((s) => ({
      drawn: !!q(`${s} svg`),
      pending: q(s).classList.contains('pending') || !!q(`${s} p.busy`),
      message: text(q(`${s} p.empty`)),
      label: q(`${s} svg`)?.getAttribute('aria-label') ?? null,
    })),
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
    if (s.role !== null || s.tabindex !== null || s.scope !== 'row') problems.push(`row ${t.name} is not a plain table row with a row heading: role ${s.role}, tabindex ${s.tabindex}, scope ${s.scope}`);
    const b = s.button;
    if (s.buttons !== 1 || !b || b.text !== t.name || b.label !== `쉐브론 각 ${t.name} 적용` || b.type !== 'button' || b.disabled || !b.inHead) problems.push(`row ${t.name} does not have its one button: ${s.buttons} ${JSON.stringify(b)}`);
    if (s.stale) problems.push(`row ${t.name} still shows the numbers of the result before`);
  });
  if (shown.headScopes.some((x) => x !== 'col')) problems.push(`column headings without scope: ${shown.headScopes.join(' ')}`);
  if (shown.busy !== null || shown.notePending || shown.charts.some((ch) => ch.pending)) problems.push(`the card still says it is being calculated: busy ${shown.busy}, finding ${shown.notePending}, charts ${shown.charts.map((ch) => ch.pending).join(' ')}`);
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
 * Whether the page was left unscrolled by a key press between two readings { y: scroll position,
 * at: place of the focused element in the document }. The result that the key press brought may be
 * longer or shorter above that element; a browser that keeps what is on screen in place then moves
 * the scroll position by exactly as much, and that is not the key scrolling the page.
 */
export const spaceDidNotScroll = (before, after) => Math.abs(after.y - before.y) < 2 || Math.abs(after.y - before.y - (after.at - before.at)) < 2;

/**
 * Real key presses and mouse buttons on the rows of the angle comparison, which a script inside
 * the page cannot make: Enter and Space on the button of a row, a key that is held down, Tab while
 * the table is being calculated anew, a mouse button that stays down while every row gets new
 * numbers, two clicks in a row, a click on the row that is applied already (an angle, a plate),
 * and where the keyboard focus is afterwards.
 * The page must show the angle comparison of a design at H 65° with the nine angles of the sweep
 * and nothing else in the way; it is left like that. Returns [{ what, ok, detail }].
 */
export async function rowInputChecks(page, settle = () => settled(page)) {
  const out = [];
  const say = (what, ok, detail = '') => out.push({ what, ok: !!ok, detail: String(detail ?? '') });
  const engine = page.context().browser()?.browserType().name() ?? '';
  const state = async () => JSON.parse(await storedState(page));
  const focus = () =>
    page.evaluate(() => {
      const a = document.activeElement;
      const row = a && a.closest ? a.closest('tr[data-key]') : null;
      return row && a.tagName === 'BUTTON' ? row.dataset.key : (a && (a.id || a.tagName)) || null;
    });
  const button = (key) => page.locator(`#angle-table tbody tr[data-key="${key}"] th button`);
  const cell = (key, n = 1) => page.locator(`#angle-table tbody tr[data-key="${key}"] td`).nth(n);
  const rest = async () => {
    await page.waitForTimeout(300);
    await settle();
  };
  await page.evaluate(() => {
    window.__toasts = [];
    window.__busy = 0;
    const toast = document.getElementById('toast');
    new MutationObserver(() => window.__toasts.push(toast.textContent)).observe(toast, { childList: true, characterData: true, subtree: true });
    const table = document.getElementById('angle-table');
    new MutationObserver(() => {
      if (table.getAttribute('aria-busy') === 'true') window.__busy++;
    }).observe(table, { attributes: true, attributeFilter: ['aria-busy'] });
    for (const tr of document.querySelectorAll('#angle-table tbody tr[data-key], #compare-table tbody tr[data-key]')) tr.__kept = true;
  });
  const toasts = () => page.evaluate(() => window.__toasts.splice(0));
  const began = () => page.evaluate(() => window.__busy);
  const start = await state();
  if (start.beta !== 65 || start.mode !== 'design') say('the page is at the angle H 65° of a design', false, `${start.mode} ${start.beta}`);

  // Enter on the button of a row
  await button('45').focus();
  await page.keyboard.press('Enter');
  await rest();
  say('Enter on the 45° row applies it', (await state()).beta === 45, (await state()).beta);
  say('Enter: the focus stays on that row', (await focus()) === '45', await focus());
  let said = await toasts();
  say('Enter: one message', said.length === 1 && said[0] === '쉐브론 각 45°를 적용했습니다.', said.join(' / '));

  // Tab while the table is being calculated anew goes to the next row, not out of the card.
  // (Safari on a Mac walks through buttons with Option+Tab unless its keyboard navigation is switched on.)
  await button('50').focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  let tab = 'Tab';
  await page.keyboard.press(tab);
  if (engine === 'webkit' && (await focus()) !== '55') {
    tab = 'Alt+Tab';
    await button('50').focus();
    await page.keyboard.press(tab);
  }
  say(`${tab} right after Enter goes to the next row`, (await focus()) === '55', await focus());
  await page.keyboard.press(`Shift+${tab}`);
  say(`Shift+${tab} goes back`, (await focus()) === '50', await focus());
  await rest();
  say('Enter on the 50° row applies it', (await state()).beta === 50, (await state()).beta);
  await toasts();

  // a key that is held down applies the row once
  await button('60').focus();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.down('Enter');
    await page.waitForTimeout(70);
  }
  await page.keyboard.up('Enter');
  await rest();
  said = await toasts();
  say('Enter held down applies the row once', said.length === 1 && (await state()).beta === 60, `${said.length} messages: ${said.join(' / ')}`);
  // Space, held as well; the page does not scroll
  await button('35').focus();
  const where = () => page.evaluate(() => ({ y: window.scrollY, at: window.scrollY + document.activeElement.getBoundingClientRect().top }));
  const w1 = await where();
  for (let i = 0; i < 4; i++) {
    await page.keyboard.down(' ');
    await page.waitForTimeout(70);
  }
  await page.keyboard.up(' ');
  await rest();
  said = await toasts();
  say('Space applies the row once', said.length === 1 && (await state()).beta === 35, `${said.length} messages: ${said.join(' / ')}`);
  const w2 = await where();
  say('Space does not scroll the page', spaceDidNotScroll(w1, w2), JSON.stringify([w1, w2]));

  // a mouse button that goes down on a row, stays down while the whole table is calculated anew, and is let go
  {
    const box = await cell('40').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const before = await began();
    await page.mouse.down();
    // the same inputs once more: everything is calculated again and nothing above the table changes
    await page.evaluate(() => document.querySelector('#f-margin').dispatchEvent(new Event('input', { bubbles: true })));
    const anew = await page.waitForFunction((n) => window.__busy > n, before, { timeout: 15000, polling: 20 }).then(() => true, () => false);
    await rest();
    const still = (await state()).beta;
    await page.mouse.up();
    await rest();
    say('a row pressed before the table is calculated anew and let go after it is applied', anew && still === 35 && (await state()).beta === 40, `calculated anew: ${anew}, angle before the button came up ${still}, after ${(await state()).beta}`);
  }
  await toasts();
  // two clicks in a row, the second while the table is being calculated for the first
  await cell('30').click();
  await cell('55').click();
  await rest();
  said = await toasts();
  say('two clicks in a row are both applied, the second one last', (await state()).beta === 55 && said.join('|') === '쉐브론 각 L 30°를 적용했습니다.|쉐브론 각 55°를 적용했습니다.', `${(await state()).beta}: ${said.join(' / ')}`);
  // a click on the row that is applied says so and starts no calculation
  {
    const before = await began();
    await cell('55').click();
    await page.waitForTimeout(600);
    said = await toasts();
    say('a click on the row that is applied says so and calculates nothing', said.length === 1 && said[0] === '쉐브론 각 55°는 이미 적용되어 있습니다.' && (await began()) === before, `${said.join(' / ')}; calculations started: ${(await began()) - before}`);
  }
  // and so does the row of the plate that is applied, in the plate comparison
  {
    const plate = (await state()).plate.id;
    const before = await began();
    await page.locator(`#compare-table tbody tr[data-key="${plate}"] td`).nth(1).click();
    await page.waitForTimeout(600);
    said = await toasts();
    say('a click on the row of the plate that is applied says so and calculates nothing', said.length === 1 && said[0] === `${plate} 판형은 이미 적용되어 있습니다.` && (await began()) === before, `${plate}: ${said.join(' / ')}; calculations started: ${(await began()) - before}`);
  }
  // the rows are the elements they were before all this
  const kept = await page.evaluate(() => {
    const rows = (id) => [...document.querySelectorAll(`#${id} tbody tr`)];
    return { angle: rows('angle-table').length, same: [...rows('angle-table'), ...rows('compare-table')].every((tr) => tr.__kept === true && tr.dataset.key !== undefined) };
  });
  say('the rows of both tables are still the same elements', kept.same && kept.angle === 9, JSON.stringify(kept));
  // the focus is not put back on a row the user has left while the table was being calculated
  {
    await button('45').focus();
    const before = await began();
    await page.keyboard.press('Enter');
    await page.waitForFunction((n) => window.__busy > n, before, { timeout: 15000, polling: 20 }).catch(() => {});
    await page.locator('#f-margin').focus();
    await rest();
    say('the focus stays where the user moved it while the table was being calculated', (await focus()) === 'f-margin' && (await state()).beta === 45, `${await focus()} ${(await state()).beta}`);
  }
  await cell('65').click();
  await rest();
  const end = await state();
  say('back at the angle of the start', end.beta === 65 && end.betaSel === 'H' && JSON.stringify({ ...end, beta: 0, betaSel: '' }) === JSON.stringify({ ...start, beta: 0, betaSel: '' }), JSON.stringify([end.betaSel, end.beta]));
  return out;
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

// ── the comparison tables as a page lays them out ────────────
const DRIVER = readFileSync(join(ROOT, 'tools', 'page_driver.js'), 'utf8').split('// ---- helpers ----\n')[1];
/** Widths and heights that should be the same are compared to this many px: layout engines count in 1/64 or 1/60 px. */
export const SAME_PX = 0.02;

/** What room() or rows() of tools/page_driver.js measures on a page. The helpers are put into the page when it does not have them. */
export async function measure(page, what) {
  if (!(await page.evaluate('typeof window.__t === "object" && typeof window.__t.rows === "function"'))) await page.evaluate(DRIVER);
  return JSON.parse(await page.evaluate(`JSON.stringify(window.__t.${what}())`));
}

/**
 * What is wrong with the comparison tables of a page as they stand: the room the last column keeps
 * (no word a row can say may make the column or its table wider or narrower, and what the rows say
 * must be in the lists the column is sized by) and the height of the rows (a row is as tall
 * without its numbers as with them). An empty list when all is well, or when no table is shown.
 */
export async function tableProblems(page) {
  const problems = [];
  const px = (x) => Math.round(x * 1000) / 1000;
  for (const r of await measure(page, 'room')) {
    if (r.words !== VERDICTS.length || r.best !== BEST.length) problems.push(`${r.table}: its heading lists ${r.words} words and ${r.best} of them for bold, not ${VERDICTS.length} and ${BEST.length}`);
    if (r.unlisted.length) problems.push(`${r.table}: a row says what is not in the list: ${r.unlisted.join(', ')}`);
    if (!(Math.abs(r.heading - r.marks) <= SAME_PX)) problems.push(`${r.table}: the room kept (${px(r.heading)} px) is not that of the widest mark (${px(r.marks)} px)`);
    if (!(r.moved <= SAME_PX) || !r.restored) problems.push(`${r.table}: with every row saying "${r.by}" the column or the table is ${px(r.moved)} px wider or narrower${r.restored ? '' : ', and it is not as wide afterwards as before'}`);
  }
  for (const r of await measure(page, 'rows')) {
    if (!(r.worst <= SAME_PX) || !(Math.abs(r.full - r.bare) <= SAME_PX) || !r.restored) problems.push(`${r.table}: without its numbers a row is ${px(r.worst)} px taller or shorter (the table ${px(r.full)} px with them, ${px(r.bare)} px without)`);
  }
  return problems;
}
