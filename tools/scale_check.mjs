// The comparison tables at other scales than 1 (browser zoom, the display scaling of the system)
// and with fonts whose bold is narrower or wider than their plain weight.
//
//   node tools/scale_check.mjs [--file dist/bphe-designer.html] [--engine chromium|firefox|webkit]
//                              [--channel msedge] [--annotate]
//
// The last column of a comparison keeps room for the widest thing a row can say there: the
// stylesheet lays the words out, unseen, in the heading cell, in the box of a mark. Two things
// make that box differ from a real mark without any of it showing at scale 1 on one machine:
//
// - A border is drawn in whole device pixels. In a browser that is zoomed out a border of 1px is
//   wider than 1px (1.49px at 67 %, 2px at 50 %), so a box that only assumes the border of another
//   is narrower than it there. Playwright's deviceScaleFactor does not show this in Chromium (it
//   scales the picture, not the layout); the scale of the browser itself does.
// - A mark is set in the plain weight, the mark of the best row in bold. Bold text is wider than
//   plain text in most fonts and narrower in some.
//
// At each scale, and at scale 1 with three made-up font families (plain wide and bold narrow, the
// other way round, and one whose bold is so wide that a short label in bold is wider than the
// longest label in the plain weight), the page is opened with a case in which a plate says the
// longest thing the column can say, and room() and rows() of tools/page_driver.js measure, in the
// tables themselves: that no word makes the column or its table wider or narrower, that what the
// rows say is in the list, and that a row is as tall without its numbers as with them (also with
// the numbers in taller lines than the names). In Chromium, where a window can be given
// scrollbars that take room, a recalculation is then watched frame by frame in the windows in
// which the plate table just does not fit its card: the scrollbar under it must not go and come
// back.
//
// Chromium and Edge take the scale as a switch of the browser, Firefox as a preference, WebKit as
// the scale of the device of the context. Whether a border of 1px is then laid out wider or
// narrower than 1px is measured and reported for each scale; only in Chromium it is required. A
// scale at which Firefox or WebKit cannot be opened at all is reported as not measured; scale 1
// must be measured in every engine.
//
// Needs Playwright (not a dependency of this project). Exit code 1 when a check fails, 2 when the
// engine cannot be run here.

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../tests/helpers.mjs';
import { VERDICTS, BEST } from '../js/ui/results.js';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const SOURCE = resolve(arg('file', join(ROOT, 'dist', 'bphe-designer.html')));
const ENGINE = arg('engine', 'chromium');
const CHANNEL = arg('channel', null);
const SCALES = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
// widths and heights that should be the same are compared to this many px: layout engines count in 1/64 or 1/60 px
const TOLERANCE = 0.02;
const LONGEST = '온도 조건 불가';
// numbers in taller lines than names: what Consolas beside Malgun Gothic does on Windows, on any machine
const TALL = 'table.data tr.clickable td:not(.text) { line-height: 2.2 !important; }';
// Two families made of fonts the machine has: one with wide spaces (a typewriter face) and one
// with narrow spaces, as the plain and the bold face of one family. The labels are Korean with
// spaces between the words, so the faces differ by the width of the spaces.
const WIDE = 'local("Courier New"), local("DejaVu Sans Mono"), local("Liberation Mono"), local("Menlo"), local("Consolas")';
const NARROW = 'local("Arial"), local("DejaVu Sans"), local("Liberation Sans"), local("Helvetica")';
const family = (plain, bold, more = '') => `@font-face { font-family: "Scale Check"; font-weight: 100 500; src: ${plain}; } @font-face { font-family: "Scale Check"; font-weight: 501 900; src: ${bold}; ${more} } :root { --font-body: "Scale Check", "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", sans-serif !important; }`;
// In the third family the bold spaces are so wide that a short label in bold (the mark of the best
// row) is wider than the longest label in the plain weight: the room for the bold labels decides.
const FONTS = [
  ['plain wide, bold narrow', family(WIDE, NARROW)],
  ['plain narrow, bold wide', family(NARROW, WIDE)],
  ['bold far wider than plain', family(NARROW, WIDE, 'size-adjust: 400%;')],
];
const BAR = 'html { overflow-y: scroll; } ::-webkit-scrollbar { width: 17px; height: 17px; } ::-webkit-scrollbar-thumb { background: #888; }';
// every zero-delay timer of the page takes 120 ms: the comparisons then stay "being calculated" long enough to look at
const slow = () => {
  const real = window.setTimeout;
  window.setTimeout = (fn, ms, ...rest) => real(fn, ms ? ms : 120, ...rest);
};

