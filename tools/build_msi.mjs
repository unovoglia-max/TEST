// Builds the Windows installer:
//
//   dist/BPHE-Designer-v<version>.msi   installs the single-file program for the current user:
//                                       the web document, a read-me, a Start-menu and a desktop
//                                       shortcut. No administrator rights, no executable code.
//
//   node tools/build_msi.mjs            build into dist/ and list the checksum
//   node tools/build_msi.mjs --check    only say whether dist/ holds the installer of this build
//
// It also builds three small installers of the same product into tests/fixtures/ (an older
// version, another build of this version, a newer version): tools/msi_install_check.mjs installs
// them over one another to see that upgrades work, also on machines without wixl.
//
// Needs wixl (msitools): on Debian or Ubuntu, `sudo apt-get install wixl`. Without it nothing is
// built; the tool then only says whether the installer in dist/ still matches.
// The package is described in installer/bphe.wxs. It is reproducible: the product code and the
// package code are derived from the contents, and the time stamps are those of the release date,
// so the same sources give the same bytes (tests/msi.test.mjs checks this where wixl exists).

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildRelease, checksums, msiName, INSTALLED_HTML } from './build_standalone.mjs';
import { readMsi, readCab, fileHashParts, withSummary } from './msi_lib.mjs';

const run = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** Fixed for the life of the product: installers find each other by it. Never change it. */
export const UPGRADE_CODE = '{EA338359-D6FF-4AAD-9D62-77AB1240B7C3}';
/** Product and package codes are name-based GUIDs in this namespace. */
const NAMESPACE = 'BED324CF-7A3E-4229-92D8-D47013F513BB';
export const PRODUCT_NAME = 'BPHE Designer';
export const MANUFACTURER = 'BPHE Designer project';
/** The installed files by their key in the package, in the order of the cabinet. */
const FILE_KEYS = ['FHtml', 'FReadme'];

