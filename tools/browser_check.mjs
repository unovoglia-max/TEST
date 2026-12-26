// Full run of the distributable in a real browser.
//
//   node tools/browser_check.mjs [--file dist/bphe-designer.html] [--only A,C] [--shots <dir>]
//
// The file is copied into a folder whose name has spaces and Korean letters, opened from there
// as file:// with the network switched off, and operated like a user would: every duty, mode,
// refrigerant, liquid, plate and unit, wrong inputs, copy, save, reload, phone and dark layouts.
// After each step the text the page copies to the clipboard is compared line by line with the
// report computed from the same form state by the source modules in Node, so the bundled file
// is checked against the sources and the form against the calculation.
//
// Needs Playwright with Chromium (not a dependency of this project):  npm i -D playwright
// Exit code 1 when a check fails.

import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { refIndex, plates, ROOT } from '../tests/helpers.mjs';
import { defaultState, STORAGE_KEY } from '../js/ui/state.js';
import { VERSION } from '../js/ui/version.js';
import { base, outcome, settled, clipboardText, storedState, bannerText as banner, pageVersusSources, anglesVersusSources, stickingOut, launchOptions, annotate, rowInputChecks, spaceDidNotScroll, measure, tableProblems, SAME_PX } from './page_lib.mjs';
import { ANGLE_SWEEP } from '../js/core/design.js';

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('Playwright is not installed. Run: npm i -D playwright && npx playwright install chromium');
  process.exit(2);
}

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const SOURCE = resolve(arg('file', join(ROOT, 'dist', 'bphe-designer.html')));
const ONLY = arg('only', '')
  .split(',')
  .filter(Boolean);
const SHOTS = arg('shots', null);
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

// ── the folder a user might keep it in ───────────────────────
const work = mkdtempSync(join(tmpdir(), 'bphe-check-'));
const folder = join(work, '설계 프로그램 (배포판) #1');
mkdirSync(folder);
const FILE = join(folder, `BPHE 설계 계산서 v${VERSION}.html`);
copyFileSync(SOURCE, FILE);
const URL = pathToFileURL(FILE).href;

// ── bookkeeping ──────────────────────────────────────────────
const tally = { checks: 0, failed: 0, sections: [], failures: [] };
let section = null;
const problems = []; // console errors, page errors, requests: anything the page should not do
function begin(id, title) {
  if (section) section.t1 ??= Date.now();
  section = { id, title, checks: 0, failed: 0, notes: [], t0: Date.now() };
  tally.sections.push(section);
}
function check(name, ok, detail = '') {
  tally.checks++;
  section.checks++;
  if (ok) return true;
  tally.failed++;
  section.failed++;
  tally.failures.push(`[${section.id}] ${name}${detail ? `: ${String(detail).slice(0, 600)}` : ''}`);
  console.log(`  FAIL [${section.id}] ${name}${detail ? '\n       ' + String(detail).split('\n').join('\n       ') : ''}`);
  return false;
}
const note = (text) => section.notes.push(text);
const wanted = (id) => !ONLY.length || ONLY.includes(id);

const browser = await chromium.launch(launchOptions());

/** A fresh browser profile with the page opened. Everything the page does wrong is recorded. */
async function open(opts = {}, { url = URL, wait = true, init = null, offline = true, from = browser } = {}) {
  const ctx = await from.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ko-KR', acceptDownloads: true, ...opts });
  if (offline) await ctx.setOffline(true);
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.requests = [];
  page.on('request', (r) => page.requests.push(r.url()));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(`[${section?.id}] console.${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`[${section?.id}] uncaught: ${e.message}\n${(e.stack || '').split('\n').slice(0, 4).join('\n')}`));
  await page.goto(url, { waitUntil: 'load' });
  if (wait) await settled(page);
  return { ctx, page };
}

const seg = async (page, id) => {
  await page.locator(`label:has(#${id})`).click();
};
const pick = (page, sel, value) => page.selectOption(sel, value);
const fill = (page, sel, value) => page.fill(sel, String(value));
/** The page against the sources, for whatever is in the form now. Returns a one-line outcome. */
async function compare(page, label) {
  const { exp, problems: found } = await pageVersusSources(page);
  check(`${label}: screen, copied report and headline equal the sources`, found.length === 0, found.join('\n'));
  return outcome(exp);
}

const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const shot = async (page, name, opts = {}) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, name), ...opts });
};

