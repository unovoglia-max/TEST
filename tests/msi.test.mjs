// The Windows installer in dist/: it must be the installer of the present build, hold nothing but
// the two documents, three registry values of the current user and two shortcuts, and come out of
// the build byte for byte. The package is read by tools/msi_lib.mjs, which is independent of the
// tools that build it; the parts that need those tools (wixl) are skipped where they are missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { ROOT } from './helpers.mjs';
import { VERSION, RELEASED } from '../js/ui/version.js';
import { buildRelease, msiName, INSTALLED_HTML } from '../tools/build_standalone.mjs';
import {
  msiInputs, msiProblems, msiPolicyProblems, policyProblems, packageProblems, buildMsi, buildMsiUnchecked, haveWixl, guid5, fixtureInputs, validVersion,
  FIXTURES, FIXTURE_DIR, UPGRADE_CODE, REGISTRY_KEY, DOWNGRADE_MESSAGE, ALL_USERS_MESSAGE,
} from '../tools/build_msi.mjs';
import { readMsi, readCab, readSummary, withSummary, readCfb, decodeStreamName, guid, cabChecksum, readLnk } from '../tools/msi_lib.mjs';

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
  assert.equal(cab.blocks, Math.ceil(cab.files.reduce((a, f) => a + f.data.length, 0) / 32768), 'the cabinet is cut into blocks of 32 KB');
  assert.equal(cab.checked, cab.blocks, 'every block of the cabinet carries a checksum, and each one is right');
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

// What Windows does with these rows (an older product is removed, an older installer and an
// installation for all users are refused) is not seen here: tools/msi_install_check.mjs installs
// the packages over one another and looks.
test('the package tells the installer to replace older builds and the same version, and to refuse an older installer and an installation for all users', () => {
  assert.deepEqual(rows('Upgrade').map((r) => [r.UpgradeCode, r.VersionMin, r.VersionMax, r.Attributes, r.ActionProperty]), [
    [UPGRADE_CODE, null, VERSION, 1, 'WIX_UPGRADE_DETECTED'], // older: removed
    [UPGRADE_CODE, VERSION, VERSION, 0x301, 'WIX_SAME_VERSION_UPGRADE_DETECTED'], // another build of this version: removed
    [UPGRADE_CODE, VERSION, null, 2, 'WIX_DOWNGRADE_DETECTED'], // newer: only detected
  ]);
  assert.deepEqual(rows('LaunchCondition').map((r) => [r.Condition, r.Description]), [
    ['NOT WIX_DOWNGRADE_DETECTED', DOWNGRADE_MESSAGE],
    ['Installed OR NOT ALLUSERS', ALL_USERS_MESSAGE], // removing or repairing what is installed is never refused
  ]);
  const order = Object.fromEntries(rows('InstallExecuteSequence').map((r) => [r.Action, r.Sequence]));
  assert.ok(order.FindRelatedProducts < order.LaunchConditions, 'the newer product is found before the condition is tested');
  assert.ok(order.LaunchConditions < order.InstallInitialize, 'the conditions are tested before anything is written');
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
  // the release date decides the time stamps inside the package, so another date is another package
  const later = await msiInputs({ ...rel, released: '2031-01-02' });
  assert.ok(later.productCode !== inputs.productCode && later.packageCode !== inputs.packageCode, 'another release date gives other codes');
  // a version Windows Installer cannot compare never becomes an installer
  for (const v of ['1.2.0', '0.9.0', '99.0.0', '255.255.65535', '0.0.0']) assert.ok(validVersion(v), v);
  for (const v of ['256.0.0', '1.256.0', '1.2.65536', '1.2', '1.2.3.4', '1.2.x', '', undefined, '1.2.0-beta', ' 1.2.0', '1.2.0\n']) assert.ok(!validVersion(v), String(v));
  await assert.rejects(msiInputs(rel, { version: '1.2.65536' }), /cannot be the version of an installer/);
  await assert.rejects(msiInputs(rel, { version: '300.0.0' }), /cannot be the version of an installer/);
});

