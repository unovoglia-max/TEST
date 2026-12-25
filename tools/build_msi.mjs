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

/** A product version as Windows Installer compares it: three numbers, at most 255.255.65535. */
export const validVersion = (v) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,5})$/.exec(v ?? '');
  return !!m && Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 65535;
};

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
  // everything that decides the bytes of the package: another release date gives other time stamps
  // inside it, so it is another package and gets other codes
  const digest = createHash('sha256');
  for (const part of [Buffer.from(version), Buffer.from(rel.released), wxs, icon, ...files.flatMap((f) => [Buffer.from(f.name), f.data])]) {
    digest.update(String(part.length)).update(':').update(part);
  }
  const contents = digest.digest('hex');
  if (!validVersion(version)) throw new Error(`version ${version} cannot be the version of an installer: Windows Installer compares three numbers up to 255.255.65535`);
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
// key of the current user and makes two shortcuts. The rules below are not a list of things that
// are forbidden but the whole content of the package, row by row: whatever is not written here
// is refused. Only what belongs to one build (version, product code, sizes and hashes of the two
// files) is left to msiProblems().
const TABLES_WITH_ROWS = ['AdminExecuteSequence', 'AdminUISequence', 'AdvtExecuteSequence', 'Component', 'Directory', 'Feature', 'FeatureComponents', 'File', 'Icon', 'InstallExecuteSequence', 'InstallUISequence', 'LaunchCondition', 'Media', 'MsiFileHash', 'Property', 'Registry', 'RemoveFile', 'Shortcut', 'Upgrade'];
/** The installer's own actions that this package schedules, each with its place. No action has a condition. */
const SEQUENCES = {
  InstallExecuteSequence: {
    FindRelatedProducts: 25, LaunchConditions: 100, ValidateProductID: 700, CostInitialize: 800, FileCost: 900, CostFinalize: 1000, MigrateFeatureStates: 1200,
    InstallValidate: 1400, RemoveExistingProducts: 1401, InstallInitialize: 1500, ProcessComponents: 1600, UnpublishFeatures: 1800, RemoveRegistryValues: 2600,
    RemoveShortcuts: 3200, RemoveFiles: 3500, InstallFiles: 4000, CreateShortcuts: 4500, WriteRegistryValues: 5000, RegisterUser: 6000, RegisterProduct: 6100,
    PublishFeatures: 6300, PublishProduct: 6400, InstallFinalize: 6600,
  },
  InstallUISequence: { FindRelatedProducts: 25, LaunchConditions: 100, ValidateProductID: 700, CostInitialize: 800, FileCost: 900, CostFinalize: 1000, MigrateFeatureStates: 1200, ExecuteAction: 1300 },
  AdminExecuteSequence: { CostInitialize: 800, FileCost: 900, CostFinalize: 1000, InstallValidate: 1400, InstallInitialize: 1500, InstallAdminPackage: 3900, InstallFiles: 4000, InstallFinalize: 6600 },
  AdminUISequence: { CostInitialize: 800, FileCost: 900, CostFinalize: 1000, ExecuteAction: 1300 },
  AdvtExecuteSequence: { CostInitialize: 800, CostFinalize: 1000, InstallValidate: 1400, InstallInitialize: 1500, CreateShortcuts: 4500, PublishFeatures: 6300, PublishProduct: 6400, InstallFinalize: 6600 },
};
export const REGISTRY_KEY = 'Software\\BPHE Designer';
const SUMMARY_COMMENTS = 'Brazed plate heat exchanger design sheet. One web document and two shortcuts, for the current user; no executable code.';
const SHORTCUT_TEXT = 'BPHE design sheet (brazed plate heat exchanger)';
export const DOWNGRADE_MESSAGE = 'A newer version of BPHE Designer is already installed. Remove it first to install this older version.';
export const ALL_USERS_MESSAGE = 'BPHE Designer installs for the current user only. Start the installer without the ALLUSERS option.';
/** Rows that are the same in every build. A row is listed by its values in the order of the table's columns. */
const ROWS = {
  // the folder of the program under the user's local application data, and the user's Start menu and desktop
  Directory: [
    ['TARGETDIR', null, 'SourceDir'],
    ['LocalAppDataFolder', 'TARGETDIR', '.'],
    ['ProgramsDir', 'LocalAppDataFolder', 'Programs'],
    ['INSTALLDIR', 'ProgramsDir', PRODUCT_NAME],
    ['ProgramMenuFolder', 'TARGETDIR', '.'],
    ['DesktopFolder', 'TARGETDIR', '.'],
  ],
  Feature: [['Main', null, PRODUCT_NAME, null, 2, 1, null, 0]],
  FeatureComponents: [['Main', 'CApp'], ['Main', 'CMenu'], ['Main', 'CDesktop']],
  // one cabinet, inside the package
  Media: [[1, 2, null, '#app.cab', null, null]],
  Icon: [['AppIcon.ico', 'Icon.AppIcon.ico']],
  // on removal the folder of the program goes, if it is empty: no file is named
  RemoveFile: [['RmInstallDir', 'CApp', null, 'INSTALLDIR', 2]],
  // both shortcuts open the installed document: no arguments, no hot key, no window state
  Shortcut: [
    ['SMenu', 'ProgramMenuFolder', PRODUCT_NAME, 'CMenu', '[#FHtml]', null, SHORTCUT_TEXT, null, 'AppIcon.ico', null, null, 'INSTALLDIR', null, null, null, null],
    ['SDesktop', 'DesktopFolder', PRODUCT_NAME, 'CDesktop', '[#FHtml]', null, SHORTCUT_TEXT, null, 'AppIcon.ico', null, null, 'INSTALLDIR', null, null, null, null],
  ],
  // an older installer is refused, and so is an installation for all users (the package is for one user)
  LaunchCondition: [
    ['NOT WIX_DOWNGRADE_DETECTED', DOWNGRADE_MESSAGE],
    ['Installed OR NOT ALLUSERS', ALL_USERS_MESSAGE],
  ],
};
/** [component, its GUID, its folder, the name of its registry value, the value]: every component is keyed to its own value under the product's key of the current user. */
const COMPONENTS = [
  ['CApp', '{78B79B6D-FBD1-4158-8132-96011D6F2AB1}', 'INSTALLDIR', 'InstallDir', '[INSTALLDIR]'],
  ['CMenu', '{3FA746B8-E155-4F1D-BDFF-11957FCD4467}', 'ProgramMenuFolder', 'StartMenuShortcut', '#1'],
  ['CDesktop', '{AF6A6215-B2F4-4C20-A31C-30F9ADFDFAC7}', 'DesktopFolder', 'DesktopShortcut', '#1'],
];
/** [key, component, name]: two documents, compressed inside the cabinet (attribute 512), without a version or a language. */
const FILES = [
  ['FHtml', 'CApp', INSTALLED_HTML],
  ['FReadme', 'CApp', 'README.txt'],
];
const FIXED_PROPERTIES = {
  ARPNOMODIFY: '1',
  ARPPRODUCTICON: 'AppIcon.ico',
  Manufacturer: MANUFACTURER,
  ProductLanguage: '1033',
  ProductName: PRODUCT_NAME,
  SecureCustomProperties: 'WIX_DOWNGRADE_DETECTED;WIX_SAME_VERSION_UPGRADE_DETECTED;WIX_UPGRADE_DETECTED',
  UpgradeCode: UPGRADE_CODE,
};
const BUILD_PROPERTIES = ['ProductCode', 'ProductVersion'];
/** The cabinet of a package, unpacked; kept for the last few cabinets by their contents, since the rules and the checks of one build both read it. */
const unpackedCabs = new Map();
function unpackCab(buf) {
  const key = createHash('sha1').update(buf).digest('hex');
  if (!unpackedCabs.has(key)) {
    let entry;
    try {
      entry = { cab: readCab(buf) };
    } catch (e) {
      entry = { error: e };
    }
    if (unpackedCabs.size >= 4) unpackedCabs.delete(unpackedCabs.keys().next().value);
    unpackedCabs.set(key, entry);
  }
  const entry = unpackedCabs.get(key);
  if (entry.error) throw entry.error;
  return entry.cab;
}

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
  return policyProblems(db);
}