let playwright;
try {
  playwright = createRequire(import.meta.url)('playwright');
  if (!['chromium', 'firefox', 'webkit'].includes(ENGINE)) throw new Error(`no engine ${ENGINE}`);
} catch (e) {
  console.error(`${ENGINE} cannot be run here: ${e.message.split('\n')[0]}`);
  process.exit(2);
}
const helpers = readFileSync(join(ROOT, 'tools', 'page_driver.js'), 'utf8').split('// ---- helpers ----\n')[1];
const url = pathToFileURL(SOURCE).href;

let checks = 0;
const failed = [];
const check = (name, ok, detail = '') => {
  checks++;
  if (!ok) {
    failed.push(`${name}${detail ? '\n     ' + String(detail).split('\n').join('\n     ') : ''}`);
    console.log(`  FAIL ${name}${detail ? '\n       ' + String(detail).split('\n').join('\n       ') : ''}`);
  }
  return ok;
};
const px = (x) => Math.round(x * 1000) / 1000;

/**
 * A browser that really runs at a scale, with the page opened in a window of a width.
 * Chromium takes the scale as a switch; Firefox as a preference; WebKit as the scale of the device.
 */
async function openAt(scale, width, options = {}) {
  const opened = [];
  try {
    return await openPage(scale, width, options, opened);
  } catch (e) {
    for (const browser of opened) await browser.close().catch(() => {});
    throw e;
  }
}

async function openPage(scale, width, { bars = false, style = null, slowly = false }, opened) {
  let browser;
  let context;
  const launched = (b) => {
    opened.push(b);
    return b;
  };
  if (ENGINE === 'chromium') {
    browser = launched(await playwright.chromium.launch({ ...(CHANNEL ? { channel: CHANNEL } : {}), ...(bars ? { ignoreDefaultArgs: ['--hide-scrollbars'] } : {}), args: [`--force-device-scale-factor=${scale}`, `--window-size=${width},900`] }));
    context = await browser.newContext({ viewport: null, locale: 'ko-KR', bypassCSP: true });
  } else if (ENGINE === 'firefox') {
    browser = launched(await playwright.firefox.launch({ firefoxUserPrefs: { 'layout.css.devPixelsPerPx': String(scale) } }));
    context = await browser.newContext({ viewport: null, locale: 'ko-KR', bypassCSP: true });
  } else {
    browser = launched(await playwright.webkit.launch());
    context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: scale, locale: 'ko-KR', bypassCSP: true });
  }
  // No network. WebKit's offline switch refuses the file itself as well, so there every request to a server is aborted.
  if (ENGINE === 'webkit') await context.route(/^(https?|wss?|ftp):/i, (route) => route.abort());
  else await context.setOffline(true);
  // the page has its styles (scrollbars, fonts) from the start, as on a real machine
  const sheets = [bars ? BAR : null, style].filter(Boolean).join('\n');
  const init = `${slowly ? `(${slow.toString()})();` : ''}${sheets ? `document.addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(sheets)}; document.head.append(s); });` : ''}`;
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  await page.evaluate(helpers);
  const t = {
    browser,
    page,
    errors,
    version: browser.version(),
    async settle() {
      await page.waitForTimeout(320); // the page debounces typing by 220 ms
      for (let i = 0; i < 900; i++) {
        if (await page.evaluate('window.__t.settled()')) return true;
        await page.waitForTimeout(100);
      }
      return false;
    },
    run: (js) => page.evaluate(`(function(){ var t = window.__t; ${js}; return 'ok'; })()`),
    measure: async (what) => JSON.parse(await page.evaluate(`JSON.stringify(window.__t.${what}())`)),
    close: () => browser.close(),
  };
  await t.settle();
  return t;
}

/** What the page is drawn at: the ratio it reports, the window, and how wide a border of 1px really is. */
const drawnAt = (page) =>
  page.evaluate(() => {
    const d = document.createElement('div');
    d.style.cssText = 'position:absolute;left:0;top:0;width:0;height:10px;border-left:1px solid';
    document.body.appendChild(d);
    const border = d.getBoundingClientRect().width;
    d.remove();
    return { ratio: window.devicePixelRatio, width: window.innerWidth, border };
  });