/** A name-based GUID (RFC 4122 version 5), in registry form. */
export function guid5(name) {
  const hash = createHash('sha1').update(Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex')).update(name, 'utf8').digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.toString('hex', 0, 16).toUpperCase();
  return `{${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}}`;
}

/**
 * Everything the installer is made from. rel is a release from buildRelease(); `change` replaces the
 * version or the installed files (for the test installers of the upgrade checks).
 */
export async function msiInputs(rel, change = {}) {
  const version = change.version ?? rel.version;
  const files = change.files ?? rel.installed;
  const wxs = await readFile(join(ROOT, 'installer', 'bphe.wxs'));
  const icon = await readFile(join(ROOT, 'installer', 'bphe.ico'));
  const digest = createHash('sha256');
  for (const part of [Buffer.from(version), wxs, icon, ...files.flatMap((f) => [Buffer.from(f.name), f.data])]) {
    digest.update(String(part.length)).update(':').update(part);
  }
  const contents = digest.digest('hex');
  return {
    version,
    released: rel.released,
    name: msiName(version),
    files,
    wxs,
    icon,
    productCode: guid5(`product/${contents}`),
    packageCode: guid5(`package/${contents}`),
  };
}

/** The installers of the upgrade checks: name -> what they are made from. Small stand-ins for the program, never distributed. */
export const FIXTURES = ['older', 'sibling', 'newer'];
export const FIXTURE_DIR = join(ROOT, 'tests', 'fixtures');
export async function fixtureInputs(rel) {
  const files = (word) => [
    { name: INSTALLED_HTML, data: Buffer.from(`<!DOCTYPE html>\n<html lang="en"><meta charset="utf-8"><title>BPHE Designer test installer</title><p>${word}</p></html>\n`) },
    { name: 'README.txt', data: Buffer.from(`${word}\r\n`) },
  ];
  return {
    older: await msiInputs(rel, { version: '0.9.0', files: files('an older version, for the upgrade checks') }),
    sibling: await msiInputs(rel, { files: files('another build of the present version, for the upgrade checks') }),
    newer: await msiInputs(rel, { version: '99.0.0', files: files('a newer version, for the upgrade checks') }),
  };
}

export async function haveWixl() {
  return run('wixl', ['--version']).then(
    (r) => r.stdout.trim(),
    () => null,
  );
}

/** Builds the installer and refuses to return one that is not what was asked for. Needs wixl. */
export async function buildMsi(inputs) {
  const msi = await buildMsiUnchecked(inputs);
  const problems = msiProblems(msi, inputs);
  if (problems.length) throw new Error(`the installer that was built is not what was asked for:\n  ${problems.join('\n  ')}`);
  return msi;
}

/** Builds an installer in a scratch folder and returns its bytes, whatever is in it. */
export async function buildMsiUnchecked(inputs) {
  const work = await mkdtemp(join(tmpdir(), 'bphe-msi-'));
  try {
    // the cabinet takes the time of each file from the file: the release date, at noon UTC
    const time = new Date(`${inputs.released}T12:00:00Z`);
    const put = async (name, data) => {
      await writeFile(join(work, name), data);
      await utimes(join(work, name), time, time);
    };
    for (const f of inputs.files) await put(f.name, f.data);
    await put('bphe.ico', inputs.icon);
    await put('bphe.wxs', inputs.wxs);
    await run('wixl', ['-o', 'out.msi', '-D', `Version=${inputs.version}`, '-D', `ProductCode=${inputs.productCode.slice(1, -1)}`, 'bphe.wxs'], {
      cwd: work,
      env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
    });
    // wixl writes a random package code and the time of the build: both are replaced
    return withSummary(await readFile(join(work, 'out.msi')), { revision: inputs.packageCode, time });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

// What the package may contain. It only copies two documents, writes three values under its own
// key of the current user and makes two shortcuts, so everything else is refused by name.
const TABLES_WITH_ROWS = ['AdminExecuteSequence', 'AdminUISequence', 'AdvtExecuteSequence', 'Component', 'Directory', 'Feature', 'FeatureComponents', 'File', 'Icon', 'InstallExecuteSequence', 'InstallUISequence', 'LaunchCondition', 'Media', 'MsiFileHash', 'Property', 'Registry', 'RemoveFile', 'Shortcut', 'Upgrade'];
const SEQUENCES = ['InstallExecuteSequence', 'InstallUISequence', 'AdminExecuteSequence', 'AdminUISequence', 'AdvtExecuteSequence'];
/** The installer's own actions that this package schedules. Any other name is an action of the package's making, or a standard one it has no use for (services, .ini files, environment, ...). */
const ACTIONS = new Set([
  'FindRelatedProducts', 'LaunchConditions', 'ValidateProductID', 'CostInitialize', 'FileCost', 'CostFinalize', 'MigrateFeatureStates',
  'ExecuteAction', 'InstallValidate', 'RemoveExistingProducts', 'InstallInitialize', 'ProcessComponents', 'UnpublishFeatures',
  'RemoveRegistryValues', 'RemoveShortcuts', 'RemoveFiles', 'InstallFiles', 'CreateShortcuts', 'WriteRegistryValues', 'RegisterUser',
  'RegisterProduct', 'PublishFeatures', 'PublishProduct', 'InstallFinalize', 'InstallAdminPackage',
]);
const PROPERTIES = ['ARPNOMODIFY', 'ARPPRODUCTICON', 'Manufacturer', 'ProductCode', 'ProductLanguage', 'ProductName', 'ProductVersion', 'SecureCustomProperties', 'UpgradeCode'];
const USER_FOLDERS = ['DesktopFolder', 'LocalAppDataFolder', 'ProgramMenuFolder'];
export const REGISTRY_KEY = 'Software\\BPHE Designer';

/**
 * What an installer holds beyond what this product's installer may hold: an empty list if it keeps
 * to the rules (current user only, no code of its own, nothing outside its folder, its registry key
 * and its two shortcuts).
 */
export function msiPolicyProblems(msi) {
  let db;
  try {
    db = readMsi(msi);
  } catch (e) {
    return [`not readable as an installer package: ${e.message}`];
  }
  const problems = [];
  const rows = (name) => db.tables[name]?.rows ?? [];
  const sorted = (list) => [...list].sort();
  const same = (what, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  };
  same('class of the file', db.clsid, '{000C1084-0000-0000-C000-000000000046}');
  same('storages inside the package', db.storages, []);
  same('streams inside the package', sorted(db.streams.keys()), sorted(['\u0005SummaryInformation', 'Icon.AppIcon.ico', 'app.cab']));
  same('tables that hold rows', sorted(Object.keys(db.tables).filter((t) => rows(t).length)), TABLES_WITH_ROWS);
  for (const table of SEQUENCES) {
    for (const r of rows(table)) {
      if (!ACTIONS.has(r.Action)) problems.push(`${table} runs ${r.Action}, an action this package has no use for`);
      if (r.Condition !== null) problems.push(`${table}: ${r.Action} has a condition`);
    }
  }
  const property = Object.fromEntries(rows('Property').map((r) => [r.Property, r.Value]));
  same('properties', sorted(Object.keys(property)), PROPERTIES);
  // for the current user: the word count says that no elevation is needed, and nothing asks for all users
  if (!(db.summary.words & 8)) problems.push(`the package does not say that it needs no administrator rights (word count ${db.summary.words})`);
  if ('ALLUSERS' in property) problems.push(`the package sets ALLUSERS=${property.ALLUSERS}: an installation for all users`);
  same('platform and language', db.summary.template, 'Intel;1033');
  for (const d of rows('Directory')) {
    if (d.Directory_Parent === 'TARGETDIR' && !USER_FOLDERS.includes(d.Directory)) problems.push(`folder ${d.Directory} is not a folder of the current user`);
  }
  for (const r of rows('Registry')) {
    if (r.Root !== 1 || r.Key !== REGISTRY_KEY) problems.push(`registry value outside the product's key of the current user: root ${r.Root}, ${r.Key}`);
  }
  const registryKeys = new Set(rows('Registry').map((r) => r.Registry));
  for (const c of rows('Component')) {
    if (c.Attributes !== 4 || !registryKeys.has(c.KeyPath) || c.Condition !== null) problems.push(`component ${c.Component} is not keyed to a registry value of the product`);
  }
  const fileKeys = new Set(rows('File').map((r) => r.File));
  for (const f of rows('File')) if (!/\.(html|txt)$/.test(f.FileName)) problems.push(`installed file ${f.FileName} is neither a web document nor a text`);
  for (const sc of rows('Shortcut')) {
    const key = /^\[#(\w+)\]$/.exec(sc.Target ?? '')?.[1];
    if (!fileKeys.has(key) || sc.Arguments !== null) problems.push(`shortcut ${sc.Shortcut} does not simply open an installed file: ${sc.Target} ${sc.Arguments ?? ''}`);
    if (!USER_FOLDERS.includes(sc.Directory_)) problems.push(`shortcut ${sc.Shortcut} is put in ${sc.Directory_}`);
  }
  const icon = db.streams.get('Icon.AppIcon.ico');
  if (!icon || icon.readUInt32LE(0) !== 0x00010000) problems.push('the icon is not an icon file');
  const cabName = rows('Media')[0]?.Cabinet?.slice(1);
  if (db.streams.has(cabName)) {
    try {
      const cab = readCab(db.streams.get(cabName));
      for (const f of cab.files) if (f.data.subarray(0, 2).toString('latin1') === 'MZ') problems.push(`${f.name} in the cabinet starts like an executable file`);
      if (cab.checked === 0) problems.push('the cabinet carries no checksums');
    } catch (e) {
      problems.push(`the cabinet is not readable: ${e.message}`);
    }
  }
  const odd = db.strings.filter((x) => x !== null && !/^[\x20-\x7e]*$/.test(x));
  if (odd.length || db.codepage !== 0) problems.push(`text that depends on a code page: code page ${db.codepage}, ${JSON.stringify(odd.slice(0, 3))}`);
  return problems;
}

/**
 * What is wrong with an installer, given what it should be made from: an empty list if it is the
 * installer of these inputs and keeps to the rules above. Reads the package with tools/msi_lib.mjs,
 * not with the tools that built it.
 */
export function msiProblems(msi, inputs) {
  const problems = msiPolicyProblems(msi);
  const same = (what, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  };
  let db;
  try {
    db = readMsi(msi);
  } catch {
    return problems;
  }
  const property = Object.fromEntries((db.tables.Property?.rows ?? []).map((r) => [r.Property, r.Value]));
  same('product version', property.ProductVersion, inputs.version);
  same('product code', property.ProductCode, inputs.productCode);
  same('upgrade code', property.UpgradeCode, UPGRADE_CODE);
  same('product name', property.ProductName, PRODUCT_NAME);
  same('manufacturer', property.Manufacturer, MANUFACTURER);
  same('subject', db.summary.subject, `${PRODUCT_NAME} ${inputs.version}`);
  same('package code', db.summary.revision, inputs.packageCode);
  same('time of creation', db.summary.created?.toISOString(), `${inputs.released}T12:00:00.000Z`);
  same('time of saving', db.summary.saved?.toISOString(), `${inputs.released}T12:00:00.000Z`);
  same('files', (db.tables.File?.rows ?? []).map((r) => [r.File, r.FileName, r.FileSize, r.Sequence]), inputs.files.map((f, i) => [FILE_KEYS[i], f.name, f.data.length, i + 1]));
  const media = db.tables.Media?.rows ?? [];
  if (media.length !== 1 || !/^#/.test(media[0].Cabinet ?? '') || !db.streams.has(media[0].Cabinet.slice(1))) problems.push('no single cabinet inside the package');
  else {
    let cab;
    try {
      cab = readCab(db.streams.get(media[0].Cabinet.slice(1)));
    } catch (e) {
      return [...problems, `the cabinet is not readable: ${e.message}`];
    }
    same('names in the cabinet', cab.files.map((f) => f.name), FILE_KEYS.slice(0, inputs.files.length));
    inputs.files.forEach((f, i) => {
      if (!cab.files[i] || Buffer.compare(cab.files[i].data, f.data) !== 0) problems.push(`${f.name} in the installer is not the ${f.name} of this build`);
    });
  }
  same('icon', db.streams.get('Icon.AppIcon.ico')?.equals(inputs.icon) ?? false, true);
  same('file hashes', (db.tables.MsiFileHash?.rows ?? []).map((r) => [r.File_, r.HashPart1, r.HashPart2, r.HashPart3, r.HashPart4]), inputs.files.map((f, i) => [FILE_KEYS[i], ...fileHashParts(f.data)]));
  return problems;
}

// command line
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rel = await buildRelease();
  const inputs = await msiInputs(rel);
  const DIST = join(ROOT, 'dist');
  const path = join(DIST, inputs.name);
  const present = await readFile(path).catch(() => null);
  const stale = present ? msiProblems(present, inputs) : ['there is none'];
  const fixtures = await fixtureInputs(rel);
  for (const name of FIXTURES) {
    const have = await readFile(join(FIXTURE_DIR, `${name}.msi`)).catch(() => null);
    if (!have || msiProblems(have, fixtures[name]).length) stale.push(`tests/fixtures/${name}.msi is ${have ? 'not the test installer of this build' : 'missing'}`);
  }
  const wixl = await haveWixl();
  if (process.argv.includes('--check') || !wixl) {
    if (!stale.length) console.log(`dist/${inputs.name} and the test installers are those of this build`);
    else {
      console.error(`dist/${inputs.name} or a test installer is NOT that of this build:\n  ${stale.join('\n  ')}`);
      if (!wixl) console.error('wixl is not installed, so it was not rebuilt (Debian/Ubuntu: sudo apt-get install wixl).');
      process.exit(1);
    }
  } else {
    const msi = await buildMsi(inputs);
    await writeFile(path, msi);
    await writeFile(join(DIST, 'SHA256SUMS.txt'), checksums(rel, { name: inputs.name, data: msi }));
    await mkdir(FIXTURE_DIR, { recursive: true });
    for (const name of FIXTURES) await writeFile(join(FIXTURE_DIR, `${name}.msi`), await buildMsi(fixtures[name]));
    console.log(`dist/${inputs.name}  ${(msi.length / 1024).toFixed(0)} KB  product ${inputs.productCode}  (${wixl})`);
  }
}

export { INSTALLED_HTML };
