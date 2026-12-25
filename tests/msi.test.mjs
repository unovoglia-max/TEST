// The Windows installer in dist/: it must be the installer of the present build, hold nothing but
// the two documents, three registry values of the current user and two shortcuts, and come out of
// the build byte for byte. The package is read by tools/msi_lib.mjs, which is independent of the
// tools that build it; the parts that need those tools (wixl) are skipped where they are missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './helpers.mjs';
import { VERSION, RELEASED } from '../js/ui/version.js';
import { buildRelease, msiName, INSTALLED_HTML } from '../tools/build_standalone.mjs';
import { msiInputs, msiProblems, msiPolicyProblems, buildMsi, buildMsiUnchecked, haveWixl, guid5, fixtureInputs, FIXTURES, FIXTURE_DIR, UPGRADE_CODE, REGISTRY_KEY } from '../tools/build_msi.mjs';
import { readMsi, readCab, readSummary, withSummary, readCfb, decodeStreamName, guid } from '../tools/msi_lib.mjs';

const rel = await buildRelease();
const inputs = await msiInputs(rel);
const path = join(ROOT, 'dist', msiName(VERSION));
const msi = readFileSync(path);
const db = readMsi(msi);
const wixl = await haveWixl();
const needsWixl = wixl ? {} : { skip: 'wixl is not installed' };
const rows = (table) => db.tables[table].rows;
const html = rel.files.find((f) => f.name === 'bphe-designer.html').data;

test('dist/ holds the installer of the present build (run "npm run build" if this fails)', () => {
  assert.deepEqual(msiProblems(msi, inputs), []);
});