test('the checks compare the package with what it was built from, part by part', () => {
  // the package is the one of dist/; what it is said to be built from differs in one part at a time
  const said = (change) => {
    const other = { ...inputs, files: inputs.files.map((f) => ({ ...f })) };
    change(other);
    return msiProblems(msi, other);
  };
  const flipped = (data) => {
    const copy = Buffer.from(data);
    copy[copy.length >> 1] ^= 0x20;
    return copy;
  };
  const cases = [
    ['a web document of the same length with one other byte', (i) => (i.files[0].data = flipped(i.files[0].data)), [/^BPHE-Designer\.html in the installer is not the BPHE-Designer\.html of this build$/, /^file hashes/]],
    ['a read-me of the same length with one other byte', (i) => (i.files[1].data = flipped(i.files[1].data)), [/^README\.txt in the installer is not the README\.txt of this build$/, /^file hashes/]],
    ['a longer web document', (i) => (i.files[0].data = Buffer.concat([i.files[0].data, Buffer.from(' ')])), [/^files:/, /in the installer is not the/, /^file hashes/]],
    ['another file name', (i) => (i.files[0].name = 'other.html'), [/^files:/]],
    ['another icon', (i) => (i.icon = flipped(i.icon)), [/^icon:/]],
    ['another version', (i) => (i.version = '1.2.1'), [/^product version/, /^subject/]],
    ['another product code', (i) => (i.productCode = '{00000000-0000-5000-8000-000000000000}'), [/^product code/]],
    ['another package code', (i) => (i.packageCode = '{00000000-0000-5000-8000-000000000000}'), [/^package code/]],
    ['another release date', (i) => (i.released = '2031-01-02'), [/^time of creation/, /^time of saving/]],
  ];
  for (const [what, change, expected] of cases) {
    const problems = said(change);
    assert.equal(problems.length, expected.length, `${what}: ${JSON.stringify(problems).slice(0, 400)}`);
    for (const pattern of expected) assert.ok(problems.some((p) => pattern.test(p)), `${what}: nothing like ${pattern} in ${JSON.stringify(problems).slice(0, 400)}`);
  }
  assert.deepEqual(said(() => {}), [], 'and nothing is said about the build it is of');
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

test('the rules for the package refuse changes to its rows, one named danger at a time', () => {
  // the package is read, one thing is changed in what was read, and the rules must name it
  const changed = (change) => {
    const copy = readMsi(msi);
    change(copy, (name) => copy.tables[name].rows);
    return policyProblems(copy);
  };
  const row = (list, column, value) => list.find((r) => r[column] === value);
  assert.deepEqual(changed(() => {}), [], 'the package as it is');
  const OTHER = '{11111111-1111-4111-8111-111111111111}';
  const cases = [
    // folders
    ['a start-up folder inside the Start menu', (pkg, of) => of('Directory').push({ Directory: 'StartupFolder', Directory_Parent: 'ProgramMenuFolder', DefaultDir: 'Startup' }), /rows of Directory/],
    ['a second root', (pkg, of) => of('Directory').push({ Directory: 'OTHERROOT', Directory_Parent: null, DefaultDir: 'Other' }), /rows of Directory/],
    ['the program folder at the root of the drive', (pkg, of) => (row(of('Directory'), 'Directory', 'INSTALLDIR').Directory_Parent = 'TARGETDIR'), /rows of Directory/],
    ['a folder of the machine', (pkg, of) => (row(of('Directory'), 'Directory', 'LocalAppDataFolder').Directory = 'ProgramFilesFolder'), /not a folder of the current user/],
    // components
    ['a component at the root of the drive', (pkg, of) => (row(of('Component'), 'Component', 'CDesktop').Directory_ = 'TARGETDIR'), /rows of Component/],
    ['a component keyed to a file', (pkg, of) => Object.assign(row(of('Component'), 'Component', 'CApp'), { Attributes: 0, KeyPath: 'FHtml' }), /rows of Component/],
    ['a component with a condition', (pkg, of) => (row(of('Component'), 'Component', 'CMenu').Condition = 'VersionNT'), /rows of Component/],
    ['a component with another GUID', (pkg, of) => (row(of('Component'), 'Component', 'CApp').ComponentId = OTHER), /rows of Component/],
    ['a component that is left out of the feature', (pkg, of) => of('FeatureComponents').pop(), /rows of FeatureComponents/],
    ['a feature that is not installed', (pkg, of) => (of('Feature')[0].Level = 0), /rows of Feature/],
    // related products
    ['products of another family are looked for and removed', (pkg, of) => of('Upgrade').push({ UpgradeCode: OTHER, VersionMin: '0.0.0', VersionMax: null, Language: null, Attributes: 0, Remove: null, ActionProperty: 'OTHERPRODUCT' }), /rows of Upgrade/],
    ['a newer product is removed instead of being left alone', (pkg, of) => (row(of('Upgrade'), 'ActionProperty', 'WIX_DOWNGRADE_DETECTED').Attributes = 0), /rows of Upgrade/],
    ['an installation for all users is not refused', (pkg, of) => of('LaunchCondition').splice(of('LaunchCondition').findIndex((r) => /ALLUSERS/.test(r.Condition)), 1), /rows of LaunchCondition/],
    ['an older installer is not refused', (pkg, of) => of('LaunchCondition').splice(of('LaunchCondition').findIndex((r) => /DOWNGRADE/.test(r.Condition)), 1), /rows of LaunchCondition/],
    // files
    ['files are removed by name', (pkg, of) => of('RemoveFile').push({ FileKey: 'RmAll', Component_: 'CApp', FileName: '*.*', DirProperty: 'DesktopFolder', InstallMode: 1 }), /rows of RemoveFile/],
    ['the folder is emptied on installation', (pkg, of) => Object.assign(of('RemoveFile')[0], { FileName: '*.*', InstallMode: 3 }), /rows of RemoveFile/],
    ['a file that is taken from outside the cabinet', (pkg, of) => (of('File')[1].Attributes = 8704), /installed files/],
    ['a third file', (pkg, of) => of('File').push({ File: 'FMore', Component_: 'CApp', FileName: 'more.html', FileSize: 1, Version: null, Language: null, Attributes: 512, Sequence: 3 }), /installed files/],
    ['a file under a script name', (pkg, of) => (of('File')[1].FileName = 'README.cmd'), /neither a web document nor a text/],
    ['a file without its hash', (pkg, of) => of('MsiFileHash').pop(), /files with a hash/],
    ['a cabinet outside the package', (pkg, of) => (of('Media')[0].Cabinet = 'app.cab'), /rows of Media/],
    ['a second disk', (pkg, of) => of('Media').push({ DiskId: 2, LastSequence: 3, DiskPrompt: null, Cabinet: '#more.cab', VolumeLabel: null, Source: null }), /rows of Media/],
    // shortcuts
    ['a shortcut with a hot key', (pkg, of) => (of('Shortcut')[0].Hotkey = 1601), /rows of Shortcut/],
    ['a shortcut that starts minimized', (pkg, of) => (of('Shortcut')[1].ShowCmd = 7), /rows of Shortcut/],
    ['a shortcut with arguments', (pkg, of) => (of('Shortcut')[0].Arguments = '/x'), /does not simply open/],
    ['a shortcut to another program', (pkg, of) => (of('Shortcut')[1].Target = '[SystemFolder]cmd.exe'), /does not simply open/],
    ['a shortcut that starts with Windows', (pkg, of) => (of('Shortcut')[0].Directory_ = 'StartupFolder'), /rows of Shortcut/],
    ['another icon', (pkg, of) => of('Icon').push({ Name: 'Other.exe', Data: 'Icon.Other.exe' }), /rows of Icon/],
    ['an icon that is no icon', (pkg) => pkg.streams.set('Icon.AppIcon.ico', Buffer.from('MZ\u0000\u0000\u0000\u0000')), /not an icon file/],
    // registry
    ['a value in the registry of the machine', (pkg, of) => (of('Registry')[0].Root = 2), /registry value outside/],
    ['a value that starts a program at sign-in', (pkg, of) => (of('Registry')[1].Key = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run'), /registry value outside/],
    ['another value under its own key', (pkg, of) => (row(of('Registry'), 'Name', 'DesktopShortcut').Value = 'cmd.exe'), /rows of Registry/],
    ['a fourth value', (pkg, of) => of('Registry').push({ Registry: 'regMore', Root: 1, Key: REGISTRY_KEY, Name: 'More', Value: 'x', Component_: 'CApp' }), /rows of Registry/],
    // actions
    ['a restart is scheduled', (pkg, of) => of('InstallExecuteSequence').push({ Action: 'ScheduleReboot', Condition: null, Sequence: 6700 }), /runs ScheduleReboot/],
    ['an action of its own', (pkg, of) => of('InstallUISequence').push({ Action: 'Run', Condition: null, Sequence: 1250 }), /runs Run/],
    ['an action in another place', (pkg, of) => (row(of('InstallExecuteSequence'), 'Action', 'RemoveExistingProducts').Sequence = 6550), /order of InstallExecuteSequence/],
    ['an action with a condition', (pkg, of) => (row(of('InstallExecuteSequence'), 'Action', 'LaunchConditions').Condition = '0'), /LaunchConditions has a condition/],
    ['an action left out', (pkg, of) => of('InstallExecuteSequence').splice(of('InstallExecuteSequence').findIndex((r) => r.Action === 'RemoveShortcuts'), 1), /order of InstallExecuteSequence/],
    ['a row in a table the package has no use for', (pkg) => pkg.tables.CustomAction.rows.push({ Action: 'Run', Type: 34, Source: 'INSTALLDIR', Target: 'cmd.exe' }), /tables that hold rows/],
    // properties and summary
    ['a property of its own', (pkg, of) => of('Property').push({ Property: 'REBOOT', Value: 'Force' }), /^properties/],
    ['for all users', (pkg, of) => of('Property').push({ Property: 'ALLUSERS', Value: '1' }), /sets ALLUSERS=1/],
    ['another manufacturer', (pkg, of) => (row(of('Property'), 'Property', 'Manufacturer').Value = 'Somebody else'), /property Manufacturer/],
    ['another family of products', (pkg, of) => (row(of('Property'), 'Property', 'UpgradeCode').Value = OTHER), /property UpgradeCode/],
    ['a version beyond what the installer compares', (pkg, of) => (row(of('Property'), 'Property', 'ProductVersion').Value = '1.2.70000'), /not one Windows Installer can compare/],
    ['administrator rights are asked for', (pkg) => (pkg.summary.words = 2), /needs no administrator rights/],
    ['for 64-bit Windows only', (pkg) => (pkg.summary.template = 'x64;1033'), /platform and language/],
    ['a newer Windows Installer is asked for', (pkg) => (pkg.summary.pages = 500), /summary of the package/],
    // what else the file holds
    ['a stream of its own', (pkg) => pkg.streams.set('Binary.Blob', Buffer.from('x')), /streams inside the package/],
    ['a package inside the package', (pkg) => pkg.storages.push('Sub'), /storages inside the package/],
    ['text outside ASCII', (pkg) => pkg.strings.push('\u00e9'), /code page/],
    ['a code page', (pkg) => (pkg.codepage = 949), /code page/],
    ['a block of the cabinet without checksum', (pkg) => {
      const cab = Buffer.from(pkg.streams.get('app.cab'));
      cab.writeUInt32LE(0, cab.readUInt32LE(36)); // the first data block of the first folder
      pkg.streams.set('app.cab', cab);
    }, /1 of the 44 data blocks of the cabinet carry no checksum/],
    ['another name in the cabinet', (pkg) => {
      const cab = Buffer.from(pkg.streams.get('app.cab'));
      cab.write('X', cab.indexOf(Buffer.from('FReadme\u0000')), 'latin1');
      pkg.streams.set('app.cab', cab);
    }, /files in the cabinet/],
    ['a damaged cabinet', (pkg) => {
      const cab = Buffer.from(pkg.streams.get('app.cab'));
      cab[cab.readUInt32LE(36) + 100] ^= 0xff;
      pkg.streams.set('app.cab', cab);
    }, /cabinet is not readable.*wrong checksum/],
  ];
  for (const [what, change, expected] of cases) {
    const problems = changed(change);
    assert.ok(problems.some((p) => expected.test(p)), `${what}: ${JSON.stringify(problems)}`);
  }
  assert.ok(cases.length >= 50, `${cases.length} cases`);
});

test('no cell, no row and no stream of the package can change without the checks noticing', () => {
  const base = readMsi(msi);
  const copyOf = () => {
    const copy = readMsi(msi);
    copy.streams = new Map(base.streams); // the same bytes: they are not changed here, so they need not be unpacked again
    return copy;
  };
  assert.deepEqual(packageProblems(copyOf(), inputs), [], 'the package as it is');
  const unnoticed = [];
  let tried = 0;
  const tryIt = (what, change) => {
    const copy = copyOf();
    change(copy);
    tried++;
    if (packageProblems(copy, inputs).length === 0) unnoticed.push(what);
  };
  const tables = Object.keys(base.tables).filter((t) => base.tables[t].rows.length);
  assert.equal(tables.length, 19);
  for (const table of tables) {
    const { columns, rows: all } = base.tables[table];
    all.forEach((r, i) => {
      for (const c of columns) {
        const now = r[c.name];
        const other = c.kind === 'integer' ? (now === null ? 1 : now + 1) : now === null ? 'x' : `${now}x`;
        tryIt(`${table}[${i}].${c.name}: ${JSON.stringify(now)} -> ${JSON.stringify(other)}`, (pkg) => (pkg.tables[table].rows[i][c.name] = other));
        if (now !== null && c.nullable) tryIt(`${table}[${i}].${c.name}: ${JSON.stringify(now)} -> empty`, (pkg) => (pkg.tables[table].rows[i][c.name] = null));
      }
      tryIt(`${table}[${i}] left out`, (pkg) => pkg.tables[table].rows.splice(i, 1));
      tryIt(`${table}[${i}] twice`, (pkg) => pkg.tables[table].rows.push({ ...pkg.tables[table].rows[i] }));
    });
  }
  // every table without rows: a row in it
  for (const table of Object.keys(base.tables).filter((t) => !base.tables[t].rows.length)) {
    tryIt(`a row in ${table}`, (pkg) => pkg.tables[table].rows.push(Object.fromEntries(pkg.tables[table].columns.map((c) => [c.name, c.kind === 'integer' ? 1 : 'x']))));
  }
  // the summary; "application" names the tool that built the package and is left to the byte-for-byte test
  for (const key of Object.keys(base.summary).filter((k) => k !== 'application')) {
    const now = base.summary[key];
    tryIt(`summary ${key}`, (pkg) => (pkg.summary[key] = now instanceof Date ? new Date(now.getTime() + 1000) : typeof now === 'number' ? now + 1 : `${now}x`));
  }
  // the streams
  for (const name of base.streams.keys()) {
    tryIt(`stream ${JSON.stringify(name)} left out`, (pkg) => pkg.streams.delete(name));
    if (name !== '\u0005SummaryInformation') {
      tryIt(`stream ${JSON.stringify(name)} with another byte`, (pkg) => {
        const other = Buffer.from(pkg.streams.get(name));
        other[other.length - 1] ^= 1;
        pkg.streams.set(name, other);
      });
    }
  }
  tryIt('one more stream', (pkg) => pkg.streams.set('More', Buffer.alloc(1)));
  tryIt('a storage', (pkg) => pkg.storages.push('More'));
  tryIt('another class of file', (pkg) => (pkg.clsid = '{000C1086-0000-0000-C000-000000000046}'));
  tryIt('a code page', (pkg) => (pkg.codepage = 1252));
  assert.deepEqual(unnoticed, [], `${unnoticed.length} of ${tried} changes went unnoticed`);
  assert.ok(tried > 500, `${tried} changes tried`);
});

// A small cabinet made here, block by block, the way the format describes it.
function makeCab(blocks, files, { sums = true } = {}) {
  const header = Buffer.alloc(36);
  const folder = Buffer.alloc(8);
  const entries = files.map((f) => {
    const e = Buffer.alloc(16 + f.name.length + 1);
    e.writeUInt32LE(f.size, 0);
    e.writeUInt32LE(f.offset, 4);
    e.writeUInt16LE(0, 8); // folder
    e.writeUInt16LE(0x20, 14); // archive attribute
    e.write(f.name, 16, 'latin1');
    return e;
  });
  const data = blocks.map(({ packed, plain }) => {
    const head = Buffer.alloc(8);
    head.writeUInt16LE(packed.length, 4);
    head.writeUInt16LE(plain, 6);
    if (sums) head.writeUInt32LE(cabChecksum(head.subarray(4, 8), cabChecksum(packed, 0)), 0);
    return Buffer.concat([head, packed]);
  });
  const filesAt = header.length + folder.length;
  const dataAt = filesAt + entries.reduce((a, e) => a + e.length, 0);
  header.write('MSCF', 0, 'latin1');
  header.writeUInt32LE(dataAt + data.reduce((a, d) => a + d.length, 0), 8);
  header.writeUInt32LE(filesAt, 16);
  header.writeUInt8(3, 24);
  header.writeUInt8(1, 25);
  header.writeUInt16LE(1, 26); // folders
  header.writeUInt16LE(files.length, 28);
  folder.writeUInt32LE(dataAt, 0);
  folder.writeUInt16LE(blocks.length, 4);
  folder.writeUInt16LE(1, 6); // MSZIP
  return Buffer.concat([header, folder, ...entries, ...data]);
}

test('the reader of cabinets: blocks that refer back into the block before, checksums, damage', () => {
  // text that repeats across the borders of the 32 KB blocks, so that a block is packed against the one before
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const phrase = Buffer.from(Array.from({ length: 3000 }, () => String.fromCharCode(33 + Math.floor(random() * 90))).join(''));
  const whole = Buffer.concat(Array.from({ length: 30 }, (unused, i) => Buffer.concat([phrase, Buffer.from(`#${i};`)])));
  assert.ok(whole.length > 2 * 32768 && whole.length < 3 * 32768);
  const plain = [whole.subarray(0, 32768), whole.subarray(32768, 65536), whole.subarray(65536)];
  const blocks = plain.map((chunk, i) => ({
    packed: Buffer.concat([Buffer.from('CK'), deflateRawSync(chunk, i ? { dictionary: plain[i - 1] } : {})]),
    plain: chunk.length,
  }));
  // the later blocks really need the block before: alone they do not unpack to their text
  const attempt = (f) => {
    try {
      return f();
    } catch {
      return null;
    }
  };
  for (const i of [1, 2]) {
    const alone = attempt(() => inflateRawSync(blocks[i].packed.subarray(2)));
    assert.ok(alone === null || !alone.equals(plain[i]), `block ${i} unpacks without the block before it`);
    assert.ok(blocks[i].packed.length < plain[i].length / 4, 'and it is packed against it');
  }
  const files = [
    { name: 'first', offset: 0, size: 40000 },
    { name: 'second', offset: 40000, size: whole.length - 40000 },
  ];
  const cab = readCab(makeCab(blocks, files));
  assert.deepEqual(cab.files.map((f) => f.name), ['first', 'second']);
  assert.ok(cab.files[0].data.equals(whole.subarray(0, 40000)) && cab.files[1].data.equals(whole.subarray(40000)), 'files that lie across blocks come out whole');
  assert.deepEqual([cab.blocks, cab.checked, cab.compression], [3, 3, ['MSZIP']]);
  // without checksums the cabinet is read, and says so
  const bare = readCab(makeCab(blocks, files, { sums: false }));
  assert.deepEqual([bare.blocks, bare.checked], [3, 0]);
  assert.ok(bare.files[1].data.equals(whole.subarray(40000)));
  // damage: a byte of a block, a block that is shorter than it says, a file outside its folder, a cut cabinet
  const good = makeCab(blocks, files);
  const flipped = Buffer.from(good);
  flipped[flipped.length - 10] ^= 0x40;
  assert.throws(() => readCab(flipped), /block 2 of folder 0 has a wrong checksum/);
  // the same damage without checksums: nothing in the cabinet can tell, so it may come out as other
  // text without a word. That is why the rules for the package ask for a checksum on every block.
  const unsummed = makeCab(blocks, files, { sums: false });
  unsummed[unsummed.length - 10] ^= 0x40;
  const silent = attempt(() => readCab(unsummed));
  assert.ok(silent === null || !Buffer.concat(silent.files.map((f) => f.data)).equals(whole), 'damage never comes out as the right text');
  assert.throws(() => readCab(makeCab(blocks, [{ name: 'long', offset: 0, size: whole.length + 1 }])), /file 0 lies outside its folder/);
  assert.throws(() => readCab(good.subarray(0, good.length - 1)), /the header says/);
  assert.throws(() => readCab(Buffer.concat([Buffer.from('MSCX'), good.subarray(4)])), /wrong signature/);
  // the checksum itself, on the left-over bytes of a block (1, 2 and 3 bytes after the last whole word)
  assert.equal(cabChecksum(Buffer.from([1, 2, 3, 4]), 0), 0x04030201);
  assert.equal(cabChecksum(Buffer.from([1, 2, 3, 4, 5]), 0), 0x04030201 ^ 5);
  assert.equal(cabChecksum(Buffer.from([1, 2, 3, 4, 5, 6]), 0), 0x04030201 ^ 0x0506);
  assert.equal(cabChecksum(Buffer.from([1, 2, 3, 4, 5, 6, 7]), 0), 0x04030201 ^ 0x050607);
});

test('the reader refuses a package with two streams or two tables of one name', () => {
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
  // the directory of the compound file holds each name in 64 bytes of UTF-16, its length in bytes (with the closing zero) after them
  const entryOf = (buf, name) => {
    const bytes = Buffer.from(`${name}\u0000`, 'utf16le');
    for (let at = buf.indexOf(bytes); at >= 0; at = buf.indexOf(bytes, at + 2)) {
      if (at % 64 === 0 && buf.readUInt16LE(at + 64) === bytes.length) return at;
    }
    throw new Error(`no directory entry for ${JSON.stringify(name)}`);
  };
  const icon = entryOf(msi, encode('Icon.AppIcon.ico'));
  const cabinet = entryOf(msi, encode('app.cab'));
  assert.ok(icon !== cabinet);
  const twoStreams = Buffer.from(msi);
  msi.copy(twoStreams, icon, cabinet, cabinet + 66); // the icon's entry now carries the cabinet's name
  assert.throws(() => readCfb(twoStreams), /two streams are named/);
  assert.ok(msiPolicyProblems(twoStreams).some((p) => /not readable as an installer package.*two streams are named/.test(p)));
  // two streams whose names are spelled differently in the file and read as one name: the icon's
  // entry is given the cabinet's name in plain letters, which the cabinet's own entry holds packed
  const spelledTwice = Buffer.from(msi);
  spelledTwice.fill(0, icon, icon + 64);
  spelledTwice.write('app.cab', icon, 'utf16le');
  spelledTwice.writeUInt16LE(2 * ('app.cab'.length + 1), icon + 64);
  const raw = [...readCfb(spelledTwice).streams.keys()];
  assert.ok(raw.includes('app.cab') && raw.includes(encode('app.cab')) && encode('app.cab') !== 'app.cab', 'the file itself holds two different names');
  assert.equal(decodeStreamName('app.cab'), decodeStreamName(encode('app.cab')));
  assert.throws(() => readMsi(spelledTwice), /installer database: two streams are named "app\.cab"/);
  assert.ok(msiPolicyProblems(spelledTwice).some((p) => /not readable as an installer package.*two streams are named/.test(p)));
  // two tables of one name: the second entry of the list of tables is made equal to the first
  const tables = readCfb(msi).streams.get('\u4840' + encode('_Tables'));
  const twoTables = Buffer.from(msi);
  for (const i of [0, 1]) twoTables[tables.offsetOf(2 + i)] = msi[tables.offsetOf(i)];
  assert.throws(() => readMsi(twoTables), /a table is listed twice/);
});

// A shortcut file made here: the header, the place of the target, and the texts.
function makeLnk({ base, wideBase, workingDir, icon }) {
  const header = Buffer.alloc(0x4c);
  header.writeUInt32LE(0x4c, 0);
  Buffer.from('0114020000000000c000000000000046', 'hex').copy(header, 4);
  header.writeUInt32LE(2 | 0x10 | 0x40 | 0x80, 0x14); // place of the target, working folder, icon, Unicode texts
  const headerSize = wideBase ? 0x24 : 0x1c;
  const baseBytes = Buffer.concat([base, Buffer.from([0])]);
  const wide = wideBase ? Buffer.from(`${wideBase}\u0000`, 'utf16le') : Buffer.alloc(0);
  const info = Buffer.alloc(headerSize + baseBytes.length + 1 + wide.length + (wideBase ? 2 : 0));
  info.writeUInt32LE(info.length, 0);
  info.writeUInt32LE(headerSize, 4);
  info.writeUInt32LE(1, 8); // a path on this machine
  info.writeUInt32LE(headerSize, 16); // the path in the code page of the machine
  info.writeUInt32LE(headerSize + baseBytes.length, 24); // what follows it: nothing
  baseBytes.copy(info, headerSize);
  if (wideBase) {
    info.writeUInt32LE(headerSize + baseBytes.length + 1, 28);
    info.writeUInt32LE(headerSize + baseBytes.length + 1 + wide.length, 32);
    wide.copy(info, headerSize + baseBytes.length + 1);
  }
  const text = (t) => {
    const b = Buffer.alloc(2 + 2 * t.length);
    b.writeUInt16LE(t.length, 0);
    b.write(t, 2, 'utf16le');
    return b;
  };
  return Buffer.concat([header, info, text(workingDir), text(icon)]);
}

test('the reader of shortcuts: a Unicode path is read, a path in the code page of the machine is not guessed', () => {
  const dir = 'C:\\Users\\\ud64d\uae38\ub3d9\\AppData\\Local\\Programs\\BPHE Designer';
  // the user's name in the Korean code page (cp949), as Windows writes it where the path fits that code page
  const cp949 = Buffer.concat([Buffer.from('C:\\Users\\', 'latin1'), Buffer.from('c8abb1e6b5bf', 'hex'), Buffer.from(`\\AppData\\Local\\Programs\\BPHE Designer\\${INSTALLED_HTML}`, 'latin1')]);
  const both = readLnk(makeLnk({ base: cp949, wideBase: `${dir}\\${INSTALLED_HTML}`, workingDir: dir, icon: `${dir}\\icon.ico` }));
  assert.equal(both.target, `${dir}\\${INSTALLED_HTML}`, 'the Unicode path wins');
  assert.equal(both.targetName, INSTALLED_HTML);
  assert.equal(both.workingDir, dir);
  const local = readLnk(makeLnk({ base: cp949, workingDir: dir, icon: `${dir}\\icon.ico` }));
  assert.equal(local.target, null, 'no guess at the code page');
  assert.equal(local.targetName, INSTALLED_HTML, 'the file name at its end is ASCII and is read');
  assert.equal(local.workingDir, dir, 'the working folder is a Unicode text of the file');
  assert.equal(local.icon, `${dir}\\icon.ico`);
  const ascii = readLnk(makeLnk({ base: Buffer.from(`C:\\Users\\me\\x\\${INSTALLED_HTML}`, 'latin1'), workingDir: 'C:\\Users\\me\\x', icon: 'i.ico' }));
  assert.deepEqual([ascii.target, ascii.targetName, ascii.arguments], [`C:\\Users\\me\\x\\${INSTALLED_HTML}`, INSTALLED_HTML, null]);
  // a name that is itself outside ASCII is not read at all
  const named = readLnk(makeLnk({ base: Buffer.concat([Buffer.from('C:\\x\\', 'latin1'), Buffer.from('c8ab', 'hex'), Buffer.from('.html', 'latin1')]), workingDir: 'C:\\x', icon: 'i.ico' }));
  assert.deepEqual([named.target, named.targetName], [null, null]);
  assert.throws(() => readLnk(Buffer.alloc(100)), /not a shortcut file/);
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
    // what an earlier form of the rules let through (found by an independent review)
    ['a start-up folder inside the Start menu', (x) => once(x, '<Directory Id="ProgramMenuFolder">', '<Directory Id="ProgramMenuFolder"><Directory Id="StartupFolder" Name="Startup" />'), /rows of Directory/],
    ['a shortcut in another folder', (x) => once(x, 'Id="SDesktop" Name="BPHE Designer"', 'Id="SDesktop" Directory="ProgramMenuFolder" Name="BPHE Designer"'), /rows of Shortcut/],
    ['a component at the root of the drive', (x) => x.replace(/<Directory Id="DesktopFolder">([\s\S]*?)<\/Directory>(\s*<\/Directory>\s*<Feature)/, (all, inner, rest) => inner + rest), /rows of Component/],
    ['products of another family are looked for', (x) => once(x, '<Media Id="1"', '<Upgrade Id="{11111111-1111-4111-8111-111111111111}"><UpgradeVersion Minimum="0.0.0" Property="OTHERPRODUCT" /></Upgrade><Media Id="1"'), /rows of Upgrade/],
    ['a cabinet outside the package', (x) => once(x, 'EmbedCab="yes"', 'EmbedCab="no"'), /rows of Media/],
    ['a restart', (x) => once(x, '<Feature ', '<InstallExecuteSequence><ScheduleReboot After="InstallFinalize" /></InstallExecuteSequence><Feature '), /runs ScheduleReboot/],
    ['a property of its own', (x) => once(x, '<Feature ', '<Property Id="REBOOT" Value="Force" /><Feature '), /^properties/],
    ['a file association', (x) => once(x, '<RemoveFolder ', '<ProgId Id="x.y"><Extension Id="html"><Verb Id="open" TargetFile="FHtml" /></Extension></ProgId><RemoveFolder '), /registry value outside the product's key of the current user: root 0, \.html/],
    ['a service is stopped', (x) => once(x, '<RemoveFolder ', '<ServiceControl Id="S" Name="Spooler" Stop="install" /><RemoveFolder '), /tables that hold rows/],
    ['an installation for all users is not refused', (x) => x.replace(/<Condition Message=[^>]*>Installed OR NOT ALLUSERS<\/Condition>/, ''), /rows of LaunchCondition/],
  ];
  for (const [what, edit, expected] of cases) {
    assert.notEqual(edit(wxs), wxs, `${what}: the description of the package was not changed`);
    const problems = await variant(edit);
    assert.ok(problems.some((p) => expected.test(p)), `${what}: ${JSON.stringify(problems)}`);
  }
  const exe = [{ name: INSTALLED_HTML, data: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]) }, inputs.files[1]];
  assert.ok((await variant((x) => x, exe)).some((p) => /starts like an executable/.test(p)));
  const script = await variant((x) => once(x, 'Name="README.txt" Source="README.txt"', 'Name="README.cmd" Source="README.txt"'));
  assert.ok(script.some((p) => /neither a web document nor a text/.test(p)), JSON.stringify(script));
});
