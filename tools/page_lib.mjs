// Shared by the browser checks (browser_check.mjs, browser_monkey.mjs, webkit_check.mjs):
// what the source modules, run here in Node, make of the form state a page has stored.

import { refIndex, secondary, plates, loadAllRefrigerants } from '../tests/helpers.mjs';
import { plateFromRecord } from '../js/core/geometry.js';
import { restoreState, knownOptions, STORAGE_KEY } from '../js/ui/state.js';
import { buildCase } from '../js/ui/case.js';
import { solveCase, assess } from '../js/core/design.js';
import { describe, textReport } from '../js/ui/results.js';

loadAllRefrigerants();
export const base = { index: refIndex, secondary, plateRecords: plates.plates, plates: plates.plates.map(plateFromRecord) };
const known = knownOptions(base);

/** Text that must never reach the screen. */
export const BAD_TEXT = /NaN|undefined|Infinity|∞|\[object|null/;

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

/** Waits until the result on screen belongs to the inputs on screen (debounce, calculation, scan and plate comparison). */
export async function settled(page, timeout = 90000) {
  await page.waitForTimeout(280);
  await page.waitForFunction(
    () => {
      const q = (s) => document.querySelector(s);
      if (q('#hero-value').textContent.trim() === '–') return false;
      if (!q('#banner').hidden) return true;
      const busy = (card) => !card.hidden && /계산 중/.test(card.textContent);
      return !busy(q('#scan-card')) && !busy(q('#compare-card'));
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
  return page.evaluate(() => navigator.clipboard.readText());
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