test('the program inside the installer is the single file of dist/, byte for byte', () => {
  const cab = readCab(db.streams.get('app.cab'));
  assert.deepEqual(cab.files.map((f) => f.name), ['FHtml', 'FReadme']);
  assert.ok(cab.files[0].data.equals(html), 'the web document');
  assert.ok(cab.files[0].data.equals(readFileSync(join(ROOT, 'dist', 'bphe-designer.html'))));
  assert.deepEqual(cab.compression, ['MSZIP']);
  assert.ok(cab.checked >= 40, 'every block of the cabinet carries a checksum, and each one is right');
  const readme = cab.files[1].data;
  assert.deepEqual([...readme.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'byte-order mark for Notepad');
  const text = readme.toString('utf8');
  assert.ok(text.includes(`v${VERSION}`) && text.includes(RELEASED) && text.includes(INSTALLED_HTML));
  assert.ok(text.includes('\r\n') && !/[^\r]\n/.test(text), 'Windows line ends');
  assert.match(text, /\[제거\]/);
  assert.deepEqual(rows('File').map((r) => [r.FileName, r.FileSize]), [[INSTALLED_HTML, html.length], ['README.txt', readme.length]]);
});

test('the installer is for the current user, without administrator rights and without code of its own', () => {
  assert.deepEqual(msiPolicyProblems(msi), []);
  // the same facts, spelt out
  assert.equal(db.summary.words & 8, 8, 'summary: no elevation needed');
  assert.equal(db.summary.template, 'Intel;1033');
  assert.equal(db.summary.pages, 200, 'needs Windows Installer 2.0 or later');
  const property = Object.fromEntries(rows('Property').map((r) => [r.Property, r.Value]));
  assert.equal(property.ALLUSERS, undefined);
  assert.equal(property.ProductVersion, VERSION);
  assert.equal(property.ProductName, 'BPHE Designer');
  assert.equal(property.ARPPRODUCTICON, 'AppIcon.ico');
  for (const empty of ['CustomAction', 'Binary', 'ServiceInstall', 'ServiceControl', 'IniFile', 'CreateFolder']) assert.equal(rows(empty).length, 0, empty);
  for (const absent of ['Environment', 'Class', 'ProgId', 'Extension', 'Verb', 'MIME', 'TypeLib', 'SelfReg', 'DuplicateFile', 'MoveFile', 'LockPermissions', 'Font', 'ODBCDriver']) assert.equal(db.tables[absent], undefined, absent);
  assert.deepEqual(db.storages, []);
  assert.deepEqual(rows('Registry').map((r) => [r.Root, r.Key, r.Name, r.Value]).sort(), [
    [1, REGISTRY_KEY, 'DesktopShortcut', '#1'],
    [1, REGISTRY_KEY, 'InstallDir', '[INSTALLDIR]'],
    [1, REGISTRY_KEY, 'StartMenuShortcut', '#1'],
  ]);
  const parent = Object.fromEntries(rows('Directory').map((r) => [r.Directory, [r.Directory_Parent, r.DefaultDir]]));
  assert.deepEqual(parent.INSTALLDIR, ['ProgramsDir', 'BPHE Designer']);
  assert.deepEqual(parent.ProgramsDir, ['LocalAppDataFolder', 'Programs']);
  assert.deepEqual(rows('Shortcut').map((r) => [r.Directory_, r.Name, r.Target, r.Arguments, r.Icon_, r.WkDir]).sort(), [
    ['DesktopFolder', 'BPHE Designer', '[#FHtml]', null, 'AppIcon.ico', 'INSTALLDIR'],
    ['ProgramMenuFolder', 'BPHE Designer', '[#FHtml]', null, 'AppIcon.ico', 'INSTALLDIR'],
  ]);
  assert.deepEqual(rows('RemoveFile').map((r) => [r.DirProperty, r.FileName, r.InstallMode]), [['INSTALLDIR', null, 2]], 'the folder is removed with the product');
});

test('a newer installer replaces an older one, the same version replaces itself, an older one is refused', () => {
  assert.deepEqual(rows('Upgrade').map((r) => [r.UpgradeCode, r.VersionMin, r.VersionMax, r.Attributes, r.ActionProperty]), [
    [UPGRADE_CODE, null, VERSION, 1, 'WIX_UPGRADE_DETECTED'], // older: removed
    [UPGRADE_CODE, VERSION, VERSION, 0x301, 'WIX_SAME_VERSION_UPGRADE_DETECTED'], // another build of this version: removed
    [UPGRADE_CODE, VERSION, null, 2, 'WIX_DOWNGRADE_DETECTED'], // newer: only detected
  ]);
  assert.deepEqual(rows('LaunchCondition').map((r) => r.Condition), ['NOT WIX_DOWNGRADE_DETECTED']);
  const order = Object.fromEntries(rows('InstallExecuteSequence').map((r) => [r.Action, r.Sequence]));
  assert.ok(order.FindRelatedProducts < order.LaunchConditions, 'the newer product is found before the condition is tested');
  assert.ok(order.InstallValidate < order.RemoveExistingProducts && order.RemoveExistingProducts < order.InstallInitialize, 'the old product is removed before the new one is written');
  assert.ok(order.InstallFiles < order.CreateShortcuts && order.CreateShortcuts < order.InstallFinalize);
  // the codes: the upgrade code is fixed, the other two follow the contents
  assert.equal(UPGRADE_CODE, '{EA338359-D6FF-4AAD-9D62-77AB1240B7C3}', 'the upgrade code must never change');
  assert.deepEqual(rows('Component').map((r) => [r.Component, r.ComponentId]).sort(), [
    ['CApp', '{78B79B6D-FBD1-4158-8132-96011D6F2AB1}'],
    ['CDesktop', '{AF6A6215-B2F4-4C20-A31C-30F9ADFDFAC7}'],
    ['CMenu', '{3FA746B8-E155-4F1D-BDFF-11957FCD4467}'],
  ]);
});

test('product and package codes follow the contents', async () => {
  assert.equal(guid5('product/abc'), '{C76B8095-D319-5307-9B10-EEFB821A5A92}', 'a name-based GUID as Python\'s uuid5 gives it');
  const other = await msiInputs(rel, { version: '9.9.9' });
  const edited = await msiInputs(rel, { files: [rel.installed[0], { name: 'README.txt', data: Buffer.from('x') }] });
  const again = await msiInputs(rel);
  assert.deepEqual([again.productCode, again.packageCode], [inputs.productCode, inputs.packageCode]);
  const codes = [inputs, other, edited].flatMap((i) => [i.productCode, i.packageCode]);
  assert.equal(new Set(codes).size, 6, 'another version or another file gives other codes');
  for (const c of codes) assert.match(c, /^\{[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\}$/);
  assert.deepEqual(msiProblems(msi, other).filter((p) => /product version|product code|package code/.test(p)).length, 3, 'the installer is not that of another version');
});

test('the reader of the package: names, summary, and damage is noticed', () => {
  // names of table streams: two characters of the 64 packed into one, a single one alone, a mark in front
  const SIXTY_FOUR = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._';
  const encode = (name) => {
    let out = '';
    for (let i = 0; i < name.length; ) {
      const a = SIXTY_FOUR.indexOf(name[i]);
      const b = i + 1 < name.length ? SIXTY_FOUR.indexOf(name[i + 1]) : -1;
      if (a >= 0 && b >= 0) out += String.fromCharCode(0x3800 + a + (b << 6));
      else out += a >= 0 ? String.fromCharCode(0x4800 + a) : name[i];
      i += a >= 0 && b >= 0 ? 2 : 1;
    }
    return out;
  };
  for (const name of ['_StringPool', '_Tables', 'Property', 'File', 'Icon.AppIcon.ico', 'app.cab', 'A', 'x-y z']) assert.equal(decodeStreamName(encode(name)), name);
  assert.equal(encode('File').length, 2);
  assert.equal(guid(Buffer.from('84100c0000000000c000000000000046', 'hex')), '{000C1084-0000-0000-C000-000000000046}');
  const cfb = readCfb(msi);
  assert.ok(cfb.streams.has('\u4840' + encode('_StringPool')) && cfb.streams.has('\u4840' + encode('Property')) && cfb.streams.has(encode('app.cab')), 'the streams carry these packed names');
  assert.equal(cfb.clsid, '{000C1084-0000-0000-C000-000000000046}');
  const summary = cfb.streams.get('\u0005SummaryInformation');
  const props = readSummary(summary.data);
  assert.equal(props.get(9).value, inputs.packageCode);
  // offsetOf() leads to the same bytes in the file as the stream holds
  for (const i of [0, 1, 63, 64, 65, summary.size - 1]) assert.equal(msi[summary.offsetOf(i)], summary.data[i], `byte ${i}`);
  // stamping the package again with its own values changes nothing; with others, only those bytes
  assert.ok(withSummary(msi, { revision: inputs.packageCode, time: new Date(`${RELEASED}T12:00:00Z`) }).equals(msi));
  const stamped = withSummary(msi, { revision: '{00000000-0000-5000-8000-000000000000}', time: new Date('2001-02-03T04:05:06Z') });
  const changed = [...stamped.keys()].filter((i) => stamped[i] !== msi[i]).length;
  assert.ok(changed > 20 && changed <= 54, `${changed} bytes changed`);
  assert.equal(readMsi(stamped).summary.created.toISOString(), '2001-02-03T04:05:06.000Z');
  assert.throws(() => withSummary(msi, { revision: 'no code', time: new Date() }), /package code/);
  // text outside ASCII would be read differently on machines with different code pages
  const pool = cfb.streams.get('\u4840' + encode('_StringData'));
  const at = pool.data.indexOf(Buffer.from('BPHE design sheet'));
  assert.ok(at >= 0);
  const accented = Buffer.from(msi);
  accented[pool.offsetOf(at + 5)] = 0xe9;
  assert.ok(msiPolicyProblems(accented).some((p) => /code page/.test(p)));
  // damage
  assert.throws(() => readMsi(Buffer.alloc(2048)), /signature/);
  assert.throws(() => readMsi(msi.subarray(0, msi.length - 5000)), /compound file|installer database|cabinet/);
  const cabAt = msi.indexOf(Buffer.from('MSCF'));
  const broken = Buffer.from(msi);
  broken[cabAt + 3000] ^= 0xff;
  assert.ok(msiProblems(broken, inputs).some((p) => /cabinet is not readable|checksum|not the BPHE-Designer\.html of this build/.test(p)), 'a flipped byte in the cabinet');
});

test('the test installers of the upgrade checks belong to the present build', async () => {
  const fixtures = await fixtureInputs(rel);
  const read = Object.fromEntries(FIXTURES.map((name) => [name, readFileSync(join(FIXTURE_DIR, `${name}.msi`))]));
  for (const name of FIXTURES) assert.deepEqual(msiProblems(read[name], fixtures[name]), [], `tests/fixtures/${name}.msi (run "npm run build")`);
  // an older version, another build of this version, a newer version: four different products of one family
  assert.deepEqual([fixtures.older.version, fixtures.sibling.version, fixtures.newer.version], ['0.9.0', VERSION, '99.0.0']);
  assert.equal(new Set([inputs, ...Object.values(fixtures)].map((i) => i.productCode)).size, 4);
  assert.equal(new Set([inputs, ...Object.values(fixtures)].map((i) => i.packageCode)).size, 4);
  for (const name of FIXTURES) {
    const property = Object.fromEntries(readMsi(read[name]).tables.Property.rows.map((r) => [r.Property, r.Value]));
    assert.equal(property.UpgradeCode, UPGRADE_CODE, name);
  }
  if (wixl) for (const name of FIXTURES) assert.ok((await buildMsi(fixtures[name])).equals(read[name]), `${name}.msi comes out of the build byte for byte`);
});

test('the installer comes out of the build byte for byte', needsWixl, async () => {
  assert.ok((await buildMsi(inputs)).equals(msi), 'a rebuild differs from dist/');
});

test('the rules for the package notice what they are there for', needsWixl, async () => {
  const wxs = inputs.wxs.toString('utf8');
  const variant = async (edit, files) => msiPolicyProblems(await buildMsiUnchecked({ ...inputs, wxs: Buffer.from(edit(wxs)), files: files ?? inputs.files }));
  const once = (text, find, replacement) => {
    assert.equal(text.split(find).length, 2, `one "${find}"`);
    return text.replace(find, replacement);
  };
  assert.deepEqual(await variant((x) => x), [], 'the package as it is');
  const cases = [
    ['for all users', (x) => once(x, 'InstallScope="perUser"', 'InstallScope="perMachine"'), /administrator rights|ALLUSERS/],
    ['a custom action', (x) => once(x, '<Feature ', '<CustomAction Id="Run" Directory="INSTALLDIR" ExeCommand="cmd.exe /c echo" /><InstallExecuteSequence><Custom Action="Run" After="InstallFiles" /></InstallExecuteSequence><Feature '), /runs Run|CustomAction/],
    ['a binary', (x) => once(x, '<Feature ', '<Binary Id="Blob" SourceFile="bphe.ico" /><Feature '), /streams inside|Binary/],
    ['a value in the registry of the machine', (x) => once(x, 'Root="HKCU" Key="Software\\BPHE Designer" Name="InstallDir"', 'Root="HKLM" Key="Software\\BPHE Designer" Name="InstallDir"'), /registry value outside/],
    ['a value elsewhere in the registry', (x) => once(x, 'Key="Software\\BPHE Designer" Name="DesktopShortcut"', 'Key="Software\\Microsoft\\Windows\\CurrentVersion\\Run" Name="DesktopShortcut"'), /registry value outside/],
    ['a line in an .ini file', (x) => once(x, '<RemoveFolder ', '<IniFile Id="Ini" Action="addLine" Directory="INSTALLDIR" Name="x.ini" Section="s" Key="k" Value="v" /><RemoveFolder '), /tables that hold rows/],
    ['a folder of its own making', (x) => once(x, '<RemoveFolder ', '<CreateFolder /><RemoveFolder '), /tables that hold rows/],
    ['a folder of the machine', (x) => once(x, '<Directory Id="LocalAppDataFolder">', '<Directory Id="ProgramFilesFolder">'), /not a folder of the current user/],
    ['a shortcut with arguments', (x) => once(x, 'Id="SDesktop" Name="BPHE Designer" Target="[#FHtml]"', 'Id="SDesktop" Name="BPHE Designer" Target="[#FHtml]" Arguments="/x"'), /does not simply open/],
    ['a shortcut to something else', (x) => once(x, 'Id="SMenu" Name="BPHE Designer" Target="[#FHtml]"', 'Id="SMenu" Name="BPHE Designer" Target="[SystemFolder]cmd.exe"'), /does not simply open/],
  ];
  for (const [what, edit, expected] of cases) {
    const problems = await variant(edit);
    assert.ok(problems.some((p) => expected.test(p)), `${what}: ${JSON.stringify(problems)}`);
  }
  const exe = [{ name: INSTALLED_HTML, data: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]) }, inputs.files[1]];
  assert.ok((await variant((x) => x, exe)).some((p) => /starts like an executable/.test(p)));
  const script = await variant((x) => once(x, 'Name="README.txt" Source="README.txt"', 'Name="README.cmd" Source="README.txt"'));
  assert.ok(script.some((p) => /neither a web document nor a text/.test(p)), JSON.stringify(script));
});