// ═════════════════════════════════════════════════════════════
if (wanted('A')) {
  begin('A', '열기: 공백·한글 경로의 file://, 네트워크 차단');
  const { ctx, page } = await open();
  check('only the file itself was requested', page.requests.length === 1 && page.requests[0] === URL, page.requests.join('\n'));
  check('the script started', await page.evaluate(() => window.__bpheStarted === true));
  check('version in the page', (await page.locator('#app-version').textContent()) === `v${VERSION}`);
  check('title and language', (await page.title()) === 'BPHE 설계 계산서' && (await page.evaluate(() => document.documentElement.lang)) === 'ko');
  const csp = await page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? '');
  check('content security policy present', /default-src 'none'/.test(csp) && /connect-src 'none'/.test(csp), csp);
  check('no external resource tags', (await page.evaluate(() => document.querySelectorAll('link[href], script[src], img[src], iframe').length)) === 0);
  check('no horizontal scrolling at 1440 px', (await overflowX(page)) <= 1);
  check('no start-up warning shown', (await banner(page)) === null);
  check('22 refrigerants offered', (await page.locator('#f-cases-evaporator-ref-fluid option').count()) === 22);
  check('10 plate choices offered', (await page.locator('#f-plate-id option').count()) === 10);
  const fonts = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  note(`본문 글꼴 지정: ${fonts.slice(0, 80)}`);
  note(await compare(page, 'default evaporator'));
  await shot(page, 'A-default.png', { fullPage: true });
  await ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('B')) {
  begin('B', '외부 접속 차단: 보안 정책이 실제로 막는지');
  // online on purpose: the policy, not the missing network, has to stop these
  const { ctx, page } = await open({}, { offline: false });
  // a request that passes the policy would arrive here on its way to the network
  const left = [];
  await ctx.route(/^(https?|wss?):/, (route) => {
    left.push(route.request().url());
    return route.abort();
  });
  const refused = [];
  page.on('requestfailed', (r) => refused.push(`${r.url()} ${r.failure()?.errorText}`));
  const before = problems.length;
  const out = await page.evaluate(async () => {
    const blocked = [];
    document.addEventListener('securitypolicyviolation', (e) => blocked.push(e.violatedDirective + ' ' + e.blockedURI));
    const tried = {};
    const host = 'https://example.com/bphe-check';
    tried.fetch = await fetch(host + '?fetch').then(() => 'sent', () => 'blocked');
    tried.xhr = await new Promise((res) => {
      try {
        const x = new XMLHttpRequest();
        x.onload = () => res('sent');
        x.onerror = () => res('blocked');
        x.open('GET', host + '?xhr');
        x.send();
      } catch {
        res('blocked');
      }
    });
    tried.beacon = navigator.sendBeacon ? (navigator.sendBeacon(host + '?beacon', 'x') ? 'queued' : 'blocked') : 'blocked';
    tried.image = await new Promise((res) => {
      const im = new Image();
      im.onload = () => res('sent');
      im.onerror = () => res('blocked');
      im.src = host + '?img.png';
    });
    tried.script = await new Promise((res) => {
      const s = document.createElement('script');
      s.onload = () => res('sent');
      s.onerror = () => res('blocked');
      s.src = host + '?script.js';
      document.head.append(s);
    });
    tried.style = await new Promise((res) => {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.onload = () => res('sent');
      l.onerror = () => res('blocked');
      l.href = host + '?style.css';
      document.head.append(l);
    });
    tried.socket = await new Promise((res) => {
      try {
        const w = new WebSocket('wss://example.com/bphe-check');
        w.onopen = () => res('sent');
        w.onerror = () => res('blocked');
      } catch {
        res('blocked');
      }
    });
    tried.frame = await new Promise((res) => {
      const f = document.createElement('iframe');
      f.src = host + '?frame';
      document.body.append(f);
      setTimeout(() => res('see violations'), 300);
    });
    try {
      tried.eval = String((0, eval)('1+1'));
    } catch (e) {
      tried.eval = 'blocked (' + e.name + ')';
    }
    await new Promise((r) => {
      setTimeout(r, 300);
    });
    return { tried, blocked };
  });
  check('no request left the page', left.length === 0, left.join('\n'));
  // the browser lists a refused request before refusing it: each must end as blocked by the policy
  const outside = page.requests.filter((u) => /^(https?|wss?):/.test(u));
  const unexplained = outside.filter((u) => !refused.some((f) => f.startsWith(u + ' ') && / (csp|net::ERR_BLOCKED_BY_CSP)$/.test(f)));
  check('every attempt was stopped inside the browser', unexplained.length === 0, `${unexplained.join('\n')}\n${refused.join('\n')}`);
  for (const k of ['fetch', 'xhr', 'image', 'script', 'style', 'socket']) check(`${k} is blocked`, out.tried[k] === 'blocked', out.tried[k]);
  check('eval is blocked (the program does not need it)', /^blocked/.test(out.tried.eval), out.tried.eval);
  check('the browser reported policy violations', out.blocked.length >= 7, out.blocked.join('\n'));
  note(`차단된 시도 ${out.blocked.length}건: ${[...new Set(out.blocked.map((b) => b.split(' ')[0]))].join(', ')}; beacon ${out.tried.beacon}`);
  problems.splice(before); // the refusals above are logged by the browser as console errors: expected here
  await ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('C')) {
  begin('C', '용도 3 × 모드 3 × 유동 2 = 18조합');
  const { ctx, page } = await open();
  for (const duty of ['evaporator', 'condenser', 'liquid']) {
    await seg(page, `duty-${duty}`);
    for (const mode of ['design', 'rating', 'performance']) {
      await seg(page, `mode-${mode}`);
      for (const flow of ['counter', 'parallel']) {
        await seg(page, `flow-${flow}`);
        note(`${duty}/${mode}/${flow}: ${await compare(page, `${duty}/${mode}/${flow}`)}`);
        if (flow === 'counter' && mode === 'design') await shot(page, `C-${duty}.png`, { fullPage: true });
      }
      await seg(page, 'flow-counter');
    }
    await seg(page, 'mode-design');
  }
  await ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('D')) {
  begin('D', '냉매 22종 × 증발기·응축기');
  const { ctx, page } = await open();
  for (const duty of ['evaporator', 'condenser']) {
    await seg(page, `duty-${duty}`);
    const outcomes = [];
    for (const ref of refIndex) {
      await pick(page, `#f-cases-${duty}-ref-fluid`, ref.id);
      const res = await compare(page, `${duty} ${ref.id}`);
      outcomes.push(`${ref.id}: ${res.replace(/^필요 판 수 /, '')}`);
    }
    note(`${duty} — ${outcomes.join(' | ')}`);
    await pick(page, `#f-cases-${duty}-ref-fluid`, 'R410A');
  }
  await ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('E')) {
  begin('E', '2차 유체(물·부동액 4종·사용자 정의)와 농도');
  const { ctx, page } = await open();
  const sides = [
    ['evaporator', 'liq'],
    ['condenser', 'liq'],
    ['liquid', 'hot'],
    ['liquid', 'cold'],
  ];
  for (const [duty, block] of sides) {
    await seg(page, `duty-${duty}`);
    const id = `#f-cases-${duty}-${block}`;
    const outcomes = [];
    for (const fluid of ['MEG', 'MPG', 'MEA', 'MCA']) {
      await pick(page, `${id}-fluid`, fluid);
      for (const conc of [10, 30, 50]) {
        await fill(page, `${id}-conc`, conc);
        outcomes.push(`${fluid} ${conc}%: ${(await compare(page, `${duty}.${block} ${fluid} ${conc}%`)).replace(/^필요 판 수 /, '')}`);
      }
    }
    await pick(page, `${id}-fluid`, 'custom');
    outcomes.push(`사용자 정의: ${(await compare(page, `${duty}.${block} custom`)).replace(/^필요 판 수 /, '')}`);
    await pick(page, `${id}-fluid`, 'water');
    await settled(page);
    note(`${duty}.${block} — ${outcomes.join(' | ')}`);
  }
  await ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('F')) {
  begin('F', '판형 9종·쉐브론 각·치수 직접 입력');
  const { ctx, page } = await open();
  for (const duty of ['evaporator', 'condenser', 'liquid']) {
    await seg(page, `duty-${duty}`);
    const outcomes = [];
    for (const p of plates.plates) {
      await pick(page, '#f-plate-id', p.id);
      outcomes.push(`${p.id}: ${(await compare(page, `${duty} ${p.id}`)).replace(/^필요 판 수 /, '')}`);
    }
    await pick(page, '#f-plate-id', 'G2-530');
    for (const b of ['M', 'L']) {
      await seg(page, `beta-${b}`);
      outcomes.push(`β ${b}: ${(await compare(page, `${duty} beta ${b}`)).replace(/^필요 판 수 /, '')}`);
    }
    await seg(page, 'beta-custom');
    await fill(page, '#f-beta', 55);
    outcomes.push(`β 55°: ${(await compare(page, `${duty} beta 55`)).replace(/^필요 판 수 /, '')}`);
    await seg(page, 'beta-H');
    await settled(page);
    note(`${duty} — ${outcomes.join(' | ')}`);
  }
  // typing a dimension turns the plate into a custom one
  await seg(page, 'duty-evaporator');
  await page.locator('#plate-dims summary').click();
  await fill(page, '#f-plate-b', 2.4);
  note(`프레스 깊이 2.4 mm 직접 입력: ${await compare(page, 'custom depth')}`);
  check('the plate select switched to custom', (await page.locator('#f-plate-id').inputValue()) === 'custom');
  await fill(page, '#f-plate-area', 0.05);
  await fill(page, '#f-plate-Lht', 400);
  note(`판당 면적·유효 길이 직접 입력: ${await compare(page, 'custom area')}`);
  // picking a row of the comparison applies that plate
  await page.locator('#compare-table tbody tr', { hasText: 'G4-700' }).click();
  await settled(page);
  check('clicking a comparison row applies the plate', (await page.locator('#f-plate-id').inputValue()) === 'G4-700');
  note(`비교표에서 G4-700 선택: ${await compare(page, 'picked plate')}`);
  await ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('G')) {
  begin('G', '조건 지정 방식과 단위');
  const { ctx, page } = await open();
  const heroN = () => page.evaluate(() => document.querySelector('#hero-value').textContent.trim());
  // evaporator: basis, given, inlet/outlet kinds
  const n0 = await heroN();
  for (const unit of ['RT', 'kcalh', 'kW']) {
    await pick(page, '#f-cases-evaporator-Qunit', unit);
    await compare(page, `evaporator Q unit ${unit}`);
    check(`duty unit ${unit}: the same exchanger`, (await heroN()) === n0, `${await heroN()} vs ${n0}`);
  }
  check('duty value is back to exactly 50 kW after the round trip', (await page.locator('#f-cases-evaporator-Q').inputValue()) === '50', await page.locator('#f-cases-evaporator-Q').inputValue());
  await seg(page, 'f-cases-evaporator-liq-given-flow');
  note(`증발기 2차측 유량 지정: ${await compare(page, 'evaporator given flow')}`);
  const flow0 = await page.locator('#f-cases-evaporator-liq-flow').inputValue();
  for (const unit of ['lmin', 'kgh', 'kgs', 'm3h']) {
    await pick(page, '#f-cases-evaporator-liq-flowUnit', unit);
    await compare(page, `evaporator flow unit ${unit}`);
    check(`flow unit ${unit}: the same exchanger`, (await heroN()) === n0, `${await heroN()} vs ${n0}`);
  }
  check('flow value is back to the starting number after the round trip', (await page.locator('#f-cases-evaporator-liq-flow').inputValue()) === flow0, `${await page.locator('#f-cases-evaporator-liq-flow').inputValue()} vs ${flow0}`);
  await seg(page, 'f-cases-evaporator-liq-given-Tout');
  for (const basis of ['hot', 'cold', 'Q']) {
    await pick(page, '#f-cases-evaporator-basis', basis);
    note(`증발기 열량 기준 ${basis}: ${await compare(page, `evaporator basis ${basis}`)}`);
    if (basis === 'cold') {
      for (const unit of ['kgh', 'kgs']) {
        await pick(page, '#f-cases-evaporator-ref-mdotUnit', unit);
        await compare(page, `evaporator refrigerant flow unit ${unit}`);
      }
    }
  }
  await pick(page, '#f-cases-evaporator-ref-inlet', 'Tliq');
  note(`증발기 입구를 팽창밸브 전 액온도로: ${await compare(page, 'evaporator inlet Tliq')}`);
  await pick(page, '#f-cases-evaporator-ref-inlet', 'x');
  await pick(page, '#f-cases-evaporator-ref-outlet', 'x');
  note(`증발기 출구 건도 지정(만액식): ${await compare(page, 'evaporator outlet x')}`);
  await pick(page, '#f-cases-evaporator-ref-outlet', 'SH');
  // condenser
  await seg(page, 'duty-condenser');
  for (const inlet of ['SH', 'sat', 'T']) {
    await pick(page, '#f-cases-condenser-ref-inlet', inlet);
    note(`응축기 입구 ${inlet}: ${await compare(page, `condenser inlet ${inlet}`)}`);
  }
  await pick(page, '#f-cases-condenser-ref-outlet', 'x');
  note(`응축기 출구 건도 지정: ${await compare(page, 'condenser outlet x')}`);
  await pick(page, '#f-cases-condenser-ref-outlet', 'SC');
  for (const basis of ['cold', 'hot', 'Q']) {
    await pick(page, '#f-cases-condenser-basis', basis);
    note(`응축기 열량 기준 ${basis}: ${await compare(page, `condenser basis ${basis}`)}`);
  }
  // liquid
  await seg(page, 'duty-liquid');
  for (const basis of ['hot', 'cold', 'Q']) {
    await pick(page, '#f-cases-liquid-basis', basis);
    note(`액–액 열량 기준 ${basis}: ${await compare(page, `liquid basis ${basis}`)}`);
  }
  await seg(page, 'f-cases-liquid-hot-given-flow');
  await seg(page, 'f-cases-liquid-cold-given-flow');
  note(`액–액 양쪽 유량 지정: ${await compare(page, 'liquid both flows')}`);
  // limits, margin, fouling, even counts, advanced
  await seg(page, 'duty-evaporator');
  await fill(page, '#f-margin', 25);
  await fill(page, '#f-cases-evaporator-liq-foul', 0.00009);
  await fill(page, '#f-cases-evaporator-liq-dpMax', 30);
  await fill(page, '#f-cases-evaporator-ref-dpMax', 20);
  note(`여유율 25 %, 오염계수, 압력강하 한도: ${await compare(page, 'limits')}`);
  await page.locator('#f-evenOnly').click();
  note(`짝수 판만 ${(await page.locator('#f-evenOnly').isChecked()) ? '켬' : '끔'}: ${await compare(page, 'even only toggled')}`);
  await page.locator('#advanced summary').click();
  await fill(page, '#f-adv-hCold', 0.7);
  await fill(page, '#f-adv-dpHot', 1.3);
  await fill(page, '#f-adv-xDryout', 0.85);
  await pick(page, '#f-adv-outer', 'cold');
  note(`보정계수·드라이아웃·바깥 채널: ${await compare(page, 'advanced')}`);
  await ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('H')) {
  begin('H', '잘못된 입력: 빈칸, 0, 음수, 지나치게 큰 값·작은 값, 글자');
  // the last two are the ends of what a number field can hold: 1e308 overflows when a unit is
  // changed (kPa to Pa), 1e-320 is a number below the smallest normal one
  const BAD_VALUES = ['', '0', '-5', '1e9', '0.0000001', '1e308', '1e-320'];
  const { ctx, page } = await open();
  const outcomes = {};
  for (const [duty, mode] of [
    ['evaporator', 'design'],
    ['condenser', 'rating'],
    ['liquid', 'performance'],
  ]) {
    await seg(page, `duty-${duty}`);
    await seg(page, `mode-${mode}`);
    await page.evaluate(() => {
      for (const d of document.querySelectorAll('#inputs details')) d.open = true;
    });
    await settled(page);
    const fields = await page.evaluate(() => [...document.querySelectorAll('#inputs input[type=number]')].filter((e) => e.getClientRects().length).map((e) => e.id));
    let n = 0;
    for (const id of fields) {
      const sel = '#' + id.replace(/([()])/g, '\\$1');
      const original = await page.locator(sel).inputValue();
      for (const bad of BAD_VALUES) {
        await fill(page, sel, bad);
        const res = await compare(page, `${duty}/${mode} ${id}="${bad}"`);
        const kind = res.startsWith('거절') ? '거절' : '계산';
        outcomes[kind] = (outcomes[kind] ?? 0) + 1;
        n++;
      }
      await fill(page, sel, original);
    }
    await settled(page);
    check(`${duty}/${mode}: the example result is back after restoring every field`, (await banner(page)) === null);
    note(`${duty}/${mode}: 숫자 입력란 ${fields.length}개 × ${BAD_VALUES.length}가지 잘못된 값 = ${n}회`);
  }
  note(`결과: ${Object.entries(outcomes).map(([k, v]) => `${k} ${v}회`).join(', ')} (모두 소스 계산과 같은 판정)`);
  // what a number field does with text
  await seg(page, 'duty-evaporator');
  await seg(page, 'mode-design');
  for (const typed of ['abc', '12,5', '１２', '1e', '--3', '3.5.2', '1 2']) {
    await page.locator('#f-cases-evaporator-liq-Tin').fill('');
    await page.locator('#f-cases-evaporator-liq-Tin').pressSequentially(typed);
    const res = await compare(page, `typed "${typed}"`);
    note(`입구 온도에 "${typed}" 입력 → 칸의 값 "${await page.locator('#f-cases-evaporator-liq-Tin').inputValue()}" → ${res.slice(0, 60)}`);
  }
  await fill(page, '#f-cases-evaporator-liq-Tin', 12);
  // contradictions
  await fill(page, '#f-cases-evaporator-ref-Tsat', 9);
  note(`증발온도 9 °C (출구 7 °C보다 높음): ${await compare(page, 'temperature cross')}`);
  await fill(page, '#f-cases-evaporator-ref-Tsat', 2);
  await fill(page, '#f-cases-evaporator-liq-Tout', 14);
  note(`2차측 출구가 입구보다 높음: ${await compare(page, 'reversed liquid temperatures')}`);
  await fill(page, '#f-cases-evaporator-liq-Tout', -2);
  note(`물 출구 −2 °C: ${await compare(page, 'water below freezing')}`);
  await fill(page, '#f-cases-evaporator-liq-Tout', 7);
  await page.locator('#plate-dims').evaluate((d) => (d.open = true));
  await fill(page, '#f-plate-Nmin', 50);
  await fill(page, '#f-plate-Nmax', 20);
  note(`최소 판 수 > 최대 판 수: ${await compare(page, 'Nmin > Nmax')}`);
  await ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('I')) {
  begin('I', '내보내기: 결과 복사, 계산서 저장, 인쇄');
  const { ctx, page } = await open();
  const text = await clipboardText(page);
  check('copy puts a tab-separated report on the clipboard', text.split('\n').length > 40 && text.includes('\t') && text.startsWith(`BPHE 설계 계산서 v${VERSION}`), text.slice(0, 120));
  check('copy confirms with a message', /복사했습니다/.test(await page.locator('#toast').textContent()));
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btn-save')]);
  const savedPath = join(folder, '저장한 계산서.html');
  await dl.saveAs(savedPath);
  const saved = readFileSync(savedPath, 'utf8');
  check('the saved file has an ASCII name ending in .html', /^BPHE-design-sheet-\d{8}\.html$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  check('the saved report holds no script and no external address', !/<script/i.test(saved) && !/(src|href)=["']https?:/i.test(saved));
  check('the saved report holds the result and the charts', saved.includes('필요 판 수') && (saved.match(/<svg/g) || []).length >= 3);
  note(`계산서 저장: ${dl.suggestedFilename()}, ${(saved.length / 1024).toFixed(0)} KB, 스크립트 없음`);
  await ctx.close();

  // the saved report opens by itself, offline
  const rep = await open({ viewport: { width: 1000, height: 900 } }, { url: pathToFileURL(savedPath).href, wait: false });
  await rep.page.waitForTimeout(300);
  check('saved report: only the file itself was requested', rep.page.requests.length === 1, rep.page.requests.join('\n'));
  check('saved report: no horizontal scrolling', (await overflowX(rep.page)) <= 1);
  check('saved report: headline present', /^\d+$/.test(await rep.page.locator('#hero-value').textContent()));
  await rep.page.emulateMedia({ media: 'print' });
  const pdf = await rep.page.pdf({ format: 'A4' });
  check('saved report prints (PDF made)', pdf.length > 20000, `${pdf.length} bytes`);
  note(`저장한 계산서를 오프라인에서 다시 열어 인쇄(PDF ${(pdf.length / 1024).toFixed(0)} KB)까지 확인`);
  await shot(rep.page, 'I-saved-report.png', { fullPage: true });
  await rep.ctx.close();

  // the main page prints too
  const pr = await open();
  await pr.page.emulateMedia({ media: 'print' });
  const pdf2 = await pr.page.pdf({ format: 'A4' });
  check('the program page prints (PDF made)', pdf2.length > 20000);
  await pr.ctx.close();

  // clipboard refused by the browser: the fallback or a clear message, never an error
  const noClip = await open({}, {
    init: () => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')), readText: () => Promise.resolve('') }, configurable: true });
    },
  });
  await noClip.page.click('#btn-copy');
  await noClip.page.waitForTimeout(300);
  const msg = await noClip.page.locator('#toast').textContent();
  check('copy without clipboard permission ends with a message', /복사했습니다|복사하지 못했습니다/.test(msg), msg);
  note(`클립보드가 막힌 브라우저에서: "${msg}"`);
  await noClip.ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('J')) {
  begin('J', '입력값 보존: 새로 고침, 되돌리기, 깨진 저장값');
  const { ctx, page } = await open();
  await seg(page, 'duty-condenser');
  await seg(page, 'mode-rating');
  await fill(page, '#f-N', 56);
  await pick(page, '#f-cases-condenser-ref-fluid', 'R32');
  await fill(page, '#f-cases-condenser-liq-Tin', 28.5);
  const before = await compare(page, 'before reload');
  const state1 = await storedState(page);
  await page.reload({ waitUntil: 'load' });
  const after = await compare(page, 'after reload');
  check('reload keeps the inputs', (await storedState(page)) === state1);
  check('reload shows the same result', before === after, `${before} / ${after}`);
  check('reload keeps the visible fields', (await page.locator('#f-N').inputValue()) === '56' && (await page.locator('#f-cases-condenser-ref-fluid').inputValue()) === 'R32' && (await page.locator('#duty-condenser').isChecked()));
  await page.click('#btn-reset');
  check('reset asks once more', /한 번 더|다시/.test(await page.locator('#btn-reset').textContent()), await page.locator('#btn-reset').textContent());
  await page.click('#btn-reset');
  await settled(page);
  const def = JSON.stringify(defaultState(base.plateRecords));
  check('reset restores the example values', (await storedState(page)) === def);
  note(`새로 고침 뒤 같은 결과: ${after}`);

  // whatever is in the browser storage, the page starts
  const bad = {
    'not JSON': '{"duty": ',
    'null': 'null',
    'a number': '42',
    'an array': '[1,2,3]',
    'an empty object': '{}',
    'unknown choices': JSON.stringify({ duty: 'reactor', mode: 'guess', flow: 'sideways', betaSel: 'Z', beta: 'steep', N: 'many', cases: { evaporator: { basis: 7, liq: { fluid: 'lava', flowUnit: '', given: [] }, ref: { fluid: 'R999', inlet: {}, outlet: null } } }, plate: { id: 'G9-999', W: 'wide' }, adv: 'none' }),
    'wrong types': JSON.stringify({ ...JSON.parse(def), cases: 5, plate: 'x', adv: [], N: {}, margin: 'ten' }),
    'numbers as text': def.replace(/:(-?\d+(\.\d+)?)([,}])/g, ':"$1"$3'),
    'prototype keys': '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"duty":"condenser"}',
    'a very long text': JSON.stringify({ duty: 'x'.repeat(200000) }),
  };
  for (const [name, value] of Object.entries(bad)) {
    await page.evaluate(([k, v]) => localStorage.setItem(k, v), [STORAGE_KEY, value]);
    await page.reload({ waitUntil: 'load' });
    await settled(page);
    check(`stored "${name}": the page starts`, await page.evaluate(() => window.__bpheStarted === true && document.querySelector('#hero-value').textContent.trim() !== '–'));
    const res = await compare(page, `stored ${name}`);
    check(`stored "${name}": a result or a plain message`, !!res);
    check(`stored "${name}": nothing leaked into object prototypes`, await page.evaluate(() => ({}).polluted === undefined));
  }
  note(`깨진 저장값 ${Object.keys(bad).length}종 모두에서 정상 시작`);
  await ctx.close();

  // a browser that refuses storage (private mode, policy)
  const blocked = await open({}, {
    init: () => {
      const deny = () => {
        throw new DOMException('denied', 'SecurityError');
      };
      Storage.prototype.getItem = deny;
      Storage.prototype.setItem = deny;
      Storage.prototype.removeItem = deny;
    },
  });
  check('storage refused: the page still calculates', /^\d+$/.test(await blocked.page.locator('#hero-value').textContent()));
  await seg(blocked.page, 'duty-liquid');
  await settled(blocked.page);
  check('storage refused: changing inputs still works', (await banner(blocked.page)) === null && /^\d+$/.test(await blocked.page.locator('#hero-value').textContent()));
  note('저장소를 막은 브라우저에서도 계산 동작');
  await blocked.ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('K')) {
  begin('K', '화면 크기·테마: 휴대폰, 태블릿, 넓은 화면, 어두운 테마');
  const layouts = [
    ['phone 390×844', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ['small phone 320×568', { viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ['tablet 820×1180', { viewport: { width: 820, height: 1180 }, hasTouch: true }],
    ['laptop 1280×720', { viewport: { width: 1280, height: 720 } }],
    ['wide 1920×1080', { viewport: { width: 1920, height: 1080 } }],
    ['dark 1440×900', { colorScheme: 'dark' }],
    ['reduced motion', { reducedMotion: 'reduce' }],
    ['forced colours', { forcedColors: 'active' }],
  ];
  for (const [name, opts] of layouts) {
    const { ctx, page } = await open(opts);
    for (const duty of ['evaporator', 'condenser', 'liquid']) {
      await seg(page, `duty-${duty}`);
      await settled(page);
      const over = await overflowX(page);
      check(`${name}, ${duty}: no horizontal scrolling`, over <= 1, `${over} px`);
      const clipped = await page.evaluate(() => {
        const out = [];
        for (const el of document.querySelectorAll('#results .tile, #summary, .card-head h2, .btn')) {
          const r = el.getBoundingClientRect();
          if (r.width && (r.right > document.documentElement.clientWidth + 1 || r.left < -1)) out.push(el.id || el.className);
        }
        return out;
      });
      check(`${name}, ${duty}: nothing sticks out of the screen`, clipped.length === 0, clipped.join(', '));
      await page.evaluate(() => {
        for (const d of document.querySelectorAll('details')) d.open = true;
      });
      await settled(page);
      const out = await stickingOut(page);
      check(`${name}, ${duty}: with every section opened, nothing leaves its card or the window`, out.length === 0, out.join('\n'));
    }
    if (name.startsWith('dark')) {
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      check('dark scheme is applied', /rgb\((\d+), (\d+), (\d+)\)/.test(bg) && bg.match(/\d+/g).every((v) => Number(v) < 60), bg);
    }
    if (name.startsWith('phone')) {
      const jump = page.locator('#jump');
      check('phone: the jump-to-result button is shown', await jump.isVisible());
      await jump.click();
      await page.waitForTimeout(900);
      check('phone: it scrolls to the result', (await page.evaluate(() => document.querySelector('#results').getBoundingClientRect().top)) < 200);
    }
    await shot(page, `K-${name.replace(/[^a-z0-9]+/gi, '-')}.png`);
    await ctx.close();
  }
  note(`${layouts.length}가지 화면 × 3용도에서 가로 넘침 없음`);
}

// ═════════════════════════════════════════════════════════════
if (wanted('L')) {
  begin('L', '키보드와 화면낭독기 기본 요건');
  const { ctx, page } = await open();
  const unlabeled = await page.evaluate(() =>
    [...document.querySelectorAll('#inputs input, #inputs select, button')]
      .filter((e) => {
        if (e.tagName === 'BUTTON') return !e.textContent.trim() && !e.getAttribute('aria-label');
        if (e.getAttribute('aria-label') || e.getAttribute('aria-labelledby')) return false;
        if (e.id && document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) return false;
        return !e.closest('label');
      })
      .map((e) => e.id || e.outerHTML.slice(0, 60)),
  );
  check('every control has a label', unlabeled.length === 0, unlabeled.join(', '));
  const dup = await page.evaluate(() => {
    const seen = new Map();
    for (const e of document.querySelectorAll('[id]')) seen.set(e.id, (seen.get(e.id) ?? 0) + 1);
    return [...seen].filter(([, n]) => n > 1).map(([id]) => id);
  });
  check('no duplicate ids', dup.length === 0, dup.join(', '));
  // keyboard only: move through the form and change a value
  await page.locator('#duty-evaporator').focus();
  await page.keyboard.press('ArrowRight');
  await settled(page);
  check('arrow keys switch the duty', await page.locator('#duty-condenser').isChecked());
  await page.keyboard.press('ArrowLeft');
  await settled(page);
  const reached = new Set();
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    reached.add(await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName));
  }
  check('Tab reaches the inputs in order', reached.has('f-cases-evaporator-Q') && reached.has('f-cases-evaporator-liq-Tin') && reached.has('f-plate-id'), [...reached].slice(0, 30).join(' '));
  const invisibleFocus = await page.evaluate(() => {
    const el = document.querySelector('#f-cases-evaporator-Q');
    el.focus();
    const s = getComputedStyle(el);
    return s.outlineStyle === 'none' && s.boxShadow === 'none';
  });
  check('the focused field is marked', !invisibleFocus);
  // charts by keyboard
  await page.locator('#tq-chart svg').focus();
  await page.keyboard.press('Home');
  const tip = await page.evaluate(() => {
    const t = document.querySelector('#tq-chart .tooltip');
    return t && !t.hidden ? t.innerText.replace(/\n/g, ' / ') : null;
  });
  check('the chart can be read with the keyboard', !!tip && /°C/.test(tip), tip);
  check('every chart offers a table view', (await page.evaluate(() => [...document.querySelectorAll('#tq-chart, #scan-margin, #scan-dp')].every((c) => c.querySelector('details.table-view table tbody tr')))) === true);
  note(`키보드로 읽은 선도 값: ${tip}`);
  await ctx.close();
}

// ═════════════════════════════════════════════════════════════
if (wanted('M')) {
  begin('M', '스크립트가 꺼졌거나 깨졌을 때의 안내');
  const off = await open({ javaScriptEnabled: false }, { wait: false });
  const text = await off.page.locator('noscript').first().textContent();
  check('JavaScript off: an explanation is shown', /자바스크립트/.test(text ?? ''), text);
  await off.ctx.close();

  // the same file with a script that fails at once: the start-up guard must speak up
  const html = readFileSync(FILE, 'utf8');
  const at = html.lastIndexOf('<script>\n');
  const brokenPath = join(folder, '깨진 사본.html');
  writeFileSync(brokenPath, html.slice(0, at) + '<script>\nthrow new Error("deliberately broken");\n' + html.slice(at + '<script>\n'.length));
  const before = problems.length;
  const broken = await open({}, { url: pathToFileURL(brokenPath).href, wait: false });
  await broken.page.waitForTimeout(2200);
  const said = await banner(broken.page);
  check('broken script: the page says that it could not start', !!said && /시작|브라우저|열리지/.test(said), said);
  note(`스크립트가 실행되지 못하면: "${(said ?? '').slice(0, 90)}"`);
  problems.splice(before); // the deliberate error
  await broken.ctx.close();
}

if (wanted('N')) {
  begin('N', '입력 오류 상태의 복사·저장, 계산 도중의 저장 (독립 검토에서 나온 항목)');
  const toastText = (page) => page.evaluate(() => (document.querySelector('#toast').hidden ? null : document.querySelector('#toast').textContent));
  const busy = (page) =>
    page.evaluate(() => ['#scan-card', '#angle-card', '#compare-card'].filter((s) => !document.querySelector(s).hidden && /계산 중/.test(document.querySelector(s).textContent)).length);
  const Tin = '#f-cases-evaporator-liq-Tin';

  // 1. with an input error on screen the old result must not leave the page unmarked
  {
    const { ctx, page } = await open();
    const good = await clipboardText(page);
    check('a valid result can be copied', /필요 판 수/.test(good), good.slice(0, 80));
    await fill(page, Tin, '');
    await page.waitForFunction(() => !document.querySelector('#banner').hidden, null, { timeout: 5000 });
    check('the earlier result stays on screen, greyed', await page.evaluate(() => document.querySelector('#results').classList.contains('stale')));
    await page.evaluate(() => navigator.clipboard.writeText('(untouched)'));
    await page.click('#btn-copy');
    await page.waitForTimeout(500);
    check('copy is refused while the inputs are in error', (await page.evaluate(() => navigator.clipboard.readText())) === '(untouched)');
    const said = await toastText(page);
    check('and the page says why', /이전 입력/.test(said ?? ''), said);
    const dl = await Promise.race([page.waitForEvent('download', { timeout: 1500 }).catch(() => null), page.click('#btn-save').then(() => page.waitForTimeout(1500)).then(() => null)]);
    check('save is refused while the inputs are in error', dl === null);
    check('and the page says why (save)', /이전 입력/.test((await toastText(page)) ?? ''));
    await fill(page, Tin, '12');
    await compare(page, 'after the input is corrected');
    await ctx.close();
  }

  // 2 and 3 need the background work (plate-count scan, plate comparison) to be slow enough to
  // interrupt: every zero-delay timer of the page takes 120 ms here.
  const slow = () => {
    const real = window.setTimeout;
    window.setTimeout = (fn, ms, ...rest) => real(fn, ms ? ms : 120, ...rest);
  };

  // 2. an input error that arrives while the scan of the previous result is running
  {
    const { ctx, page } = await open({}, { init: slow });
    check('nothing is running before the change', (await busy(page)) === 0);
    await fill(page, Tin, '13');
    await page.waitForFunction(() => /계산 중/.test(document.querySelector('#scan-card').textContent), null, { timeout: 5000, polling: 20 });
    await fill(page, Tin, '');
    await page.waitForFunction(() => !document.querySelector('#banner').hidden, null, { timeout: 5000 });
    const during = await busy(page);
    note(`입력 오류가 난 순간 "계산 중"이던 카드 ${during}개`);
    check('the error arrived while the background work was running', during > 0);
    const finished = await page
      .waitForFunction(() => !/계산 중/.test(['#scan-card', '#angle-card', '#compare-card'].map((s) => document.querySelector(s).textContent).join(' ')), null, { timeout: 30000 })
      .then(() => true, () => false);
    check('the interrupted scan and comparisons finish instead of saying "계산 중" for good', finished);
    check('the scan chart and all nine comparison rows are there', (await page.locator('#scan-margin svg').count()) === 1 && (await page.locator('#compare-table tbody tr').count()) === plates.plates.length);
    check('the angle comparison is complete too', (await page.locator('#angle-table tbody tr.clickable').count()) === ANGLE_SWEEP.length && (await page.locator('#angle-main svg, #angle-dp svg').count()) === 2);
    check('the result is still marked as belonging to earlier inputs', await page.evaluate(() => document.querySelector('#results').classList.contains('stale') && !document.querySelector('#banner').hidden));
    await ctx.close();
  }

  // 3. saving while the background work is still running
  {
    const { ctx, page } = await open({}, { init: slow });
    check('nothing is running before the change', (await busy(page)) === 0);
    await fill(page, Tin, '13');
    await page.waitForFunction(() => /계산 중/.test(document.querySelector('#scan-card').textContent), null, { timeout: 5000, polling: 20 });
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.click('#btn-save')]);
    const saved = readFileSync(await dl.path(), 'utf8');
    check('a sheet saved during the calculation does not say "계산 중"', !/계산 중/.test(saved), (saved.match(/.{0,60}계산 중.{0,60}/) || [''])[0]);
    const sheet = await ctx.newPage();
    await sheet.setContent(saved);
    check('the saved sheet holds the scan chart and all nine comparison rows', (await sheet.locator('#scan-margin svg').count()) === 1 && (await sheet.locator('#compare-table tbody tr').count()) === plates.plates.length);
    check('the saved sheet holds the whole angle comparison', (await sheet.locator('#angle-table tbody tr').count()) === ANGLE_SWEEP.length && (await sheet.locator('#angle-main svg, #angle-dp svg').count()) === 2 && (await sheet.locator('#angle-note').textContent()).length > 10);
    await sheet.close();
    check('the page itself is finished too', (await busy(page)) === 0);
    await compare(page, 'after saving during the calculation');
    await ctx.close();
  }
}