/** The measurements of one page: both modes, and the rows also with the numbers in taller lines. */
async function measureAll(t, label) {
  const out = { label, modes: {} };
  // a plate that cannot reach the temperatures says the longest thing the column can say
  await t.run(`t.fill('f-cases-evaporator-liq-Tout', '3')`);
  await t.settle();
  for (const mode of ['design', 'rating']) {
    if (mode === 'rating') {
      await t.run(`t.click('mode-rating')`);
      await t.settle();
    }
    out.modes[mode] = { room: await t.measure('room'), rows: await t.measure('rows') };
  }
  await t.page.addStyleTag({ content: TALL });
  await t.page.waitForTimeout(100);
  out.modes.rating.tall = await t.measure('rows');
  await t.run(`t.click('mode-design')`);
  await t.settle();
  out.modes.design.tall = await t.measure('rows');
  return out;
}

/** The checks on what measureAll returned. Returns the numbers for the line of the log. */
function judge(label, m) {
  const rooms = [...m.modes.design.room, ...m.modes.rating.room];
  const rows = [...m.modes.design.rows, ...m.modes.rating.rows];
  const tall = [...m.modes.design.tall, ...m.modes.rating.tall];
  const said = [...new Set(rooms.flatMap((r) => r.said))];
  check(`${label}: both tables of a design were measured, and the tables of the rating`, m.modes.design.room.length === 2 && m.modes.rating.room.length >= 1 && m.modes.design.rows.length === 2 && rooms.every((r) => r.rows >= 1), JSON.stringify(rooms.map((r) => [r.table, r.rows])));
  check(`${label}: a plate row of the design says the longest label (${LONGEST})`, m.modes.design.room.some((r) => r.table === 'compare-table' && r.said.includes(LONGEST)), said.join(', '));
  check(`${label}: the heading cells carry both lists`, rooms.every((r) => r.words === VERDICTS.length && r.best === BEST.length), JSON.stringify(rooms.map((r) => [r.words, r.best])));
  const off = Math.max(0, ...rooms.map((r) => Math.abs(r.heading - r.marks)));
  check(`${label}: the room kept is the room of the widest mark (measured alone)`, off <= TOLERANCE, rooms.map((r) => `${r.table}: heading alone ${r.heading}, marks alone ${r.marks}`).join('\n'));
  const moved = Math.max(0, ...rooms.map((r) => r.moved));
  check(
    `${label}: no word makes a column or its table wider or narrower (every row made to say each word in turn)`,
    moved <= TOLERANCE && rooms.every((r) => r.restored),
    rooms.filter((r) => r.moved > TOLERANCE || !r.restored).map((r) => `${r.table}: moved by ${px(r.moved)} px with "${r.by}"${r.restored ? '' : ', and not as wide afterwards as before'}`).join('\n'),
  );
  check(`${label}: what the rows say is in the list, and what is bold in the list of the bold`, rooms.every((r) => r.unlisted.length === 0) && said.every((w) => VERDICTS.includes(w)), rooms.flatMap((r) => r.unlisted).join(', '));
  const height = (list) => Math.max(0, ...list.map((r) => Math.max(r.worst, Math.abs(r.full - r.bare))));
  check(`${label}: a row is as tall without its numbers as with them`, rows.length >= 3 && height(rows) <= TOLERANCE && rows.every((r) => r.rows >= 1 && r.restored), rows.map((r) => `${r.table}: ${r.rows} rows, a row differs by ${px(r.worst)} px, table ${r.full} / ${r.bare}`).join('\n'));
  check(`${label}: the same with the numbers in taller lines than the names`, tall.length >= 3 && height(tall) <= TOLERANCE && tall.every((r) => r.rows >= 1 && r.restored), tall.map((r) => `${r.table}: ${r.rows} rows, a row differs by ${px(r.worst)} px, table ${r.full} / ${r.bare}`).join('\n'));
  return { room: rooms[0]?.heading, need: rooms[0]?.marks, off, moved, rows: Math.max(height(rows), height(tall)), said };
}

