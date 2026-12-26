// Builds the distributable edition:
//
//   dist/bphe-designer.html            the whole program in ONE file. It opens with a double
//                                      click, needs no server and no internet connection, and
//                                      makes no web request (a content security policy in the
//                                      file forbids it).
//   dist/BPHE-Designer-v<version>.zip  the same file plus a read-me, for sending to others.
//   dist/SHA256SUMS.txt                the checksums of the files in dist/
//
// Scripts are bundled, the stylesheet is inlined and the property tables are embedded as JSON.
// The output is reproducible: the same sources give the same bytes.  Run: npm run build
// tests/release.test.mjs builds in memory with buildRelease() and compares with dist/.
// The Windows installer (dist/BPHE-Designer-v<version>.msi) is made from the same file by
// tools/build_msi.mjs.

import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (rel) => readFile(join(ROOT, rel), 'utf8');
const json = async (rel) => JSON.parse(await read(rel));

/** Oldest browsers the single file is written for. The newest API used is Element.replaceChildren
 *  (Chrome/Edge 86, Firefox 78, Safari 14); esbuild cannot lower destructuring for Safari 14.0, hence 14.1. */
export const TARGETS = ['chrome86', 'edge86', 'firefox78', 'safari14.1'];

/** The name of the program file in the folder the Windows installer fills: the same for every version, so that shortcuts and bookmarks keep working. */
export const INSTALLED_HTML = 'BPHE-Designer.html';

/** Everything the page may load is inside the file; nothing may be fetched from anywhere. */
export const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

function replaceOnce(text, find, replacement) {
  const at = text.indexOf(find);
  if (at < 0 || text.indexOf(find, at + find.length) >= 0) throw new Error(`index.html: expected exactly one "${find}"`);
  return text.slice(0, at) + replacement + text.slice(at + find.length);
}

function removeLine(text, startsWith) {
  const lines = text.split('\n');
  const hits = lines.filter((l) => l.startsWith(startsWith));
  if (hits.length !== 1) throw new Error(`index.html: expected exactly one line starting with "${startsWith}"`);
  return lines.filter((l) => !l.startsWith(startsWith)).join('\n');
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A plain zip archive (deflate, UTF-8 names, fixed time stamp). entries: [{ name, data: Buffer }] */
function zip(entries, date) {
  const [y, m, d] = date.split('-').map(Number);
  const dosDate = ((y - 1980) << 9) | (m << 5) | d;
  const dosTime = 12 << 11; // 12:00:00
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const packed = deflateRawSync(e.data, { level: 9 });
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, packed);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4); // made by
    cen.writeUInt16LE(20, 6); // version needed
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(packed.length, 20);
    cen.writeUInt32LE(e.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += local.length + name.length + packed.length;
  }
  const centralSize = central.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * Builds the release in memory.
 * Returns { version, released, refrigerants, files: [{ name, data: Buffer }] } with the three files of dist/.
 */