// ═════════════════════════════════════════════════════════════
if (wanted('O')) {
  begin('O', '극단값과 가장 좁은 화면 (무작위 조작 회차와 극단값 전수 점검에서 나온 항목)');
  const svgTrouble = (page) =>
    page.evaluate(() => {
      const bad = [];
      for (const e of document.querySelectorAll('svg, svg *')) {
        for (const a of e.attributes) if (/NaN|Infinity|undefined/.test(a.value)) bad.push(`<${e.tagName} ${a.name}="${a.value.slice(0, 40)}">`);
      }
      return bad.slice(0, 5);
    });
  const chartTexts = (page, host) => page.evaluate((h) => [...document.querySelectorAll(`${h} svg text`)].map((t) => t.textContent), host);

  // 1. an allowed pressure drop far above the curves: named at the edge, the axis stays with the curves
  {
    const { ctx, page } = await open();
    const before = (await chartTexts(page, '#scan-dp')).filter((t) => /^[\d,.]+$/.test(t)).map((t) => Number(t.replace(/,/g, '')));
    await fill(page, '#f-cases-evaporator-liq-dpMax', 9000);
    await compare(page, 'allowed pressure drop 9000 kPa');
    const texts = await chartTexts(page, '#scan-dp');
    check('the far-away limit is named at the top edge of the chart', texts.some((t) => /허용 9,000 kPa ↑$/.test(t)), texts.join(' | '));
    const after = texts.filter((t) => /^[\d,.]+$/.test(t)).map((t) => Number(t.replace(/,/g, '')));
    check('the pressure axis still ends where the curves end', Math.max(...after) <= Math.max(...before) * 1.5 && Math.max(...after) < 1000, `axis numbers before ${before.join(' ')} | after ${after.join(' ')}`);
    check('no chart coordinate is NaN', (await svgTrouble(page)).length === 0, (await svgTrouble(page)).join(' '));
    await shot(page.locator('#scan-card'), 'O-far-limit.png');
    await fill(page, '#f-cases-evaporator-liq-dpMax', 0.5);
    await compare(page, 'allowed pressure drop 0.5 kPa');
    const tile = await page.evaluate(() => [...document.querySelectorAll('#tiles .tile')].map((t) => t.textContent).find((t) => /고온측 압력강하/.test(t)));
    check('a limit below 1 kPa is shown with its decimal', /허용 0\.5 kPa의/.test(tile ?? ''), tile);
    await ctx.close();
  }

  // 2. the largest and smallest numbers in the fields where they did harm
  {
    const { ctx, page } = await open();
    for (const [duty, fields] of [
      ['evaporator', ['liq-dpMax', 'ref-dpMax']],
      ['condenser', ['liq-dpMax', 'ref-dpMax']],
      ['liquid', ['hot-dpMax', 'cold-dpMax']],
    ]) {
      await seg(page, `duty-${duty}`);
      await settled(page);
      for (const f of fields) {
        const sel = `#f-cases-${duty}-${f}`;
        const original = await page.locator(sel).inputValue();
        for (const [typed, pattern] of [
          ['1e308', /허용 압력강하: 0 ~ 10000 범위/],
          ['10001', /허용 압력강하: 0 ~ 10000 범위/],
          ['1e-320', /0\.01 kPa 이상/],
        ]) {
          await fill(page, sel, typed);
          await compare(page, `${duty} ${f} = ${typed}`);
          const said = await banner(page);
          check(`${duty} ${f} = ${typed}: refused with a message that says what to type`, pattern.test(said ?? ''), said);
          check(`${duty} ${f} = ${typed}: the charts hold no NaN`, (await svgTrouble(page)).length === 0, (await svgTrouble(page)).join(' '));
        }
        await fill(page, sel, '');
        await compare(page, `${duty} ${f} empty`);
        check(`${duty} ${f} empty: no limit, a result`, (await banner(page)) === null);
        await fill(page, sel, original);
      }
    }
    // a liquid the user describes
    await seg(page, 'duty-liquid');
    await pick(page, '#f-cases-liquid-hot-fluid', 'custom');
    await compare(page, 'user-defined liquid');
    for (const [key, typed, pattern] of [
      ['cp', '1e15', /사용자 정의 액체 비열: 0\.01 ~ 100 범위/],
      ['cp', '1e308', /사용자 정의 액체 비열/],
      ['rho', '1e308', /사용자 정의 액체 밀도/],
      ['k', '1e-320', /사용자 정의 액체 열전도도/],
      ['mu1', '1e308', /사용자 정의 액체 점도 1/],
      ['mu2', '1e-320', /사용자 정의 액체 점도 2: .*점도가 일정하면 비워 두세요/],
      ['mu2', '1e308', /사용자 정의 액체 점도 2/],
      ['T2', '1e308', /사용자 정의 액체 점도 2의 온도/],
    ]) {
      const sel = `#f-cases-liquid-hot-custom-${key}`;
      const original = await page.locator(sel).inputValue();
      await fill(page, sel, typed);
      await compare(page, `user-defined liquid ${key} = ${typed}`);
      const said = await banner(page);
      check(`user-defined liquid ${key} = ${typed}: refused, naming the field`, pattern.test(said ?? ''), said);
      await fill(page, sel, original);
    }
    // two viscosity points that no liquid has
    await fill(page, '#f-cases-liquid-hot-custom-mu1', 0.001);
    await fill(page, '#f-cases-liquid-hot-custom-T1', 20);
    await fill(page, '#f-cases-liquid-hot-custom-mu2', 10000000);
    await fill(page, '#f-cases-liquid-hot-custom-T2', 21);
    await compare(page, 'viscosity 0.001 and 1e7 mPa·s one kelvin apart');
    check('impossible viscosity points are refused', /비현실적으로 큽니다/.test((await banner(page)) ?? ''), await banner(page));
    await ctx.close();
  }

  // 3. the plate summary and the sketch show nothing computed from a refused dimension
  {
    const { ctx, page } = await open();
    await page.locator('#plate-dims').evaluate((d) => (d.open = true));
    const facts = () => page.evaluate(() => document.querySelector('#geom-facts').textContent);
    const sketch = () => page.locator('#plate-sketch svg').count();
    check('the example plate has a summary and a sketch', /판당 전열면적/.test(await facts()) && (await sketch()) === 1, await facts());
    for (const [id, typed] of [['f-plate-W', '1e308'], ['f-plate-W', '5000'], ['f-plate-area', '40'], ['f-plate-b', '1e-320'], ['f-plate-Lp', '']]) {
      const original = await page.locator('#' + id).inputValue();
      await fill(page, '#' + id, typed);
      await compare(page, `${id} = "${typed}"`);
      const text = await facts();
      check(`${id} = "${typed}": the summary says the dimensions need checking`, text === '치수확인 필요', text);
      check(`${id} = "${typed}": no sketch is drawn from it`, (await sketch()) === 0);
      await fill(page, '#' + id, original);
    }
    await settled(page);
    check('the summary and the sketch are back', /판당 전열면적/.test(await facts()) && (await sketch()) === 1);
    // a count range that is wrong concerns the calculation, not the drawing
    await fill(page, '#f-plate-Nmin', '');
    await compare(page, 'no smallest plate count');
    check('an empty plate-count range leaves the summary and the sketch alone', /판당 전열면적/.test(await facts()) && (await sketch()) === 1);
    await ctx.close();
  }

  // 4. the narrowest phone: everything stays inside its card, whatever the plate
  {
    const { ctx, page } = await open({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    const inside = async (label) => {
      await settled(page);
      const out = await stickingOut(page);
      check(`320 px, ${label}: nothing leaves its card or the window`, out.length === 0, out.join('\n'));
    };
    await page.evaluate(() => {
      for (const d of document.querySelectorAll('details')) d.open = true;
    });
    await inside('example');
    const row = await page.evaluate(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      return { facts: r('#geom-facts'), card: r('#geom-facts').width && document.querySelector('#geom-facts').closest('.card').getBoundingClientRect() };
    });
    check('320 px: the plate summary ends inside its card', row.facts.right <= row.card.right - 8, `summary ${row.facts.left.toFixed(0)}..${row.facts.right.toFixed(0)}, card ${row.card.left.toFixed(0)}..${row.card.right.toFixed(0)}`);
    await pick(page, '#f-plate-id', 'custom');
    for (const [id, v] of [['f-plate-area', 10], ['f-plate-W', 2000], ['f-plate-Lp', 3000], ['f-plate-b', 6], ['f-plate-pitch', 20]]) await fill(page, '#' + id, v);
    await compare(page, '320 px, largest plate the form accepts');
    await inside('largest plate (10.0000 m² per plate)');
    await shot(page.locator('#plate-card, .card:has(#geom-facts)').first(), 'O-320-plate.png');
    await fill(page, '#f-plate-area', 40);
    await inside('refused plate area');
    for (const duty of ['condenser', 'liquid']) {
      await seg(page, `duty-${duty}`);
      await page.evaluate(() => {
        for (const d of document.querySelectorAll('details')) d.open = true;
      });
      await inside(`${duty}, refused plate area`);
    }
    await ctx.close();
  }
  note('허용 압력강하 6칸 × 4가지, 사용자 정의 액체 8가지, 판 치수 5가지, 320 px 화면 5가지 상태');
}

// ═════════════════════════════════════════════════════════════
if (wanted('P')) {
  begin('P', '쉐브론 각 비교: 표·문장·그래프, 행으로 각 적용, 저장한 계산서');
  const angles = async (page, label) => {
    const res = await anglesVersusSources(page);
    check(`${label}: the angle card equals the sources`, res.problems.length === 0, res.problems.join('\n'));
    return res;
  };
  const rowKeys = (res) => res.shown.rows.map((r) => r.key).join(' ');
  const sweep = ANGLE_SWEEP.join(' ');
  const toastText = (page) => page.evaluate(() => (document.querySelector('#toast').hidden ? null : document.querySelector('#toast').textContent));
  const heroN = (page) => page.evaluate(() => document.querySelector('#hero-value').textContent.trim());
  const row = (page, key) => page.locator(`#angle-table tbody tr[data-key="${key}"]`);
  const rowButton = (page, key, table = 'angle-table') => page.locator(`#${table} tbody tr[data-key="${key}"] th button`);
  // the key of the row whose button has the keyboard focus, else what has it
  const focusOn = (page) =>
    page.evaluate(() => {
      const a = document.activeElement;
      const tr = a?.closest?.('tr[data-key]');
      return tr && a.tagName === 'BUTTON' ? tr.dataset.key : (a?.id || a?.tagName || null);
    });

  // 1. every duty and mode: shown for design and rating, the same rows, sentence and charts as the sources
  {
    const { ctx, page } = await open();
    for (const duty of ['evaporator', 'condenser', 'liquid']) {
      await seg(page, `duty-${duty}`);
      for (const mode of ['design', 'rating', 'performance']) {
        await seg(page, `mode-${mode}`);
        const res = await angles(page, `${duty}/${mode}`);
        check(`${duty}/${mode}: shown for design and rating only`, res.applies === (mode !== 'performance'));
        if (res.applies) {
          check(`${duty}/${mode}: the nine angles from L to H`, rowKeys(res) === sweep, rowKeys(res));
          check(`${duty}/${mode}: the present angle H 65° is marked`, res.shown.rows.find((r) => r.current)?.key === '65');
          note(`${duty}/${mode}: ${res.shown.note}`);
        }
        await compare(page, `${duty}/${mode} with the angle card`);
      }
      await seg(page, 'mode-design');
    }
    await shot(page.locator('#angle-card'), 'P-angle-liquid.png');

    // the other presets and a typed angle
    for (const [b, key] of [['M', '47.5'], ['L', '30']]) {
      await seg(page, `beta-${b}`);
      const res = await angles(page, `liquid beta ${b}`);
      check(`beta ${b}: still nine rows, ${key}° marked`, rowKeys(res) === sweep && res.shown.rows.find((r) => r.current)?.key === key, rowKeys(res));
    }
    await seg(page, 'beta-custom');
    await fill(page, '#f-beta', 52.5);
    let res = await angles(page, 'liquid beta 52.5');
    check('a typed angle is one more row, in its place', rowKeys(res) === '30 35 40 45 47.5 50 52.5 55 60 65' && res.shown.rows.find((r) => r.current)?.key === '52.5', rowKeys(res));
    await fill(page, '#f-beta', 12);
    res = await angles(page, 'liquid beta 12');
    check('an angle below the sweep comes first', res.shown.rows[0]?.key === '12' && res.shown.rows.length === 10, rowKeys(res));
    await fill(page, '#f-beta', 75);
    res = await angles(page, 'liquid beta 75');
    check('an angle above the sweep comes last', res.shown.rows.at(-1)?.key === '75' && res.shown.rows.length === 10, rowKeys(res));
    const notesOf = () => page.evaluate(() => document.querySelector('#notes-card').hidden ? '' : document.querySelector('#notes-card').textContent);
    check('liquid at 75°: no note on the two-phase equations', !/기준각 70°/.test(await notesOf()));
    await seg(page, 'duty-evaporator');
    await angles(page, 'evaporator beta 75');
    check('evaporator at 75°: the note says the two-phase equations are extrapolated', /쉐브론 각 75°는 .*기준각 70°보다 큽니다/.test(await notesOf()), await notesOf());
    await compare(page, 'evaporator beta 75');
    // an angle the form refuses: the card of the result before stays, greyed, and is not compared
    await fill(page, '#f-beta', 85);
    res = await angles(page, 'beta 85');
    check('an angle outside 10~80° is refused in words', res.applies === null && /쉐브론/.test((await banner(page)) ?? ''), await banner(page));
    await fill(page, '#f-beta', 65);
    res = await angles(page, 'beta 65 typed');
    check('65 typed by hand is the H row, not an extra one', rowKeys(res) === sweep && res.shown.rows.find((r) => r.current)?.name === 'H 65° 현재', rowKeys(res));
    await ctx.close();
  }

  // 2. a row has a button: a click anywhere in the row, Enter and Space on the button apply its angle
  {
    const { ctx, page } = await open();
    await seg(page, 'duty-liquid');
    let res = await angles(page, 'liquid design');
    const want = Object.fromEntries(res.shown.rows.map((r) => [r.key, r.cells[0]]));
    // click a preset row
    await row(page, '30').click();
    check('click on L 30°: a message says so', (await toastText(page)) === '쉐브론 각 L 30°를 적용했습니다.', await toastText(page));
    res = await angles(page, 'after picking L 30°');
    check('click on L 30°: the L button of the form is on, no typed angle shown', (await page.locator('#beta-L').isChecked()) && (await page.locator('#beta-custom-row').isHidden()));
    check('click on L 30°: the result is the plate count the row promised', (await heroN(page)) === want['30'], `${await heroN(page)} / ${want['30']}`);
    check('click on L 30°: that row is now the present one', res.shown.rows.find((r) => r.current)?.key === '30');
    await compare(page, 'after picking L 30°');
    // click a row that is no preset
    await row(page, '45').click();
    res = await angles(page, 'after picking 45°');
    check('click on 45°: "직접" is on and the field holds 45', (await page.locator('#beta-custom').isChecked()) && (await page.locator('#f-beta').inputValue()) === '45' && (await page.locator('#beta-custom-row').isVisible()), await page.locator('#f-beta').inputValue());
    check('click on 45°: the result is the plate count the row promised', (await heroN(page)) === want['45'], `${await heroN(page)} / ${want['45']}`);
    check('click on 45°: nine rows, 45° marked', rowKeys(res) === sweep && res.shown.rows.find((r) => r.current)?.key === '45', rowKeys(res));
    check('click on 45°: the message names the angle', (await toastText(page)) === '쉐브론 각 45°를 적용했습니다.', await toastText(page));
    await compare(page, 'after picking 45°');
    // keyboard: Enter on the button of a row; the row stays the element it was, so the focus stays on it
    await rowButton(page, '60').focus();
    await page.keyboard.press('Enter');
    await angles(page, 'after Enter on 60°');
    check('Enter on 60°: applied', (await page.locator('#f-beta').inputValue()) === '60' && (await heroN(page)) === want['60'], await page.locator('#f-beta').inputValue());
    check('Enter on 60°: the focus is still on the 60° row', (await focusOn(page)) === '60', await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80)));
    // Space on the next row down (Tab moves there), without scrolling the page
    await page.keyboard.press('Tab');
    const where = () => page.evaluate(() => ({ y: window.scrollY, at: window.scrollY + document.activeElement.getBoundingClientRect().top }));
    const before = await where();
    check('Tab moves to the next row', (await focusOn(page)) === '65', await focusOn(page));
    await page.keyboard.press(' ');
    await angles(page, 'after Space on H 65°');
    check('Space on H 65°: applied as the H preset', (await page.locator('#beta-H').isChecked()) && (await page.locator('#beta-custom-row').isHidden()) && (await heroN(page)) === want['65']);
    check('Space on a row does not scroll the page', spaceDidNotScroll(before, await where()), JSON.stringify([before, await where()]));
    check('Space on H 65°: the focus is still on that row', (await focusOn(page)) === '65', await focusOn(page));
    // every row is one stop for the Tab key and nothing else in the tables is one; Tab from the last row leaves the table
    const stops = await page.evaluate(() => ['angle-table', 'compare-table'].map((id) => [...document.querySelectorAll(`#${id} button, #${id} a, #${id} input, #${id} [tabindex]`)].map((e) => `${e.tagName}${e.tabIndex}`).join(' ')));
    check('the Tab stops of the two tables are the buttons of their rows', stops[0] === Array(9).fill('BUTTON0').join(' ') && stops[1] === Array(plates.plates.length).fill('BUTTON0').join(' '), stops.join(' | '));
    await page.keyboard.press('Tab');
    check('Tab from the last angle row leaves the table', await page.evaluate(() => !document.activeElement.closest('#angle-table') && document.activeElement !== document.body), await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80)));
    // the plate table next to it works the same way, and its focus is its own
    await rowButton(page, 'G4-700', 'compare-table').focus();
    await page.keyboard.press('Enter');
    await angles(page, 'after picking a plate');
    check('Enter on a plate row applies the plate', (await page.locator('#f-plate-id').inputValue()) === 'G4-700');
    check('the focus is still on the plate row, not on an angle row', (await page.evaluate(() => `${document.activeElement?.closest('table')?.id} ${document.activeElement?.closest('tr')?.dataset.key}`)) === 'compare-table G4-700', await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80)));
    await compare(page, 'after picking a plate by keyboard');
    // typing elsewhere afterwards is not disturbed by the tables being calculated anew
    await page.locator('#f-cases-liquid-hot-Tin').focus();
    await page.keyboard.press('End');
    await page.keyboard.type('.5');
    await settled(page);
    check('the focus stays in the field being typed in', (await page.evaluate(() => document.activeElement?.id)) === 'f-cases-liquid-hot-Tin', await page.evaluate(() => document.activeElement?.id));
    await compare(page, 'after typing in a field');
    await ctx.close();
  }

  // 3. rating: picking an angle keeps the plate count
  {
    const { ctx, page } = await open();
    await seg(page, 'mode-rating');
    let res = await angles(page, 'evaporator rating');
    const n = await page.locator('#f-N').inputValue();
    const marginOf = Object.fromEntries(res.shown.rows.map((r) => [r.key, r.cells[0]]));
    await row(page, '47.5').click();
    await angles(page, 'rating after picking M');
    check('rating: the M preset is on and the plate count is unchanged', (await page.locator('#beta-M').isChecked()) && (await page.locator('#f-N').inputValue()) === n, await page.locator('#f-N').inputValue());
    const tile = await page.evaluate(() => [...document.querySelectorAll('#tiles .tile')].map((t) => t.textContent.replace(/\s+/g, ' ')).find((t) => /여유율/.test(t)));
    check('rating: the margin on screen is the one the row showed', (tile ?? '').replace(/−/g, '-').includes(marginOf['47.5'].replace(/[+−]/g, (m) => (m === '+' ? '' : '-'))), `${tile} / ${marginOf['47.5']}`);
    await compare(page, 'rating after picking M');
    await shot(page.locator('#angle-card'), 'P-angle-rating.png');
    await ctx.close();
  }

  // 4. the charts of the card: readable by keyboard, nothing broken inside
  {
    const { ctx, page } = await open();
    await seg(page, 'duty-liquid');
    await angles(page, 'liquid design');
    for (const [host, pattern] of [['#angle-main', /매/], ['#angle-dp', /kPa/]]) {
      await page.locator(`${host} svg`).focus();
      await page.keyboard.press('Home');
      const tip = await page.evaluate((h) => {
        const t = document.querySelector(`${h} .tooltip`);
        return t && !t.hidden ? t.innerText.replace(/\n/g, ' / ') : null;
      }, host);
      check(`${host}: the first point read by keyboard is L 30°`, !!tip && /L 30°/.test(tip) && pattern.test(tip), tip);
      await page.keyboard.press('End');
      const last = await page.evaluate((h) => document.querySelector(`${h} .tooltip`)?.innerText.replace(/\n/g, ' / '), host);
      check(`${host}: the last point is H 65°`, /H 65°/.test(last ?? ''), last);
    }
    const ticks = await page.evaluate(() => [...document.querySelectorAll('#angle-main svg text')].map((t) => t.textContent).filter((t) => /^[\d.,]+$/.test(t)));
    check('the plate-count axis shows whole numbers only', ticks.length >= 4 && ticks.every((t) => /^[\d,]+$/.test(t)), ticks.join(' '));
    const broken = await page.evaluate(() => {
      const bad = [];
      for (const e of document.querySelectorAll('#angle-card svg, #angle-card svg *')) for (const a of e.attributes) if (/NaN|Infinity|undefined/.test(a.value)) bad.push(`<${e.tagName} ${a.name}="${a.value.slice(0, 40)}">`);
      return bad.slice(0, 4);
    });
    check('no chart coordinate is NaN', broken.length === 0, broken.join(' '));
    // a limit nothing can meet: the charts say so in words, the table says why for every angle
    await fill(page, '#f-cases-liquid-hot-dpMax', 0.02);
    const res = await angles(page, 'a limit no angle can meet');
    check('no angle meets it: the finding says so', /만족하는 것이 없습니다/.test(res.shown.note ?? ''), res.shown.note);
    check('no angle meets it: both charts show a sentence', res.shown.charts.every((c) => !c.drawn && (c.message ?? '').length > 5), JSON.stringify(res.shown.charts));
    check('no angle meets it: every row says why', res.shown.rows.every((r) => r.dim && /초과|부족|불가|밖|안 됨/.test(r.cells.at(-1))), res.shown.rows.map((r) => r.cells.at(-1)).join(' '));
    await compare(page, 'a limit no angle can meet');
    await ctx.close();
  }

  // 5. the saved sheet: the whole comparison, nothing that pretends to be a button
  {
    const { ctx, page } = await open();
    await seg(page, 'duty-condenser');
    const res = await angles(page, 'condenser design');
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btn-save')]);
    const saved = readFileSync(await dl.path(), 'utf8');
    const sheet = await ctx.newPage();
    await sheet.setContent(saved);
    const got = await sheet.evaluate(() => {
      const text = (e) => (e ? e.textContent.trim().replace(/\s+/g, ' ') : null);
      const card = document.querySelector('#angle-card');
      return {
        hidden: card.hidden,
        note: text(card.querySelector('#angle-note')),
        rows: [...card.querySelectorAll('#angle-table tbody tr')].map((tr) => [...tr.children].map(text).join('|')),
        charts: card.querySelectorAll('svg').length,
        buttons: document.querySelectorAll('#angle-card button, #compare-card button, #angle-card [role="button"], #compare-card [role="button"], table [tabindex], [aria-label*="적용"], [data-key], tr.clickable, tr.stale, [aria-busy]').length,
        hintLeft: /행을 누르면/.test(document.body.textContent),
        busy: /계산 중/.test(document.body.textContent),
        hint: text(card.querySelector('#angle-hint')),
      };
    });
    check('saved sheet: the angle card is there with its finding', !got.hidden && got.note === res.shown.note, got.note);
    check('saved sheet: the same rows as on screen', JSON.stringify(got.rows) === JSON.stringify(res.shown.rows.map((r) => [r.name, ...r.cells].join('|'))), got.rows.join('\n'));
    check('saved sheet: both charts', got.charts === 2, String(got.charts));
    check('saved sheet: rows are plain rows, and no line asks to press them', got.buttons === 0 && !got.hintLeft, `${got.buttons} / ${got.hintLeft}`);
    check('saved sheet: nothing is still being calculated', !got.busy);
    // the page keeps, unseen, every word the last column of a comparison can say; a saved sheet holds only what its rows say
    {
      const words = ['계산 중', '가능', '최소 판 수', '최소 면적', '충족', '불가', '면적 부족', '압력강하 초과', '수렴 안 됨', '온도 조건 불가', '압력 범위 밖', '물성 범위 밖', '조건 불가'];
      const count = (text, w) => text.split(w).length - 1;
      const inSheet = await sheet.evaluate(() => ['#angle-table', '#compare-table'].map((id) => ({ markup: document.querySelector(id).outerHTML, text: document.querySelector(id).textContent })));
      const more = words.filter((w) => inSheet.some((t) => count(t.markup, w) !== count(t.text, w)));
      const onPage = await page.evaluate(() => [...document.querySelectorAll('#angle-table thead th[data-room], #compare-table thead th[data-room]')].map((th) => th.dataset.room.split('\n').length));
      const boldOnPage = await page.evaluate(() => [...document.querySelectorAll('#angle-table thead th[data-best], #compare-table thead th[data-best]')].map((th) => th.dataset.best.split('\n').length));
      const kept = await sheet.evaluate(() => document.querySelectorAll('[data-room], [data-best]').length);
      // the same for the file as it was written, read as text: none of the words anywhere but in what the sheet shows,
      // and no element with one of the two lists (the stylesheet of the sheet still names the attributes in its rules)
      const shownText = await sheet.evaluate(() => document.body.textContent);
      const beyond = words.filter((w) => count(saved, w) !== count(shownText, w));
      check('saved sheet: as a file it holds none of those words but where it shows them, and neither list of the page', beyond.length === 0 && !/data-(room|best)\s*=/.test(saved) && boldOnPage.length === 2 && boldOnPage.every((n) => n === 2), `${beyond.map((w) => `${w}: ${count(saved, w)} in the file, ${count(shownText, w)} shown`).join(', ')} / on the page: ${boldOnPage.join(' ')}`);
      check('saved sheet: its tables hold no word that a row does not show (the page keeps the words, unseen, for the width of the column)', more.length === 0 && kept === 0 && onPage.length === 2 && onPage.every((n) => n === words.length), `${more.join(', ')} / cells of the sheet that keep the words: ${kept} / on the page: ${onPage.join(' ')}`);
    }
    // the last column holds words: its heading starts where the marks of its rows start, on the page and in the sheet
    {
      const starts = (p) =>
        p.evaluate(() =>
          ['#angle-table', '#compare-table'].map((id) => {
            const t = document.querySelector(id);
            const last = (tr) => tr.cells[tr.cells.length - 1];
            const words = document.createRange();
            words.selectNodeContents(last(t.tHead.rows[0]).firstChild);
            return Math.round((words.getBoundingClientRect().left - last(t.tBodies[0].rows[0]).querySelector('.tag').getBoundingClientRect().left) * 100) / 100;
          }),
        );
      const off = [...(await starts(page)), ...(await starts(sheet))];
      check('page and saved sheet: the heading of the last column of both comparisons starts where the marks of its rows start', off.length === 4 && off.every((d) => Math.abs(d) <= 1), off.join(' '));
    }
    check('saved sheet: the condenser note on the condensation equation is kept', /Longo/.test(got.hint ?? ''), got.hint);
    await sheet.close();
    await ctx.close();
  }

  // 6. narrow and dark: the card stays inside the window
  for (const [label, opts] of [
    ['360 px', { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ['320 px', { viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ['768 px dark', { viewport: { width: 768, height: 1024 }, colorScheme: 'dark' }],
    ['1920 px', { viewport: { width: 1920, height: 1080 } }],
  ]) {
    const { ctx, page } = await open(opts);
    for (const mode of ['design', 'rating']) {
      await seg(page, `mode-${mode}`);
      await angles(page, `${label} ${mode}`);
      const out = await stickingOut(page);
      check(`${label} ${mode}: nothing leaves its card or the window`, out.length === 0, out.join('\n'));
      const box = await page.evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect();
        return { card: r('#angle-card'), a: r('#angle-main'), b: r('#angle-dp'), vw: document.documentElement.clientWidth };
      });
      check(`${label} ${mode}: both charts have room`, box.a.width >= 240 && box.b.width >= 240 && box.a.height >= 150 && box.b.height >= 150 && box.card.right <= box.vw + 1, JSON.stringify([box.a.width, box.a.height, box.b.width, box.b.height]));
      // texts inside a chart must not run into each other
      const clash = await page.evaluate(() => {
        const hits = [];
        for (const host of ['#angle-main', '#angle-dp']) {
          const texts = [...document.querySelectorAll(`${host} svg text`)].filter((t) => t.textContent.trim() && !t.classList.contains('c-halo-back'));
          const boxes = texts.map((t) => ({ t: t.textContent, r: t.getBoundingClientRect() })).filter((b) => b.r.width > 0);
          for (let i = 0; i < boxes.length; i++) {
            for (let j = i + 1; j < boxes.length; j++) {
              const a = boxes[i].r;
              const b = boxes[j].r;
              const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (w > 2 && h > 2 && boxes[i].t !== boxes[j].t) hits.push(`${host}: "${boxes[i].t}" over "${boxes[j].t}"`);
            }
          }
        }
        return hits.slice(0, 4);
      });
      check(`${label} ${mode}: no chart label lies over another`, clash.length === 0, clash.join('\n'));
    }
    if (label === '360 px') await shot(page.locator('#angle-card'), 'P-angle-360.png');
    if (label === '768 px dark') await shot(page.locator('#angle-card'), 'P-angle-dark.png');
    await ctx.close();
  }
  note('용도 3 × 모드 3, 각 프리셋·직접 입력(12°, 52.5°, 75°, 85°), 행 클릭·Enter·Space, 검토 모드, 그래프 키보드 읽기, 저장한 계산서, 화면 폭 4가지');
}

if (wanted('Q')) {
  begin('Q', '계산 중에도 그대로 있는 비교표: 실제 키·마우스 입력, 화면 흔들림, 계산 전 행 (독립 검토에서 나온 항목)');
  // every zero-delay timer of the page takes 120 ms: the comparisons then stay "being calculated" long enough to look at
  const slow = () => {
    const real = window.setTimeout;
    window.setTimeout = (fn, ms, ...rest) => real(fn, ms ? ms : 120, ...rest);
  };
  const again = (page) => page.evaluate(() => document.querySelector('#f-margin').dispatchEvent(new Event('input', { bubbles: true })));
  const WATCHED_PARTS = [
    ['part: finding', '#angle-note'],
    ['part: angle table', '#angle-table'],
    ['part: a row of the angle table', '#angle-table tbody tr:nth-child(2)'],
    ['part: angle charts', '#angle-card .chart-pair'],
    ['part: hint of the angle card', '#angle-hint'],
    ['part: plate table', '#compare-table'],
  ];
  const busyTable = (page, id) => page.waitForFunction((t) => document.getElementById(t).getAttribute('aria-busy') === 'true', id, { timeout: 15000, polling: 20 }).then(() => true, () => false);
  // where the three cards are, frame by frame, from now on
  const watch = (page) =>
    page.evaluate((PARTS) => {
      const read = () => {
        const o = {};
        for (const id of ['scan-card', 'angle-card', 'compare-card']) {
          const r = document.getElementById(id).getBoundingClientRect();
          o[`${id} top`] = r.top + window.scrollY;
          o[`${id} height`] = r.height;
        }
        o['page height'] = document.documentElement.scrollHeight;
        // the parts of the two cards with a table: not judged, but named in the message, so that it says what moved
        for (const [name, selector] of PARTS) {
          const e = document.querySelector(selector);
          if (e) o[name] = e.getBoundingClientRect().height;
        }
        return o;
      };
      const first = read();
      const g = (window.__geo = { first, read, min: { ...first }, max: { ...first }, frames: 0, on: true });
      const tick = () => {
        if (!g.on) return;
        const now = read();
        for (const k of Object.keys(now)) {
          g.min[k] = Math.min(g.min[k], now[k]);
          g.max[k] = Math.max(g.max[k], now[k]);
        }
        g.frames++;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, WATCHED_PARTS);
  // What the watch saw. `most` is the widest range any of the measures went through. A page that is
  // different afterwards (other columns, another chart) may end with other heights than it began
  // with, so `beyond` says how far a measure left the range between its first and its last value:
  // that is a card that shrinks and grows again, or the other way round, on the way.
  const moved = (page) =>
    page.evaluate(() => {
      const g = window.__geo;
      g.on = false;
      const last = g.read();
      const r1 = (x) => Math.round(x * 10) / 10;
      const all = Object.keys(g.min);
      // judged are the cards and the page; their parts are only named
      const keys = all.filter((k) => !k.startsWith('part: '));
      const spans = keys.map((k) => [k, r1(g.max[k] - g.min[k])]);
      const beyond = keys.map((k) => [k, r1(Math.max(0, Math.min(g.first[k], last[k]) - g.min[k], g.max[k] - Math.max(g.first[k], last[k])))]);
      return {
        frames: g.frames,
        most: Math.max(...spans.map((x) => x[1])),
        // the same for the heights of the three cards alone (what lies above them may be another result)
        tallest: Math.max(...spans.filter((x) => /-card height$/.test(x[0])).map((x) => x[1])),
        spans: spans.filter((x) => x[1] > 0.5).map((x) => x.join(' ')).join(', '),
        beyond: Math.max(...beyond.map((x) => x[1])),
        course: all
          .filter((k) => g.max[k] - g.min[k] > 0.5)
          .map((k) => `${k} ${r1(g.first[k])} at first, ${r1(last[k])} at last, between ${r1(g.min[k])} and ${r1(g.max[k])} on the way`)
          .join('; '),
      };
    });
  const tables = (page) =>
    page.evaluate(() => {
      const text = (e) => (e ? e.textContent.trim().replace(/\s+/g, ' ') : null);
      const read = (id) => {
        const t = document.getElementById(id);
        return {
          busy: t.getAttribute('aria-busy'),
          rows: [...t.tBodies[0].rows].map((tr) => ({
            key: tr.dataset.key ?? null,
            stale: tr.classList.contains('stale'),
            current: tr.classList.contains('current'),
            name: text(tr.querySelector('th button')),
            numbers: [...tr.querySelectorAll('td')].slice(0, -1).map(text),
            verdict: text(tr.lastElementChild),
            best: !!tr.querySelector('.tag.best'),
          })),
        };
      };
      const chart = (s) => ({ svg: !!document.querySelector(`${s} svg`), busy: text(document.querySelector(`${s} p.busy`)), empty: text(document.querySelector(`${s} p.empty`)), pending: document.querySelector(s).classList.contains('pending') });
      const finding = document.querySelector('#angle-note');
      return {
        angle: read('angle-table'),
        compare: read('compare-table'),
        note: { text: text(finding), pending: finding.classList.contains('pending'), height: finding.getBoundingClientRect().height },
        charts: ['#scan-margin', '#scan-dp', '#angle-main', '#angle-dp'].map(chart),
      };
    });

  // 1. real key presses and mouse buttons on the rows
  {
    const { ctx, page } = await open();
    for (const r of await rowInputChecks(page)) check(`real input: ${r.what}`, r.ok, r.detail);
    await compare(page, 'after the checks with real input');
    await ctx.close();
  }

  // 2. the same result calculated once more: nothing moves, and while it is going on the cards say so without losing their rows
  {
    const { ctx, page } = await open({}, { init: slow });
    const before = await tables(page);
    check('settled: no row is waiting and nothing says it is being calculated', before.angle.busy === null && before.compare.busy === null && [...before.angle.rows, ...before.compare.rows].every((r) => !r.stale && r.verdict !== '계산 중') && before.charts.every((c) => c.svg && !c.busy && !c.pending) && !before.note.pending);
    await page.evaluate(() => {
      for (const tr of document.querySelectorAll('#angle-table tbody tr, #compare-table tbody tr')) tr.__kept = true;
    });
    await watch(page);
    await again(page);
    check('the comparison is calculated anew', await busyTable(page, 'angle-table'));
    await page.waitForFunction(() => document.querySelectorAll('#angle-table tbody tr:not(.stale)').length >= 3, null, { timeout: 20000, polling: 20 });
    const during = await tables(page);
    await shot(page.locator('#angle-card'), 'Q-angle-waiting.png');
    const fresh = during.angle.rows.filter((r) => !r.stale);
    const waiting = during.angle.rows.filter((r) => r.stale);
    note(`계산 도중: 각 비교 ${fresh.length}행 계산됨, ${waiting.length}행 대기; 판형 비교 ${during.compare.rows.filter((r) => r.stale).length}행 대기`);
    check('while it is calculated the angle table has all nine rows, some waiting', during.angle.rows.length === 9 && waiting.length >= 1 && fresh.length >= 3 && during.angle.busy === 'true', JSON.stringify(during.angle.rows.map((r) => [r.key, r.stale])));
    check('a waiting row says so in its last cell, keeps its name and the numbers it showed, greyed', waiting.every((r) => r.verdict === '계산 중' && !r.best && r.name === before.angle.rows.find((b) => b.key === r.key).name && JSON.stringify(r.numbers) === JSON.stringify(before.angle.rows.find((b) => b.key === r.key).numbers)), JSON.stringify(waiting[0]));
    check('a row that is calculated shows its numbers again, and none is called the best while others wait', fresh.every((r) => r.verdict !== '계산 중' && !r.best && JSON.stringify(r.numbers) === JSON.stringify(before.angle.rows.find((b) => b.key === r.key).numbers)), JSON.stringify(fresh[0]));
    check('the plate table waits with all its rows', during.compare.busy === 'true' && during.compare.rows.length === plates.plates.length && during.compare.rows.every((r) => r.stale && r.verdict === '계산 중'), JSON.stringify(during.compare.rows.map((r) => [r.key, r.stale, r.verdict])));
    check('the row of the present angle and plate stay marked', during.angle.rows.find((r) => r.current)?.key === '65' && during.compare.rows.find((r) => r.current)?.key === 'G3-530');
    check('the finding of the result before stays, greyed', during.note.pending && during.note.text === before.note.text, JSON.stringify(during.note));
    check('the charts of the angle comparison stay, greyed, under a short message', during.charts.slice(2).every((c) => c.svg && c.pending && c.busy === '계산 중' && !c.empty), JSON.stringify(during.charts.slice(2)));
    const opacity = await page.evaluate(() => {
      const tr = document.querySelector('#angle-table tbody tr.stale');
      return { cell: getComputedStyle(tr.children[1]).opacity, chart: getComputedStyle(document.querySelector('#angle-main svg')).opacity, note: getComputedStyle(document.querySelector('#angle-note')).opacity };
    });
    check('greyed means greyed on screen', Number(opacity.cell) < 0.6 && Number(opacity.chart) < 0.6 && Number(opacity.note) < 0.6, JSON.stringify(opacity));
    await settled(page);
    const move = await moved(page);
    note(`같은 조건을 다시 계산하는 동안 ${move.frames}프레임 관찰: 카드 위치·높이 변화 최대 ${move.most}px`);
    check('nothing moved while it was calculated: the three cards kept their place and height in every frame', move.frames > 30 && move.most <= 1, `${move.frames} frames; ${move.spans}`);
    const after = await tables(page);
    check('afterwards the tables are what they were', JSON.stringify(after) === JSON.stringify(before), JSON.stringify(after).slice(0, 300));
    check('and their rows are the elements they were', await page.evaluate(() => [...document.querySelectorAll('#angle-table tbody tr, #compare-table tbody tr')].every((tr) => tr.__kept === true)));
    await compare(page, 'after calculating the same once more');
    await ctx.close();
  }

  // 3. design to rating and back: other columns and another chart, but the cards do not shrink and grow again
  {
    const { ctx, page } = await open({}, { init: slow });
    for (const mode of ['rating', 'design']) {
      // watched from before the switch: what the switch takes away has to keep its room from the first frame on
      await watch(page);
      await seg(page, `mode-${mode}`);
      check(`${mode}: the comparison is calculated`, await busyTable(page, 'angle-table'));
      const during = await tables(page);
      check(`${mode}: all nine rows are there at once, with their names, waiting for their numbers`, during.angle.rows.length === 9 && during.angle.rows.every((r) => r.name && (r.stale ? r.verdict === '계산 중' : true)) && during.angle.rows.filter((r) => r.stale).length >= 6, JSON.stringify(during.angle.rows.map((r) => [r.name, r.stale, r.numbers.join('')])));
      check(`${mode}: rows of the other mode do not keep their numbers`, during.angle.rows.filter((r) => r.stale).every((r) => r.numbers.every((x) => x === '')), JSON.stringify(during.angle.rows.find((r) => r.stale)));
      check(`${mode}: the charts and the finding of the other mode are emptied`, during.charts.slice(2).every((c) => !c.svg && c.empty === '계산 중') && during.note.text === '' && !during.note.pending, JSON.stringify([during.charts.slice(2), during.note]));
      if (mode === 'rating') await shot(page.locator('#angle-card'), 'Q-angle-other-mode.png');
      await settled(page);
      const move = await moved(page);
      note(`${mode === 'rating' ? '설계 → 검토' : '검토 → 설계'} 전환 직전부터 계산이 끝날 때까지 ${move.frames}프레임: 카드 위치·높이 변화 최대 ${move.most}px, 처음과 끝 사이를 벗어난 폭 최대 ${move.beyond}px (${move.course || '변화 없음'})`);
      // The other mode has other columns and another chart, and another result above the cards, so
      // a card may end a little taller or shorter than it began, and lower or higher on the page
      // (how much depends on the fonts of the machine). What must not happen is that a card
      // shrinks and grows again on the way, from the switch itself until the comparison is there.
      check(`${mode}: from the switch until it is finished no card shrinks and grows again`, move.frames > 30 && move.beyond <= 2, `${move.frames} frames; ${move.course}`);
      check(`${mode}: each card ends within a line or two of the height it had`, move.tallest <= 40, `${move.frames} frames; ${move.course}`);
      // the room kept for what was taken away for the time of the calculation (finding, charts, legend) is given back
      const held = await page.evaluate(() => [...document.querySelectorAll('#angle-note, #angle-card .chart, #angle-card figcaption, #scan-card .chart, #scan-card figcaption')].filter((e) => e.style.minHeight).map((e) => `${e.id || e.tagName.toLowerCase()} ${e.style.minHeight}`));
      check(`${mode}: when it is finished nothing is held at a height any more`, held.length === 0, held.join(', '));
      await compare(page, `after switching to ${mode}`);
      const res = await anglesVersusSources(page);
      check(`${mode}: the angle card equals the sources`, res.problems.length === 0, res.problems.join('\n'));
    }
    // The same two switches with the numbers set in taller lines than the names. On Windows the
    // numbers (Consolas) reach lower on the line than the names (Malgun Gothic), so a row with
    // numbers is 0.75px taller than a row whose cells are empty; the table of nine new rows that
    // a switch of mode makes was 6.75px shorter than the table it became (found in Edge by the
    // check above). Taller lines for the numbers show the same on any machine, whatever its fonts.
    await page.addStyleTag({ content: 'table.data tr.clickable td:not(.text) { line-height: 2.2 !important; }' });
    await page.waitForTimeout(100);
    // first measured in the tables themselves, the plate table included (its rows wait without numbers
    // only at the first calculation, which the switches below do not show): the numbers are taken out and put back
    {
      const rows = await measure(page, 'rows');
      check(
        'numbers in taller lines than the names: a row of either table is as tall without its numbers as with them',
        rows.length === 2 && rows.every((r) => r.rows >= 6 && r.worst <= SAME_PX && Math.abs(r.full - r.bare) <= SAME_PX && r.restored),
        rows.map((r) => `${r.table}: ${r.rows} rows, a row differs by ${r.worst} px, the table is ${r.full} px with numbers and ${r.bare} px without`).join('; '),
      );
    }
    for (const mode of ['rating', 'design']) {
      await watch(page);
      await seg(page, `mode-${mode}`);
      const busy = await busyTable(page, 'angle-table');
      const during = await tables(page);
      await settled(page);
      const move = await moved(page);
      note(`${mode === 'rating' ? '설계 → 검토' : '검토 → 설계'} 전환, 숫자 칸의 줄을 이름보다 높게 한 화면에서 ${move.frames}프레임: 처음과 끝 사이를 벗어난 폭 최대 ${move.beyond}px (${move.course || '변화 없음'})`);
      check(
        `${mode}, numbers in taller lines than the names: a table of rows that wait is as tall as the table it becomes`,
        busy && during.angle.rows.filter((r) => r.stale && r.numbers.every((x) => x === '')).length >= 6 && move.frames > 30 && move.beyond <= 2,
        `${move.frames} frames; ${during.angle.rows.filter((r) => r.stale).length} rows waited; ${move.course}`,
      );
    }
    await ctx.close();
  }

  // 4. first calculation: the rows are there before their numbers, and can be pressed
  {
    const { ctx, page } = await open({}, { init: slow, wait: false });
    check('first calculation: the angle table is being calculated', await busyTable(page, 'angle-table'));
    const first = await tables(page);
    check('first calculation: nine angle rows and every plate row from the start', first.angle.rows.length === 9 && first.compare.rows.length === plates.plates.length && first.compare.rows.every((r) => r.stale && r.name === r.key && r.numbers.every((x) => x === '')), JSON.stringify(first.compare.rows.map((r) => [r.name, r.stale])));
    await page.locator('#angle-table tbody tr[data-key="45"] td').nth(2).click();
    const said = await page.evaluate(() => document.querySelector('#toast').textContent);
    await settled(page);
    const st = JSON.parse(await storedState(page));
    check('a row pressed before it has its numbers is applied', st.beta === 45 && st.betaSel === 'custom' && said === '쉐브론 각 45°를 적용했습니다.', `${st.beta} ${said}`);
    await compare(page, 'after pressing a row that was still waiting');
    const res = await anglesVersusSources(page);
    check('the angle card equals the sources afterwards', res.problems.length === 0, res.problems.join('\n'));
    await ctx.close();
  }

  // 5. a rating: a plate row pressed while it still shows the numbers of the result before takes the plate count of the new result
  {
    const { ctx, page } = await open({}, { init: slow });
    await seg(page, 'mode-rating');
    await settled(page);
    const Q = '#f-cases-evaporator-Q';
    const q0 = Number(await page.locator(Q).inputValue());
    const old = (await tables(page)).compare.rows.find((r) => r.key === 'G4-700');
    await fill(page, Q, q0 * 2);
    // pressed in the page itself, at the moment the row is seen to be waiting
    const pressed = await page
      .waitForFunction(
        () => {
          const table = document.querySelector('#compare-table');
          const tr = table.querySelector('tr[data-key="G4-700"]');
          if (table.getAttribute('aria-busy') !== 'true' || !tr.classList.contains('stale')) return false;
          window.__shown = tr.children[1].textContent;
          tr.children[1].click();
          return true;
        },
        null,
        { timeout: 15000, polling: 20 },
      )
      .then(() => true, () => false);
    const shown = await page.evaluate(() => window.__shown);
    await settled(page);
    const st = JSON.parse(await storedState(page));
    const now = (await tables(page)).compare.rows.find((r) => r.key === 'G4-700');
    note(`검토 모드에서 열량을 ${q0} → ${q0 * 2} kW 로 바꾼 직후 G4-700 행을 누름: 행에 남아 있던 판 수 ${shown}매, 적용된 판 수 ${st.N}매, 계산이 끝난 뒤 행의 판 수 ${now?.numbers[0]}매`);
    check('the row was pressed while it was waiting, showing the count of the result before', pressed && shown === old.numbers[0], `${pressed} ${shown} / ${old.numbers[0]}`);
    check('the plate is applied with the plate count of the new result, not the one the row still showed', st.plate.id === 'G4-700' && String(st.N) === now?.numbers[0] && now.current && String(st.N) !== shown, `applied ${st.N}, row now ${now?.numbers[0]}, row then ${shown}`);
    await compare(page, 'after pressing a waiting plate row in a rating');
    await ctx.close();
  }
  // 6. a table is as wide while its rows wait as when they are calculated. A waiting row says
  //    "계산 중" in its last cell, a calculated one something else, and the column must not follow
  //    the words. Seen in a narrow window, where both tables are wider than their cards and so
  //    exactly as wide as their contents make them.
  {
    const { ctx, page } = await open({ viewport: { width: 390, height: 844 } }, { init: slow });
    for (const mode of ['design', 'rating']) {
      if (mode === 'rating') {
        await seg(page, 'mode-rating');
        await settled(page);
      }
      await page.evaluate(() => {
        const read = () =>
          ['angle-table', 'compare-table'].map((id) => {
            const t = document.getElementById(id);
            return { table: id, width: t.getBoundingClientRect().width, room: t.parentElement.clientWidth };
          });
        const first = read();
        const g = (window.__wide = { first, read, min: first.map((x) => x.width), max: first.map((x) => x.width), frames: 0, on: true });
        const tick = () => {
          if (!g.on) return;
          read().forEach((x, i) => {
            g.min[i] = Math.min(g.min[i], x.width);
            g.max[i] = Math.max(g.max[i], x.width);
          });
          g.frames++;
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await again(page);
      const busy = (await busyTable(page, 'angle-table')) && (await busyTable(page, 'compare-table'));
      await settled(page);
      const w = await page.evaluate(() => {
        const g = window.__wide;
        g.on = false;
        return { first: g.first, last: g.read(), min: g.min, max: g.max, frames: g.frames };
      });
      const course = w.first.map((x, i) => `${x.table} ${x.width} px in a card of ${x.room} px, between ${w.min[i]} and ${w.max[i]} on the way, ${w.last[i].width} at last`).join('; ');
      note(`좁은 창(390 px), ${mode === 'design' ? '설계' : '검토'}: 다시 계산하는 ${w.frames}프레임 동안 표 너비 변화 최대 ${Math.max(...w.min.map((m, i) => Math.round((w.max[i] - m) * 10) / 10))}px`);
      check(`${mode}, narrow window: both tables are wider than their cards`, w.first.every((x) => x.width > x.room + 20), course);
      check(`${mode}, narrow window: a table is as wide while its rows wait as when they are calculated`, busy && w.frames > 30 && w.min.every((m, i) => w.max[i] - m <= 0.1), `${w.frames} frames; ${course}`);
      // the rows of the example say only some of the words: every row is made to say each word in turn (and put back)
      const wrong = await tableProblems(page);
      check(`${mode}, narrow window: no word a row can say makes a table wider or narrower, and a row is as tall without its numbers`, wrong.length === 0, wrong.join('\n'));
    }
    await ctx.close();
  }

  // 7. the same as it is seen where scrollbars take room (Windows): in a window where a table
  //    just does not fit its card, the scrollbar under it must not go and come back while the
  //    table is calculated anew, or the card shrinks and grows by the height of the scrollbar.
  //    The window is made for the table: 4 px narrower than the table needs.
  {
    const BAR = 'html { overflow-y: scroll; } ::-webkit-scrollbar { width: 17px; height: 17px; } ::-webkit-scrollbar-thumb { background: #888; }';
    const withBars = await chromium.launch({ ...launchOptions(), ignoreDefaultArgs: ['--hide-scrollbars'] });
    // the page has its scrollbars from the start, as on a real machine (a style added to a page that
    // is laid out already does not give every scrolling box its scrollbar in Chromium)
    const init = { content: `(${slow.toString()})(); document.addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(BAR)}; document.head.append(s); });` };
    const openBars = (width) => open({ viewport: { width, height: 900 }, bypassCSP: true }, { init, from: withBars });
    const fit = (page, id) =>
      page.evaluate((t) => {
        const e = document.getElementById(t);
        const w = e.parentElement;
        return { table: e.getBoundingClientRect().width, room: w.clientWidth, bar: w.offsetHeight - w.clientHeight };
      }, id);
    const IDS = ['angle-table', 'compare-table'];
    // what each table needs, and how much wider than a card the window is: with one column of cards, and with two
    const narrow = await openBars(600);
    const at600 = {};
    for (const id of IDS) at600[id] = await fit(narrow.page, id);
    await narrow.ctx.close();
    const wide = await openBars(1300);
    const at1300 = await fit(wide.page, 'angle-table');
    await wide.ctx.close();
    check('scrollbars that take room: at 600 px both tables are wider than their cards', IDS.every((id) => at600[id].table > at600[id].room + 8 && at600[id].bar >= 12), JSON.stringify(at600));
    for (const id of IDS) {
      let width = Math.round(at600[id].table + (600 - at600[id].room) - 4);
      if (width > 980) width = Math.round(at600[id].table + (1300 - at1300.room) - 4);
      const { ctx, page } = await openBars(width);
      const before = await fit(page, id);
      check(`${id}, scrollbars that take room: in a window of ${width} px the table just does not fit and has a scrollbar under it`, before.table - before.room > 0 && before.table - before.room <= 8 && before.bar >= 12, JSON.stringify(before));
      await watch(page);
      await again(page);
      const busy = await busyTable(page, id);
      await settled(page);
      const move = await moved(page);
      note(`스크롤바가 자리를 차지하는 창(${width} px, ${id === 'angle-table' ? '쉐브론 각 비교표' : '판형 비교표'}가 카드보다 ${Math.round((before.table - before.room) * 10) / 10}px 넓음): 다시 계산하는 ${move.frames}프레임 동안 처음과 끝 사이를 벗어난 폭 최대 ${move.beyond}px`);
      check(`${id}, scrollbars that take room: no card shrinks and grows again while it is calculated anew`, busy && move.frames > 30 && move.beyond <= 2, `${move.frames} frames; ${move.course}`);
      await ctx.close();
    }
    await withBars.close();
  }
  note('실제 키 입력(Enter·Space·누르고 있기·Tab), 마우스 단추를 누른 채 재계산, 연속 클릭, 포커스, 재계산·모드 전환 중 카드 위치, 계산 전 행 누르기, 검토 모드에서 대기 중인 판형 행');
}

// ═════════════════════════════════════════════════════════════
if (wanted('R')) {
  begin('R', '계산 도중의 예기치 않은 오류: 어느 카드도 "계산 중"으로 남지 않고, 다음 계산에서 돌아온다 (소스에 오류를 심어 실행)');
  // The branches that catch an unexpected error cannot be reached from the form: nothing a user
  // types makes these functions throw. So the page is run from the sources here, under a made-up
  // address, with four lines added to js/core/design.js that throw when the check asks for it.
  const ORIGIN = 'https://bphe.test'; // https: the clipboard is offered to a page only in a secure context
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };
  const POINTS = [
    ['export function solveCase(c) {', "if (globalThis.__fail?.main) throw new Error('심어 둔 오류(계산)');"],
    ['export function ratePoint(c, prob, N) {', "if (globalThis.__fail?.scan) throw new Error('심어 둔 오류(판 수 스캔)');"],
    ['export function angleRow(c, beta, prob) {', "if (globalThis.__fail?.angle === beta) throw new Error('심어 둔 오류(각 비교)');"],
    ['export function designRow(c, plate) {', "if (globalThis.__fail?.plate === plate.id) throw new Error('심어 둔 오류(판형 비교)');"],
  ];
  const withFaults = (src) => {
    for (const [at, line] of POINTS) {
      if (src.split(at).length !== 2) throw new Error(`section R: "${at}" is not in js/core/design.js exactly once`);
      src = src.replace(at, `${at}\n  ${line}`);
    }
    return src;
  };
  const elsewhere = [];
  // the page of the sources links its two web fonts; the single file of dist/ carries no such link (section A)
  const FONTS = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;
  let fontRequests = 0;
  /** The page from the sources. fail: what is to throw from the start. */
  const openSources = async (fail = null) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ko-KR', acceptDownloads: true });
    await ctx.route(/^(https?|wss?):/, (route) => {
      const url = new globalThis.URL(route.request().url()); // URL is the address of the single file in this script
      if (url.origin !== ORIGIN) {
        if (FONTS.test(url.href)) fontRequests++;
        else elsewhere.push(url.href);
        return route.abort();
      }
      const path = decodeURIComponent(url.pathname);
      const file = resolve(join(ROOT, path === '/' ? 'index.html' : path.slice(1)));
      if (!file.startsWith(ROOT + sep) || !existsSync(file)) return route.fulfill({ status: 404, body: 'not found' });
      const body = path === '/js/core/design.js' ? Buffer.from(withFaults(readFileSync(file, 'utf8'))) : readFileSync(file);
      return route.fulfill({ status: 200, body, contentType: TYPES[extname(file)] ?? 'application/octet-stream' });
    });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
    if (fail) await ctx.addInitScript((f) => (globalThis.__fail = f), fail);
    const page = await ctx.newPage();
    page.logged = [];
    page.on('console', (m) => {
      if ((m.type() === 'error' || m.type() === 'warning') && !FONTS.test(m.location().url ?? '')) page.logged.push(m.text());
    });
    page.on('pageerror', (e) => problems.push(`[R] uncaught: ${e.message}`));
    page.on('requestfailed', (r) => {
      if (!FONTS.test(r.url())) page.logged.push(`request failed: ${r.url()} ${r.failure()?.errorText}`);
    });
    await page.goto(`${ORIGIN}/index.html`, { waitUntil: 'load' });
    return { ctx, page };
  };
  const setFail = (page, fail) => page.evaluate((f) => (globalThis.__fail = f), fail);
  const again = (page) => page.evaluate(() => document.querySelector('#f-margin').dispatchEvent(new Event('input', { bubbles: true })));
  /** Waits for the page to come to rest; false if a card still says that it is being calculated after 30 s. */
  const rests = (page) => settled(page, 30000).then(() => true, () => false);
  const CARDS = ['tiles', 'notes-card', 'tq-card', 'streams-card', 'zones-card', 'scan-card', 'angle-card', 'compare-card', 'basis-card'];
  /** The cards of a result that the single file, opened afresh, does not show for the default inputs. */
  const pageCards = async () => {
    const { ctx, page } = await open();
    const hidden = await page.evaluate((ids) => ids.filter((id) => document.getElementById(id).hidden), CARDS);
    await ctx.close();
    return hidden;
  };
  let usualCards;
  const cards = (page) =>
    page.evaluate((ids) => {
      const $ = (id) => document.getElementById(id);
      const table = (id) => ({
        busy: $(id).getAttribute('aria-busy') === 'true',
        rows: [...($(id).tBodies[0]?.rows ?? [])].map((tr) => ({ key: tr.dataset.key, stale: tr.classList.contains('stale'), current: tr.classList.contains('current'), text: tr.textContent })),
      });
      const chart = (id) => ({ svg: !!$(id).querySelector('svg'), text: $(id).querySelector('p')?.textContent ?? '', pending: $(id).classList.contains('pending') });
      return {
        angle: table('angle-table'),
        compare: table('compare-table'),
        angleNote: $('angle-note').textContent,
        compareNote: $('compare-note').hidden ? null : $('compare-note').textContent,
        main: chart('angle-main'),
        dp: chart('angle-dp'),
        scanMargin: chart('scan-margin'),
        scanDp: chart('scan-dp'),
        saysBusy: ['scan-card', 'angle-card', 'compare-card'].filter((id) => !$(id).hidden && /계산 중/.test($(id).textContent)),
        banner: $('banner').hidden ? null : $('banner').textContent,
        greyed: $('results').classList.contains('stale'),
        hiddenCards: ids.filter((id) => $(id).hidden),
        heroLabel: $('hero-label').textContent,
        heroValue: $('hero-value').textContent,
        jump: $('jump-text').textContent,
      };
    }, CARDS);
  /** The errors the page logged since the last call: they must be the ones that were planted, and nothing else. */
  const loggedOnly = (page, what, pattern, count) => {
    const got = page.logged.splice(0);
    check(`${what}: the page logs the planted error and nothing else`, got.length === count && got.every((t) => pattern.test(t)), JSON.stringify(got).slice(0, 500));
  };
  const plateIds = base.plates.map((p) => p.id);
  const angleKeys = ANGLE_SWEEP.map(String);

  {
    // 1 — the sources as they are, with the four lines idle: the page is the one the sources describe
    const { ctx, page } = await openSources();
    check('the page from the sources comes to rest', await rests(page));
    note(await compare(page, 'the page from the sources, nothing thrown'));
    const res = await anglesVersusSources(page);
    check('its angle card equals the sources', res.problems.length === 0, res.problems.join('\n'));
    let c = await cards(page);
    const usual = (await pageCards()).join(); // the cards the single file leaves out for the same inputs
    usualCards = usual;
    check('nothing is logged and the same cards are shown as in the single file', page.logged.length === 0 && c.hiddenCards.join() === usual && c.compareNote === null, `${JSON.stringify(page.logged)} [${c.hiddenCards}] / [${usual}] ${c.compareNote}`);
    const whole = c;

    // 2 — the angle comparison breaks off at 50 deg
    await setFail(page, { angle: 50 });
    await again(page);
    check('angle comparison broken off: no card stays "being calculated"', await rests(page));
    c = await cards(page);
    check('the rows that were calculated stay, the others go', JSON.stringify(c.angle.rows.map((r) => r.key)) === JSON.stringify(angleKeys.slice(0, angleKeys.indexOf('50'))) && c.angle.rows.every((r) => !r.stale), JSON.stringify(c.angle.rows.map((r) => [r.key, r.stale])));
    check('the table is no longer busy and nothing in the card says "being calculated"', !c.angle.busy && c.saysBusy.length === 0, `${c.angle.busy} ${c.saysBusy}`);
    check('both charts say that the comparison could not be calculated', [c.main, c.dp].every((h) => !h.svg && !h.pending && h.text === '쉐브론 각 비교를 계산하지 못했습니다.'), JSON.stringify([c.main, c.dp]));
    check('the finding of the result before is gone', c.angleNote === '', c.angleNote);
    check('the scan and the plate comparison are finished all the same', c.scanMargin.svg && c.scanDp.svg && c.compare.rows.length === plateIds.length && c.compare.rows.every((r) => !r.stale) && !c.compare.busy && c.compareNote === null, JSON.stringify([c.scanMargin, c.compare.rows.length, c.compareNote]));
    check('the result itself is shown as usual', c.banner === null && !c.greyed && c.heroValue === whole.heroValue, `${c.banner} ${c.greyed} ${c.heroValue}`);
    loggedOnly(page, 'angle comparison broken off', /심어 둔 오류\(각 비교\)/, 1);
    // a row that stayed still applies its angle
    await page.locator('#angle-table tr[data-key="45"] button').click();
    check('a row that stayed applies its angle', (await rests(page)) && JSON.parse(await storedState(page)).beta === 45, await storedState(page));
    c = await cards(page);
    check('after that the card is at rest again, with the applied row marked', c.saysBusy.length === 0 && !c.angle.busy && c.angle.rows.find((r) => r.key === '45')?.current === true, JSON.stringify(c.angle.rows.map((r) => [r.key, r.current])));
    loggedOnly(page, 'the same again after applying a row', /심어 둔 오류\(각 비교\)/, 1);

    // 3 — nothing thrown any more: the card is whole again
    await setFail(page, null);
    await page.locator('#angle-table tr[data-key="30"] button').click();
    check('with nothing thrown the page comes to rest', await rests(page));
    const back = await anglesVersusSources(page);
    check('the angle card is whole again and equals the sources', back.problems.length === 0, back.problems.join('\n'));
    c = await cards(page);
    check('all rows are back and both charts are drawn', c.angle.rows.length === angleKeys.length && c.main.svg && c.dp.svg && c.angleNote !== '', JSON.stringify([c.angle.rows.length, c.main, c.dp, c.angleNote]));
    check('nothing is logged', page.logged.length === 0, JSON.stringify(page.logged));
    await compare(page, 'after the angle comparison recovered');

    // 4 — the plate comparison breaks off at the fourth plate
    await setFail(page, { plate: plateIds[3] });
    await again(page);
    check('plate comparison broken off: no card stays "being calculated"', await rests(page));
    c = await cards(page);
    check('the plates that were calculated stay, the others go', JSON.stringify(c.compare.rows.map((r) => r.key)) === JSON.stringify(plateIds.slice(0, 3)) && c.compare.rows.every((r) => !r.stale) && !c.compare.busy, JSON.stringify(c.compare.rows.map((r) => [r.key, r.stale])));
    check('the card says that the comparison broke off', /판형 비교를 끝까지 계산하지 못했습니다/.test(c.compareNote ?? ''), String(c.compareNote));
    check('the angle comparison and the scan are whole', c.angle.rows.length === angleKeys.length && c.angle.rows.every((r) => !r.stale) && c.main.svg && c.scanMargin.svg && c.saysBusy.length === 0, JSON.stringify([c.angle.rows.length, c.saysBusy]));
    loggedOnly(page, 'plate comparison broken off', /심어 둔 오류\(판형 비교\)/, 1);
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btn-save')]);
    const saved = readFileSync(await dl.path(), 'utf8');
    const body = saved.replace(/<style[\s\S]*?<\/style>/g, '');
    check('a sheet saved now says so as well, and nothing in it is "being calculated"', /판형 비교를 끝까지 계산하지 못했습니다/.test(body) && !/계산 중/.test(body), `${saved.length} bytes`);
    page.logged.splice(0); // saving finishes the comparisons once more, which throws once more
    await setFail(page, null);
    await again(page);
    check('with nothing thrown the plate comparison is whole again', (await rests(page)) && (await cards(page)).compare.rows.length === plateIds.length && (await cards(page)).compareNote === null);
    check('nothing is logged', page.logged.length === 0, JSON.stringify(page.logged));

    // 5 — the scan breaks off
    await setFail(page, { scan: true });
    await again(page);
    check('scan broken off: no card stays "being calculated"', await rests(page));
    c = await cards(page);
    check('both scan charts say that the scan could not be calculated', [c.scanMargin, c.scanDp].every((h) => !h.svg && !h.pending && h.text === '판 수에 따른 변화를 계산하지 못했습니다.'), JSON.stringify([c.scanMargin, c.scanDp]));
    check('both comparisons are whole', c.angle.rows.length === angleKeys.length && c.compare.rows.length === plateIds.length && [...c.angle.rows, ...c.compare.rows].every((r) => !r.stale) && c.main.svg && c.compareNote === null, JSON.stringify([c.angle.rows.length, c.compare.rows.length]));
    loggedOnly(page, 'scan broken off', /심어 둔 오류\(판 수 스캔\)/, 1);
    await setFail(page, null);
    await again(page);
    check('with nothing thrown the scan is drawn again', (await rests(page)) && (await cards(page)).scanMargin.svg && (await cards(page)).scanDp.svg);

    // 6 — the calculation itself throws something it does not know
    const before = await cards(page);
    await setFail(page, { main: true });
    await again(page);
    await page.waitForFunction(() => !document.querySelector('#banner').hidden, null, { timeout: 20000 }).catch(() => {});
    check('calculation broken off: the page comes to rest', await rests(page));
    c = await cards(page);
    check('the banner names an error of the program, not of the inputs', /^계산 중 오류가 났습니다\. 심어 둔 오류\(계산\)$/.test(c.banner ?? ''), String(c.banner));
    check('the result before stays, greyed, with its cards whole', c.greyed && c.heroValue === before.heroValue && c.saysBusy.length === 0 && c.angle.rows.length === angleKeys.length && c.compare.rows.length === plateIds.length && c.hiddenCards.join() === before.hiddenCards.join(), JSON.stringify([c.greyed, c.heroValue, c.saysBusy, c.hiddenCards]));
    loggedOnly(page, 'calculation broken off', /심어 둔 오류\(계산\)/, 1);
    await setFail(page, null);
    await again(page);
    check('with nothing thrown the result is fresh again', (await rests(page)) && (await cards(page)).banner === null && !(await cards(page)).greyed);
    await compare(page, 'after the calculation recovered');

    // 7 — a rating: the plate count of a row cannot be calculated when the row is pressed
    await seg(page, 'mode-rating');
    check('rating: the page comes to rest', await rests(page));
    const stateBefore = JSON.parse(await storedState(page));
    const target = plateIds.find((id) => id !== stateBefore.plate.id);
    await setFail(page, { plate: target });
    await page.locator(`#compare-table tr[data-key="${target}"] button`).click();
    check('rating, plate count of the pressed row not to be had: the page comes to rest', await rests(page));
    const stateAfter = JSON.parse(await storedState(page));
    check('the plate is applied and the plate count stays as it was', stateAfter.plate.id === target && stateAfter.N === stateBefore.N, `${stateAfter.plate.id} ${stateAfter.N} / ${stateBefore.N}`);
    c = await cards(page);
    check('the comparison that follows says that it broke off', /판형 비교를 끝까지 계산하지 못했습니다/.test(c.compareNote ?? '') && c.saysBusy.length === 0, String(c.compareNote));
    loggedOnly(page, 'rating with a row that cannot be calculated', /심어 둔 오류\(판형 비교\)/, 2);
    await ctx.close();
  }
  {
    // 8 — the very first calculation throws: there is no result to keep
    const { ctx, page } = await openSources({ main: true });
    await page.waitForFunction(() => !document.querySelector('#banner').hidden, null, { timeout: 30000 }).catch(() => {});
    const c = await cards(page);
    check('first calculation broken off: the banner says so', /^계산 중 오류가 났습니다\. 심어 둔 오류\(계산\)$/.test(c.banner ?? ''), String(c.banner));
    check('the headline says that nothing was calculated, and the cards of a result are not shown', c.heroLabel === '계산하지 못했습니다' && c.hiddenCards.length === CARDS.length, `${c.heroLabel} ${c.hiddenCards}`);
    loggedOnly(page, 'first calculation broken off', /심어 둔 오류\(계산\)/, 1);
    await setFail(page, null);
    await again(page);
    check('with nothing thrown the first result appears', await rests(page));
    const d = await cards(page);
    check('the cards of a result are shown and whole', d.banner === null && d.hiddenCards.join() === usualCards && d.angle.rows.length === angleKeys.length && d.compare.rows.length === plateIds.length && d.saysBusy.length === 0, JSON.stringify([d.banner, d.hiddenCards, d.saysBusy]));
    await compare(page, 'the first result after a broken-off first calculation');
    await ctx.close();
  }
  check('the page from the sources asked for nothing outside its own files but its web fonts', elsewhere.length === 0, elsewhere.join('\n'));
  note(`소스 그대로의 페이지는 웹 글꼴 스타일시트를 ${fontRequests}회 요청함(이 점검에서는 차단). 배포용 단일 파일에는 이 링크가 없음(A 구간에서 확인)`);
  note('소스 4곳(계산·판 수 스캔·각 비교·판형 비교)에 오류를 심어 실행: 중단된 비교는 계산된 행만 남기고 그 사실을 알리며, 다음 계산에서 모두 되돌아옴');
}

// ═════════════════════════════════════════════════════════════
if (wanted('S')) {
  begin('S', '좁은 결과 칸: 창 너비로 쓴 규칙이 결과 칸의 실제 너비와 맞는가 (타일 4열↔2열, 유체 표의 단위 칸), 창에 스크롤바가 있을 때도');
  // The rules for a narrow results column are written with window widths (see "Narrow results
  // column" in css/app.css), because a container query on the column makes WebKit throw the
  // reader up the page at every recalculation. Here the page and a saved sheet are laid out at
  // many widths, on both sides of every limit, with and without a scrollbar that takes room, and
  // what the rules did is compared with the width the column really has.
  const WIDTHS = [320, 360, 414, 480, 560, 592, 600, 610, 611, 640, 672, 680, 690, 691, 700, 720, 768, 900, 980, 981, 1000, 1024, 1028, 1040, 1046, 1047, 1060, 1100, 1108, 1120, 1126, 1127, 1140, 1200, 1280, 1440, 1920];
  const SLACK = 18; // the rules are written this much wider than the arithmetic says
  // A headless browser is started without scrollbars. For the second round one is started that has
  // them, and the page is given a scrollbar of 17 px, the widest that is usual (Windows).
  const BAR = 'html { overflow-y: scroll; } ::-webkit-scrollbar { width: 17px; height: 17px; } ::-webkit-scrollbar-thumb { background: #888; }';
  const withBars = await chromium.launch({ ...launchOptions(), ignoreDefaultArgs: ['--hide-scrollbars'] });
  const facts = (page) =>
    page.evaluate(() => {
      const tiles = document.querySelector('#tiles');
      const tops = [...tiles.children].map((t) => Math.round(t.getBoundingClientRect().top));
      const first = document.querySelector('.prose table.data.plain td:first-child');
      return {
        column: document.querySelector('.results').getBoundingClientRect().width,
        bar: window.innerWidth - document.documentElement.clientWidth,
        tiles: tiles.children.length,
        across: tops.filter((t) => t === tops[0]).length,
        clipped: [...tiles.querySelectorAll('.tile')].filter((t) => t.scrollWidth > t.clientWidth + 1).map((t) => t.textContent.trim().slice(0, 30)),
        unitColumn: getComputedStyle(document.querySelector('#stream-table td.unit-col')).display !== 'none',
        unitBesideLabel: getComputedStyle(document.querySelector('#stream-table th small.u')).display !== 'none',
        proseWraps: first ? getComputedStyle(first).whiteSpace === 'normal' : null,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
  /** Lays `page` out at every width and returns what was wrong, and a line about what was seen. */
  const walk = async (page, widths) => {
    const wrong = [];
    const seen = { two: [], four: [], compact: [], bar: new Set(), slack: 0 };
    for (const w of widths) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(120);
      const f = await facts(page);
      const at = `${w} px window, column ${f.column.toFixed(0)} px`;
      seen.bar.add(f.bar);
      if (f.tiles !== 8) wrong.push(`${at}: ${f.tiles} tiles`);
      if (f.across !== 2 && f.across !== 4) wrong.push(`${at}: ${f.across} tiles across`);
      if (f.column <= 640 && f.across !== 2) wrong.push(`${at}: ${f.across} tiles across in a narrow column`);
      if (f.column > 640 + SLACK && f.across !== 4) wrong.push(`${at}: ${f.across} tiles across in a wide column`);
      if (f.clipped.length) wrong.push(`${at}: clipped tiles: ${f.clipped.join(' | ')}`);
      if (f.unitColumn === f.unitBesideLabel) wrong.push(`${at}: the unit is ${f.unitColumn ? 'in its column and beside the label' : 'nowhere'}`);
      if (f.column <= 560 && f.unitColumn) wrong.push(`${at}: the unit column is shown in a narrow column`);
      if (f.column > 560 + SLACK && !f.unitColumn) wrong.push(`${at}: the unit column is hidden in a wide column`);
      if (f.proseWraps === null) wrong.push(`${at}: no table in the explanation`);
      else if (f.column <= 560 && !f.proseWraps) wrong.push(`${at}: the first column of the explanation table does not wrap in a narrow column`);
      else if (f.column > 560 + SLACK && f.proseWraps) wrong.push(`${at}: the first column of the explanation table wraps in a wide column`);
      if (f.overflow > 1) wrong.push(`${at}: the page is ${f.overflow} px wider than the window`);
      (f.across === 2 ? seen.two : seen.four).push(w);
      if (!f.unitColumn) seen.compact.push(w);
    }
    return { wrong, seen };
  };
  const ranges = (list) => {
    const out = [];
    for (const w of list) {
      const last = out[out.length - 1];
      if (last && WIDTHS.indexOf(w) === WIDTHS.indexOf(last[1]) + 1) last[1] = w;
      else out.push([w, w]);
    }
    return out.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(', ') || '없음';
  };
  let savedPath = null;
  for (const bar of [false, true]) {
    const label = bar ? 'with a 17 px scrollbar' : 'without a scrollbar that takes room';
    const from = bar ? withBars : browser;
    const { ctx, page } = await open({ bypassCSP: true }, { from });
    if (bar) await page.addStyleTag({ content: BAR });
    const { wrong, seen } = await walk(page, WIDTHS);
    check(`page, ${label}: the scrollbar is what the check says`, bar ? [...seen.bar].every((b) => b >= 12 && b <= SLACK) : [...seen.bar].every((b) => b === 0), [...seen.bar].join(' '));
    check(`page, ${label}: tiles, units and the explanation table follow the width of the column at ${WIDTHS.length} widths`, wrong.length === 0, wrong.slice(0, 8).join('\n'));
    check(`page, ${label}: both arrangements were seen, in one column and beside the inputs`, seen.two.some((w) => w <= 980) && seen.two.some((w) => w > 980) && seen.four.some((w) => w <= 980) && seen.four.some((w) => w > 980) && seen.compact.some((w) => w > 980) && seen.compact.some((w) => w <= 980), JSON.stringify(seen));
    note(`스크롤바 ${[...seen.bar].join('/')}px: 타일 2열인 창 너비 ${ranges(seen.two)}; 유체 표가 좁은 모양인 창 너비 ${ranges(seen.compact)} (점검한 너비 ${WIDTHS.length}개)`);
    if (!savedPath) {
      await page.setViewportSize({ width: 1440, height: 900 });
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btn-save')]);
      savedPath = join(folder, '너비 점검용 계산서.html');
      await dl.saveAs(savedPath);
    }
    await ctx.close();
    // a saved sheet has one column at every width: the rules for the column beside the inputs must not touch it
    const rep = await open({ bypassCSP: true, viewport: { width: 1000, height: 900 } }, { url: pathToFileURL(savedPath).href, wait: false, from });
    if (bar) await rep.page.addStyleTag({ content: BAR });
    await rep.page.waitForTimeout(200);
    const sheet = await walk(rep.page, WIDTHS);
    check(`saved sheet, ${label}: tiles, units and the explanation table follow the width of the column`, sheet.wrong.length === 0, sheet.wrong.slice(0, 8).join('\n'));
    check(`saved sheet, ${label}: four tiles across wherever the window is wider than 700 px`, sheet.seen.two.every((w) => w <= 700), JSON.stringify(sheet.seen.two));
    await rep.ctx.close();
  }
  await withBars.close();
}

if (section) section.t1 ??= Date.now();
const browserName = `${launchOptions().channel ?? 'chromium'} ${browser.version()}`;
await browser.close();
rmSync(work, { recursive: true, force: true });

// ── report ───────────────────────────────────────────────────
console.log(`\n${SOURCE}`);
for (const s of tally.sections) {
  console.log(`\n[${s.id}] ${s.title} — ${s.checks - s.failed}/${s.checks} (${((s.t1 - s.t0) / 1000).toFixed(0)} s)`);
  for (const n of s.notes) console.log(`    ${n}`);
}
if (problems.length) {
  console.log(`\nThe page logged ${problems.length} error(s) or warning(s):`);
  for (const p of problems.slice(0, 30)) console.log('  ' + p.split('\n').join('\n    '));
}
console.log(`\n${tally.checks} checks, ${tally.failed} failed, ${problems.length} page errors or warnings`);
annotate(`Browser check in ${browserName}`, `${tally.checks} checks, ${tally.failed} failed, ${problems.length} page errors or warnings; sections ${tally.sections.map((s) => `${s.id} ${s.checks - s.failed}/${s.checks}`).join(', ')}`, [...tally.failures, ...problems]);
process.exit(tally.failed || problems.length ? 1 : 0);
