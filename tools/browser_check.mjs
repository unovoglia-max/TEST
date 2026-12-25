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
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { refIndex, plates, ROOT } from '../tests/helpers.mjs';
import { defaultState, STORAGE_KEY } from '../js/ui/state.js';
import { VERSION } from '../js/ui/version.js';
import { base, outcome, settled, clipboardText, storedState, bannerText as banner, pageVersusSources, anglesVersusSources, stickingOut, launchOptions, annotate } from './page_lib.mjs';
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
async function open(opts = {}, { url = URL, wait = true, init = null, offline = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ko-KR', acceptDownloads: true, ...opts });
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

  // 2. a row is a button: click, Enter and Space apply its angle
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
    // keyboard: Enter on a focused row; the focus is on that row again once the table is rebuilt
    await row(page, '60').focus();
    await page.keyboard.press('Enter');
    await angles(page, 'after Enter on 60°');
    check('Enter on 60°: applied', (await page.locator('#f-beta').inputValue()) === '60' && (await heroN(page)) === want['60'], await page.locator('#f-beta').inputValue());
    check('Enter on 60°: the focus is back on the 60° row', (await page.evaluate(() => document.activeElement?.dataset?.key ?? document.activeElement?.tagName)) === '60', await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80)));
    // Space on the next row down (Tab moves there), without scrolling the page
    await page.keyboard.press('Tab');
    const before = await page.evaluate(() => window.scrollY);
    check('Tab moves to the next row', (await page.evaluate(() => document.activeElement?.dataset?.key)) === '65');
    await page.keyboard.press(' ');
    await angles(page, 'after Space on H 65°');
    check('Space on H 65°: applied as the H preset', (await page.locator('#beta-H').isChecked()) && (await page.locator('#beta-custom-row').isHidden()) && (await heroN(page)) === want['65']);
    check('Space on a row does not scroll the page', Math.abs((await page.evaluate(() => window.scrollY)) - before) < 2, `${before} -> ${await page.evaluate(() => window.scrollY)}`);
    check('Space on H 65°: the focus is back on that row', (await page.evaluate(() => document.activeElement?.dataset?.key)) === '65');
    // the plate table next to it keeps working, and its focus is its own
    await page.locator('#compare-table tbody tr[data-key="G4-700"]').focus();
    await page.keyboard.press('Enter');
    await angles(page, 'after picking a plate');
    check('Enter on a plate row applies the plate', (await page.locator('#f-plate-id').inputValue()) === 'G4-700');
    check('the focus is back on the plate row, not on an angle row', (await page.evaluate(() => document.activeElement?.dataset?.key)) === 'G4-700', await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80)));
    await compare(page, 'after picking a plate by keyboard');
    // typing elsewhere afterwards is not disturbed by the table being rebuilt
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
        buttons: card.querySelectorAll('[role="button"], [tabindex], [aria-label*="적용"], [data-key]').length,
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