const t0 = Date.now();
let engine = `${ENGINE}${CHANNEL ? ` (${CHANNEL})` : ''}`;
const lines = [];
const real = []; // the scales at which a border of 1px is not 1px wide: there the first of the two things above is at work
const notOpened = []; // the scales at which Firefox or WebKit could not be opened
const measured = [];
let fontsMeasured = 0;
try {
  // ── 1. every scale ──────────────────────────────────────────
  for (const scale of SCALES) {
    const label = `scale ${scale}`;
    let t;
    try {
      t = await openAt(scale, 1300);
    } catch (e) {
      // Chromium takes every one of these scales; what another engine refuses is said, and scale 1 is required below
      if (ENGINE === 'chromium' || scale === 1) throw e;
      notOpened.push(scale);
      lines.push(`${label}: not measured, the browser could not be opened at this scale (${String(e.message).split('\n')[0].slice(0, 200)})`);
      continue;
    }
    measured.push(scale);
    engine = `${ENGINE}${CHANNEL ? ` (${CHANNEL})` : ''} ${t.version}`;
    const at = await drawnAt(t.page);
    // Chromium is known to take the scale; whether the other two do is reported, and decides nothing
    const asAsked = Math.abs(at.ratio - scale) < 0.011;
    if (ENGINE === 'chromium') check(`${label}: the browser runs at that scale`, asAsked && (scale >= 1 || at.border > 1.05), JSON.stringify(at));
    if (Math.abs(at.border - 1) > 0.005) real.push(scale);
    const got = judge(label, await measureAll(t, label));
    check(`${label}: no script error`, t.errors.length === 0, t.errors.join('\n'));
    lines.push(`${label}: drawn at ${px(at.ratio)}${asAsked ? '' : ' (not the scale asked for)'}, a border of 1px is ${px(at.border)} px wide; room kept ${px(got.room)} px, widest mark ${px(got.need)} px, difference ${px(got.off)} px; column moved by at most ${px(got.moved)} px; rows differ by at most ${px(got.rows)} px`);
    await t.close();
  }

  // ── 2. fonts whose bold is narrower, and wider, than their plain weight ──
  for (const [name, style] of FONTS) {
    const t = await openAt(1, 1300, { style });
    // whether the machine has the fonts: the plain and the bold mark of one label must differ in width
    const widths = await t.page.evaluate(
      ([longest, short]) => {
        const make = (word, cls) => {
          const td = document.querySelector('#compare-table tbody td.text');
          const s = document.createElement('span');
          s.className = cls;
          s.textContent = word;
          td.appendChild(s);
          const w = s.getBoundingClientRect().width;
          s.remove();
          return w;
        };
        return { plain: make(longest, 'tag'), bold: make(longest, 'tag best'), best: make(short, 'tag best') };
      },
      [LONGEST, BEST[0]],
    );
    const label = `fonts (${name})`;
    const far = name.startsWith('bold far');
    // what the family is for: other widths in bold, and in the third a short bold label wider than the longest plain one
    const differ = far ? widths.best > widths.plain + 5 : Math.abs(widths.plain - widths.bold) > 0.5;
    // on the machines this project is checked on the fonts are there in Chromium; elsewhere it is reported
    if (ENGINE === 'chromium') check(`${label}: the fonts are there and do what the family is for`, differ && (name.startsWith('plain wide') ? widths.plain > widths.bold : widths.plain < widths.bold), JSON.stringify(widths));
    if (differ) fontsMeasured++;
    const got = judge(label, await measureAll(t, label));
    check(`${label}: no script error`, t.errors.length === 0, t.errors.join('\n'));
    lines.push(`${label}: "${LONGEST}" is ${px(widths.plain)} px wide in the plain weight and ${px(widths.bold)} px in bold, "${BEST[0]}" in bold ${px(widths.best)} px${differ ? '' : ' (the fonts are not on this machine, or do not do this here: nothing new measured)'}; room kept ${px(got.room)} px, widest mark ${px(got.need)} px, difference ${px(got.off)} px; column moved by at most ${px(got.moved)} px`);
    await t.close();
  }

  // ── 3. Chromium: a recalculation watched in the windows where the plate table just does not fit ──
  if (ENGINE === 'chromium') {
    const fit = (page) =>
      page.evaluate(() => {
        const e = document.getElementById('compare-table');
        const w = e.parentElement;
        return { table: e.getBoundingClientRect().width, room: w.clientWidth, bar: w.offsetHeight - w.clientHeight, width: window.innerWidth };
      });
    const longest = (page) => page.evaluate((word) => [...document.querySelectorAll('#compare-table tbody tr')].some((tr) => tr.lastElementChild.textContent === word), LONGEST);
    for (const scale of [0.5, 0.67, 1]) {
      // what the table needs, and how much wider than its card the window is, with one column of cards
      const probe = await openAt(scale, 600, { bars: true });
      await probe.run(`t.fill('f-cases-evaporator-liq-Tout', '3')`);
      await probe.settle();
      const at600 = await fit(probe.page);
      await probe.close();
      const ok = check(`scale ${scale}, scrollbars that take room: at 600 px the plate table is wider than its card and has a scrollbar under it`, at600.table > at600.room + 8 && at600.bar >= 8, JSON.stringify(at600));
      if (!ok) continue;
      const needs = at600.table + (at600.width - at600.room);
      const frame = 600 - at600.width; // what a window is wider than its page, if anything
      let watched = 0;
      const seenAll = [];
      for (const less of [0, 1, 2]) {
        const width = Math.floor(needs) - less;
        let t;
        let before;
        let asked = width + frame;
        for (let attempt = 1; ; attempt++) {
          t = await openAt(scale, asked, { bars: true, slowly: true });
          await t.run(`t.fill('f-cases-evaporator-liq-Tout', '3')`);
          await t.settle();
          await t.page.waitForTimeout(300);
          before = await fit(t.page);
          if (Math.abs(before.width - width) <= 1 || attempt === 3) break;
          // the window came out wider or narrower than asked for (its frame is not what it was at 600 px): once more, corrected
          asked += width - before.width;
          await t.close();
        }
        const says = await longest(t.page);
        await t.page.evaluate(() => {
          const table = document.getElementById('compare-table');
          const wrap = table.parentElement;
          const card = table.closest('.card');
          const read = () => `table ${Math.round(table.getBoundingClientRect().width * 100) / 100} px in ${wrap.clientWidth} px, scrollbar ${wrap.offsetHeight - wrap.clientHeight} px, card ${Math.round(card.getBoundingClientRect().height * 100) / 100} px`;
          const g = (window.__watch = { seen: [read()], waited: 0, frames: 0, on: true });
          const tick = () => {
            if (!g.on) return;
            const now = read();
            if (now !== g.seen[g.seen.length - 1]) g.seen.push(now);
            if (table.querySelector('tr.stale')) g.waited++;
            g.frames++;
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        await t.run(`document.querySelector('#f-margin').dispatchEvent(new Event('input', { bubbles: true }))`);
        await t.page.waitForFunction(() => document.getElementById('compare-table').getAttribute('aria-busy') === 'true', null, { timeout: 15000, polling: 20 }).catch(() => {});
        await t.settle();
        await t.page.waitForTimeout(300);
        const w = await t.page.evaluate(() => {
          window.__watch.on = false;
          return window.__watch;
        });
        check(
          `scale ${scale}, window of ${before.width} px (the plate table ${px(before.table - before.room)} px wider than its card): nothing moves while it is calculated anew`,
          says && Math.abs(before.width - width) <= 1 && w.frames > 30 && w.waited > 5 && w.seen.length === 1,
          `${w.frames} frames, rows waited in ${w.waited} of them, the longest label on screen: ${says}, window ${before.width} px\n${w.seen.join('\n')}`,
        );
        watched++;
        seenAll.push(`${before.width} px: ${w.seen.length === 1 ? w.seen[0] : w.seen.join(' → ')}`);
        await t.close();
      }
      lines.push(`scale ${scale}, scrollbars that take room: a recalculation watched frame by frame in ${watched} windows (${seenAll.join('; ')})`);
    }
  }
} catch (e) {
  check('the check ran to its end', false, e.stack || e.message);
}

console.log(`${engine} — ${SOURCE}`);
for (const l of lines) console.log('  ' + l);
const scales = notOpened.length ? `${measured.length} of ${SCALES.length} scales (not opened at ${notOpened.join(', ')}; at ${real.length} of the others` : `${SCALES.length} scales (at ${real.length} of them`;
const summary = `${scales} a border of 1px is not 1px wide: ${real.join(', ') || 'none'}), ${fontsMeasured} of ${FONTS.length} made-up font families took effect, ${checks} checks, ${failed.length} failed`;
console.log(`${summary} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
if (process.argv.includes('--annotate')) {
  const oneLine = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::notice title=Scale check in ${oneLine(engine)}::${oneLine([summary, ...lines].join('\n').slice(0, 9000))}`);
  failed.slice(0, 8).forEach((f) => console.log(`::error title=Scale check in ${oneLine(engine)}::${oneLine(f.slice(0, 1200))}`));
}
process.exit(failed.length ? 1 : 0);