/** The same for a package that has been read already (by readMsi of tools/msi_lib.mjs). */
export function policyProblems(db) {
  const problems = [];
  const rows = (name) => db.tables[name]?.rows ?? [];
  const sorted = (list) => [...list].sort();
  const same = (what, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  };
  /** The rows of a table as lists of values, in a fixed order. */
  const listed = (name) => sorted(rows(name).map((r) => JSON.stringify(Object.values(r))));
  const exactly = (name, want) => same(`rows of ${name}`, listed(name), sorted(want.map((r) => JSON.stringify(r))));

  same('class of the file', db.clsid, '{000C1084-0000-0000-C000-000000000046}');
  same('storages inside the package', db.storages, []);
  same('streams inside the package', sorted(db.streams.keys()), sorted(['\u0005SummaryInformation', 'Icon.AppIcon.ico', 'app.cab']));
  same('tables that hold rows', sorted(Object.keys(db.tables).filter((t) => rows(t).length)), TABLES_WITH_ROWS);
  for (const [table, want] of Object.entries(SEQUENCES)) {
    for (const r of rows(table)) {
      if (!(r.Action in want)) problems.push(`${table} runs ${r.Action}, an action this package has no use for`);
      if (r.Condition !== null) problems.push(`${table}: ${r.Action} has a condition`);
    }
    same(`order of ${table}`, sorted(rows(table).map((r) => `${r.Action} ${r.Sequence}`)), sorted(Object.entries(want).map(([action, at]) => `${action} ${at}`)));
  }

  // for the current user: the word count says that no elevation is needed, and nothing asks for all users
  if (!(db.summary.words & 8)) problems.push(`the package does not say that it needs no administrator rights (word count ${db.summary.words})`);
  // the rest of the summary: compressed files with long names (word count 10), Windows Installer 2.0 or later, read-only recommended
  same('summary of the package', [db.summary.codepage, db.summary.title, db.summary.author, db.summary.keywords, db.summary.comments, db.summary.pages, db.summary.words, db.summary.security], [1252, 'Installation Database', MANUFACTURER, 'Installer', SUMMARY_COMMENTS, 200, 10, 2]);
  const property = Object.fromEntries(rows('Property').map((r) => [r.Property, r.Value]));
  if ('ALLUSERS' in property) problems.push(`the package sets ALLUSERS=${property.ALLUSERS}: an installation for all users`);
  // the names as the rows give them: a name that stands twice is not hidden by the list above
  same('properties', sorted(rows('Property').map((r) => r.Property)), sorted([...Object.keys(FIXED_PROPERTIES), ...BUILD_PROPERTIES]));
  for (const [name, value] of Object.entries(FIXED_PROPERTIES)) if (name in property) same(`property ${name}`, property[name], value);
  if (!validVersion(property.ProductVersion)) problems.push(`product version ${property.ProductVersion} is not one Windows Installer can compare (three numbers up to 255.255.65535)`);
  same('platform and language', db.summary.template, 'Intel;1033');

  for (const [name, want] of Object.entries(ROWS)) exactly(name, want);
  for (const d of rows('Directory')) {
    if (d.Directory_Parent === 'TARGETDIR' && !['DesktopFolder', 'LocalAppDataFolder', 'ProgramMenuFolder'].includes(d.Directory)) problems.push(`folder ${d.Directory} is not a folder of the current user`);
  }
  // components and the registry values they are keyed to
  for (const r of rows('Registry')) {
    if (r.Root !== 1 || r.Key !== REGISTRY_KEY) problems.push(`registry value outside the product's key of the current user: root ${r.Root}, ${r.Key}`);
  }
  const keyOf = Object.fromEntries(rows('Registry').map((r) => [`${r.Component_}/${r.Name}`, r.Registry]));
  exactly('Registry', COMPONENTS.map(([component, , , name, value]) => [keyOf[`${component}/${name}`] ?? null, 1, REGISTRY_KEY, name, value, component]));
  exactly('Component', COMPONENTS.map(([component, id, folder, name]) => [component, id, folder, 4, null, keyOf[`${component}/${name}`] ?? null]));
  // the files: every other column of the table belongs to the build
  same('installed files', sorted(rows('File').map((r) => JSON.stringify([r.File, r.Component_, r.FileName, r.Version, r.Language, r.Attributes]))), sorted(FILES.map(([key, component, name]) => JSON.stringify([key, component, name, null, null, 512]))));
  for (const f of rows('File')) if (!/\.(html|txt)$/.test(f.FileName)) problems.push(`installed file ${f.FileName} is neither a web document nor a text`);
  same('files with a hash', sorted(rows('MsiFileHash').map((r) => `${r.File_} ${r.Options}`)), sorted(FILES.map(([key]) => `${key} 0`)));
  for (const sc of rows('Shortcut')) {
    if (sc.Target !== '[#FHtml]' || sc.Arguments !== null) problems.push(`shortcut ${sc.Shortcut} does not simply open the installed document: ${sc.Target} ${sc.Arguments ?? ''}`);
  }
  // related products: this product only, older builds are replaced, a newer one is only detected
  const v = property.ProductVersion;
  exactly('Upgrade', [
    [UPGRADE_CODE, null, v, null, 1, null, 'WIX_UPGRADE_DETECTED'],
    [UPGRADE_CODE, v, v, null, 0x301, null, 'WIX_SAME_VERSION_UPGRADE_DETECTED'],
    [UPGRADE_CODE, v, null, null, 2, null, 'WIX_DOWNGRADE_DETECTED'],
  ]);

  const icon = db.streams.get('Icon.AppIcon.ico');
  if (!icon || icon.readUInt32LE(0) !== 0x00010000) problems.push('the icon is not an icon file');
  if (db.streams.has('app.cab')) {
    try {
      const cab = unpackCab(db.streams.get('app.cab'));
      for (const f of cab.files) if (f.data.subarray(0, 2).toString('latin1') === 'MZ') problems.push(`${f.name} in the cabinet starts like an executable file`);
      same('files in the cabinet', cab.files.map((f) => f.name), FILES.map(([key]) => key));
      if (cab.blocks === 0 || cab.checked !== cab.blocks) problems.push(`${cab.blocks - cab.checked} of the ${cab.blocks} data blocks of the cabinet carry no checksum`);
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
  let db;
  try {
    db = readMsi(msi);
  } catch (e) {
    return [`not readable as an installer package: ${e.message}`];
  }
  return packageProblems(db, inputs);
}

/** The same for a package that has been read already. */
export function packageProblems(db, inputs) {
  const problems = policyProblems(db);
  const same = (what, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  };
  const property = Object.fromEntries((db.tables.Property?.rows ?? []).map((r) => [r.Property, r.Value]));
  same('product version', property.ProductVersion, inputs.version);
  same('product code', property.ProductCode, inputs.productCode);
  same('subject', db.summary.subject, `${PRODUCT_NAME} ${inputs.version}`);
  same('package code', db.summary.revision, inputs.packageCode);
  same('time of creation', db.summary.created?.toISOString(), `${inputs.released}T12:00:00.000Z`);
  same('time of saving', db.summary.saved?.toISOString(), `${inputs.released}T12:00:00.000Z`);
  same('files', (db.tables.File?.rows ?? []).map((r) => [r.File, r.FileName, r.FileSize, r.Sequence]), inputs.files.map((f, i) => [FILE_KEYS[i], f.name, f.data.length, i + 1]));
  if (!db.streams.has('app.cab')) problems.push('no cabinet inside the package');
  else {
    let cab = null;
    try {
      cab = unpackCab(db.streams.get('app.cab'));
    } catch {
      // said by the rules above
    }
    if (cab) {
      inputs.files.forEach((f, i) => {
        if (!cab.files[i] || Buffer.compare(cab.files[i].data, f.data) !== 0) problems.push(`${f.name} in the installer is not the ${f.name} of this build`);
      });
    }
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