export async function buildRelease() {
  const pkg = await json('package.json');
  const VERSION = pkg.version;
  const RELEASED = pkg.releaseDate; // YYYY-MM-DD, also the time stamp inside the zip
  if (!/^\d+\.\d+\.\d+$/.test(VERSION) || !/^\d{4}-\d{2}-\d{2}$/.test(RELEASED ?? '')) {
    throw new Error('package.json needs "version" (x.y.z) and "releaseDate" (YYYY-MM-DD)');
  }
  const versionJs = await read('js/ui/version.js');
  if (!versionJs.includes(`VERSION = '${VERSION}'`) || !versionJs.includes(`RELEASED = '${RELEASED}'`)) {
    throw new Error('js/ui/version.js does not match the version / releaseDate in package.json');
  }

  // ── 1. scripts -> one classic script ────────────────────────────────────────
  const bundle = await build({
    entryPoints: [join(ROOT, 'js', 'main.js')],
    bundle: true,
    format: 'iife',
    target: TARGETS,
    charset: 'utf8',
    legalComments: 'none',
    write: false,
    logLevel: 'warning',
  });
  if (bundle.warnings.length) throw new Error(`esbuild reported ${bundle.warnings.length} warning(s)`);
  const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

  // ── 2. data -> one JSON block (js/ui/data.js reads it instead of fetching) ──
  const index = await json('data/refrigerants/index.json');
  const refrigerants = {};
  for (const entry of index) refrigerants[entry.id] = await json(`data/refrigerants/${entry.file}`);
  const data = {
    index,
    secondary: await json('data/secondary.json'),
    plates: await json('data/plates.json'),
    refrigerants,
  };
  const dataJson = JSON.stringify(data).replace(/</g, '\\u003c');

  // ── 3. page ──────────────────────────────────────────────────────────────────
  const css = (await read('css/app.css')).replace(/<\/style/gi, '<\\/style');
  let html = await read('index.html');

  // no web fonts: the file must not depend on, or talk to, any server (system fonts are used)
  html = removeLine(html, '<link rel="preconnect" href="https://fonts.googleapis.com">');
  html = removeLine(html, '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>');
  html = removeLine(html, '<link rel="stylesheet" href="https://fonts.googleapis.com/');
  // a note for the hosted page only
  html = removeLine(html, '<meta name="claude:search"');

  html = replaceOnce(
    html,
    '<meta charset="utf-8">',
    `<meta charset="utf-8">
<!-- BPHE 설계 계산서 v${VERSION} (${RELEASED}) · 단일 파일판. 인터넷 연결 없이 동작하며 외부로 아무것도 보내지 않습니다. -->
<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
  );
  html = replaceOnce(html, '<link rel="stylesheet" href="css/app.css">', `<style>\n${css}</style>`);
  html = replaceOnce(
    html,
    '<script type="module" src="js/main.js"></script>',
    `<script type="application/json" id="bphe-data">${dataJson}</script>\n<script>\n${script}</script>`,
  );
  if (/https?:\/\/fonts\.g/.test(html.replace(/<script[\s\S]*?<\/script>/g, ''))) throw new Error('a web-font reference is left in the page');

  // ── 4. read-me: one for the zip, one for the folder the Windows installer fills ──
  const HTML_NAME = `BPHE-Designer-v${VERSION}.html`;
  const head = `BPHE 설계 계산서 v${VERSION} (${RELEASED})
브레이징 판형 열교환기(BPHE) 예비 설계 프로그램
`;
  const browsers = `Edge, Chrome, Firefox, Safari의 2021년 이후 버전에 맞추어 만들었습니다.
  현재 버전의 Chrome, Edge, Firefox와 Safari 계열 엔진(WebKit)에서 점검했고,
  실제 Safari와 옛 버전 브라우저에서는 점검하지 못했습니다.
  Internet Explorer에서는 동작하지 않습니다.`;
  const common = `
[인터넷 연결]
  필요 없습니다. 계산은 모두 이 컴퓨터의 브라우저 안에서 이루어집니다.
  입력값과 결과를 외부로 보내지 않습니다. 파일 안의 보안 정책(CSP)이 외부 접속을 막습니다.

[입력값 저장]
  마지막 입력값은 이 컴퓨터의 해당 브라우저에만 저장됩니다.
  파일을 다른 사람에게 보내도 입력값은 따라가지 않습니다.
  "예제값으로 되돌리기"를 두 번 누르면 처음 상태로 돌아갑니다.

[결과 내보내기]
  결과 복사    엑셀에 붙여 넣을 수 있는 텍스트를 클립보드에 복사합니다.
  계산서 저장  계산서를 HTML 파일로 저장합니다. 그 파일을 열어 인쇄하면 PDF로 만들 수 있습니다.

[반드시 알아야 할 한계]
  - 공개 문헌의 상관식과 범용 치수의 판 모델로 계산한 예비 설계값입니다.
    제조사 선정 프로그램의 결과와 대조한 적이 없습니다.
  - 열전달은 대체로 ±20~30 %, 2상 압력강하는 그보다 큰 오차가 있을 수 있습니다.
    응축기는 면적이 실제보다 크게(보수적으로) 나오는 경향이 있습니다.
  - 판형 목록은 실제 제품이 아닙니다. 실제 판의 치수와 제조사 선정 결과 한두 점으로
    보정계수를 맞춘 뒤 쓰는 것을 권합니다.
  - 발주나 성능 보증에는 제조사 선정 결과나 시험으로 확인한 값을 쓰세요.
  자세한 계산 방법과 한계는 프로그램 화면 아래쪽 "계산 방법과 한계"에 있습니다.

[물성 자료]
  냉매와 2차 유체의 물성은 CoolProp 8.1.0 (www.coolprop.org, MIT License)으로 계산한 표를 보간합니다.
`;
  const readme = `${head}
[실행]
  ${HTML_NAME} 파일을 더블클릭하면 브라우저에서 열립니다.
  설치가 필요 없습니다. 실행 파일(exe)이 아니라 웹 문서(HTML) 한 개입니다.
  ${browsers}

[보안 프로그램]
  이 묶음에는 실행 파일(exe, msi, bat 등)이 없습니다. 웹 문서 한 개와 이 안내문뿐입니다.
  메일 시스템에 따라 .html 첨부를 막는 곳이 있으므로, 다른 사람에게 보낼 때는 이 ZIP 파일째로 보내세요.
${common}`;
  const installedReadme = `${head}
[실행]
  시작 메뉴나 바탕 화면의 "BPHE Designer"를 누르면 기본 브라우저에서 열립니다.
  이 폴더의 ${INSTALLED_HTML} 파일을 직접 열어도 같습니다.
  ${browsers}

[설치된 것]
  이 폴더(사용자 폴더 아래 AppData\\Local\\Programs\\BPHE Designer)의 파일 두 개와
  시작 메뉴, 바탕 화면의 바로 가기 한 개씩이 전부입니다.
  현재 사용자에게만 설치되고 관리자 권한을 쓰지 않습니다.
  프로그램은 웹 문서(HTML) 한 개이며, 실행 파일(exe, dll)이나 서비스는 설치하지 않습니다.

[제거]
  Windows 설정 > 앱 > 설치된 앱에서 "BPHE Designer"를 제거합니다.
  브라우저에 저장된 마지막 입력값은 브라우저에 남습니다. 지우려면 제거하기 전에
  "예제값으로 되돌리기"를 두 번 누르세요.
${common}`;

  // ── 5. html, zip, checksums ──────────────────────────────────────────────────
  const htmlBuf = Buffer.from(html, 'utf8');
  // Windows Notepad: byte-order mark and CRLF line ends
  const forNotepad = (text) => Buffer.from('\ufeff' + text.replace(/\n/g, '\r\n'), 'utf8');
  const readmeBuf = forNotepad(readme);
  const zipName = `BPHE-Designer-v${VERSION}.zip`;
  const zipBuf = zip(
    [
      { name: HTML_NAME, data: htmlBuf },
      { name: 'README.txt', data: readmeBuf },
    ],
    RELEASED,
  );
  const sums = `${sha256(htmlBuf)}  bphe-designer.html\n${sha256(zipBuf)}  ${zipName}\n`;
  return {
    version: VERSION,
    released: RELEASED,
    refrigerants: index.length,
    files: [
      { name: 'bphe-designer.html', data: htmlBuf },
      { name: zipName, data: zipBuf },
      { name: 'SHA256SUMS.txt', data: Buffer.from(sums, 'utf8') },
    ],
    // what the Windows installer puts in its folder (tools/build_msi.mjs)
    installed: [
      { name: INSTALLED_HTML, data: htmlBuf },
      { name: 'README.txt', data: forNotepad(installedReadme) },
    ],
  };
}

/** The checksum list of dist/: the lines of the build, then one for the installer if there is one. */
export function checksums(rel, msi) {
  const base = rel.files.find((f) => f.name === 'SHA256SUMS.txt').data.toString('utf8');
  return base + (msi ? `${sha256(msi.data)}  ${msi.name}\n` : '');
}
export const msiName = (version) => `BPHE-Designer-v${version}.msi`;

// command line: write dist/
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rel = await buildRelease();
  const DIST = join(ROOT, 'dist');
  await mkdir(DIST, { recursive: true });
  const keep = new Set([...rel.files.map((f) => f.name), msiName(rel.version)]);
  for (const f of await readdir(DIST)) if (/^BPHE-Designer-v.*\.(zip|msi)$/.test(f) && !keep.has(f)) await rm(join(DIST, f)); // other versions
  for (const f of rel.files) await writeFile(join(DIST, f.name), f.data);
  // an installer of this version stays in the list; whether it still holds this build is for tools/build_msi.mjs and the tests to say
  const msi = await readFile(join(DIST, msiName(rel.version))).catch(() => null);
  if (msi) await writeFile(join(DIST, 'SHA256SUMS.txt'), checksums(rel, { name: msiName(rel.version), data: msi }));
  const kb = (buf) => `${(buf.length / 1024).toFixed(0)} KB`;
  console.log(`dist/${rel.files[0].name}  ${kb(rel.files[0].data)}  v${rel.version}  ${rel.refrigerants} refrigerants`);
  console.log(`dist/${rel.files[1].name}  ${kb(rel.files[1].data)}`);
}
