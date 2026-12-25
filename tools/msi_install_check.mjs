// Installs, repairs, upgrades and removes the Windows installer and looks at what it leaves behind.
//
//   node tools/msi_install_check.mjs [--msi dist/BPHE-Designer-v<version>.msi] [--annotate] [--verbose]
//                                    [--leave-installed] [--remove-only] [--keep]
//
// On Windows it works in the profile of the user who runs it (and removes the product again,
// unless --leave-installed; --remove-only removes what such a run left and checks that it is gone).
// Elsewhere it works in a throw-away Wine prefix; Wine is not Windows, so a pass there says that
// the package is well formed for another implementation of the installer, not that Windows agrees.
//
// The upgrade checks install three more installers of the same product over this one: an older
// version, another build of this version and a newer version (tests/fixtures/, built by
// tools/build_msi.mjs). --annotate prints the outcome as GitHub workflow commands as well.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { ROOT } from '../tests/helpers.mjs';
import { VERSION } from '../js/ui/version.js';
import { msiName, INSTALLED_HTML } from './build_standalone.mjs';
import { FIXTURES, FIXTURE_DIR, REGISTRY_KEY, PRODUCT_NAME, MANUFACTURER } from './build_msi.mjs';
import { readMsi, readCab, readLnk } from './msi_lib.mjs';
import { annotate } from './page_lib.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const flag = (name) => process.argv.includes(`--${name}`);
const WINDOWS = process.platform === 'win32';
const FOLDER = 'BPHE Designer';
const UNINSTALL = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';

// ── the installers ───────────────────────────────────────────────────────────

/** What an installer holds, read from the file itself: { path, version, productCode, files: Map(name -> bytes) }. */
function describe(path) {
  const db = readMsi(readFileSync(path));
  const property = Object.fromEntries(db.tables.Property.rows.map((r) => [r.Property, r.Value]));
  const cab = readCab(db.streams.get(db.tables.Media.rows[0].Cabinet.slice(1)));
  const files = new Map(db.tables.File.rows.map((r) => [r.FileName, cab.files.find((f) => f.name === r.File).data]));
  return { path, version: property.ProductVersion, productCode: property.ProductCode, files };
}

// ── the machine ──────────────────────────────────────────────────────────────

function wine(work) {
  const prefix = join(work, 'prefix');
  const home = join(work, 'home');
  mkdirSync(home);
  const env = { ...process.env, WINEPREFIX: prefix, HOME: home, WINEDEBUG: '-all', WINEDLLOVERRIDES: 'mscoree,mshtml=;winemenubuilder.exe=d' };
  delete env.DISPLAY;
  const run = (program, args, timeout = 300000) => spawnSync('wine', [program, ...args], { env, encoding: 'utf8', timeout });
  // the Wine of Debian and Ubuntu keeps its server socket in /run/user/<uid> and aborts if that folder is missing
  const runtime = `/run/user/${userInfo().uid}`;
  if (!existsSync(runtime)) {
    try {
      mkdirSync(runtime, { recursive: true, mode: 0o700 });
    } catch {
      throw new Error(`Wine needs the folder ${runtime}; create it first (sudo mkdir -m 700 ${runtime} && sudo chown $USER ${runtime})`);
    }
  }
  const boot = spawnSync('wineboot', ['--init'], { env, encoding: 'utf8', timeout: 300000 });
  spawnSync('wineserver', ['--wait'], { env, timeout: 300000 });
  if (boot.status !== 0 || !existsSync(join(prefix, 'drive_c'))) throw new Error(`Wine did not start: ${boot.stderr}`);
  const version = spawnSync('wine', ['--version'], { env, encoding: 'utf8' }).stdout.trim().split('\n').pop();
  return {
    name: `${version} (not Windows)`,
    windows: false,
    run,
    // a path of this machine as the installer sees it, and back
    toWindows: (p) => `Z:${resolve(p).replace(/\//g, '\\')}`,
    toHost: (p) => (/^c:/i.test(p) ? join(prefix, 'drive_c', ...p.slice(3).split('\\')) : /^z:/i.test(p) ? p.slice(2).replace(/\\/g, '/') : null),
    end() {
      spawnSync('wineserver', ['--kill'], { env, timeout: 60000 });
    },
  };
}

function windows() {
  const run = (program, args, timeout = 300000) => spawnSync(program, args, { encoding: 'utf8', timeout, windowsHide: true });
  const version = run('cmd.exe', ['/c', 'ver']).stdout.trim();
  return { name: version, windows: true, run, toWindows: (p) => resolve(p), toHost: (p) => p, end() {} };
}

// ── the check ────────────────────────────────────────────────────────────────

const failures = [];
const notes = [];
let checks = 0;
let machineName = 'no machine';
function check(what, ok, detail = '') {
  checks++;
  if (!ok) {
    failures.push(`${what}${detail ? `: ${detail}` : ''}`);
    console.log(`  FAILED  ${what}${detail ? `\n          ${detail}` : ''}`);
  } else if (flag('verbose')) console.log(`  ok      ${what}`);
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'bphe-install-'));
  const current = describe(resolve(arg('msi', join(ROOT, 'dist', msiName(VERSION)))));
  const other = Object.fromEntries(FIXTURES.map((n) => [n, describe(join(FIXTURE_DIR, `${n}.msi`))]));
  if (other.sibling.version !== current.version || other.sibling.productCode === current.productCode) throw new Error('tests/fixtures/sibling.msi is not another build of this version: run npm run build');
  const icon = readFileSync(join(ROOT, 'installer', 'bphe.ico'));

  const machine = WINDOWS ? windows() : wine(work);
  machineName = machine.name;
  console.log(`${machine.name}\ninstaller: ${current.path} (version ${current.version}, product ${current.productCode})`);
  try {
    const reg = (key, ...more) => {
      const r = machine.run('reg', ['query', key, ...more]);
      if (r.status !== 0) return null;
      const values = {};
      for (const line of r.stdout.split(/\r?\n/)) {
        const m = /^\s{4}(.+?)\s{4}(REG_\w+)(?:\s{4}(.*))?$/.exec(line);
        if (m) values[m[1]] = m[3] ?? '';
      }
      return values;
    };
    const shell = reg('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders');
    if (!shell?.['Local AppData'] || !shell.Programs || !shell.Desktop) throw new Error(`the folders of the user are not known: ${JSON.stringify(shell)}`);
    const dirWin = `${shell['Local AppData']}\\Programs\\${FOLDER}`;
    const dir = machine.toHost(dirWin);
    const programsDir = machine.toHost(`${shell['Local AppData']}\\Programs`);
    const links = { 'Start menu': machine.toHost(`${shell.Programs}\\${FOLDER}.lnk`), desktop: machine.toHost(`${shell.Desktop}\\${FOLDER}.lnk`) };
    const lower = (p) => p.replace(/\\+$/, '').toLowerCase();
    let logs = 0;
    const msiexec = (args, timeout) => {
      const log = join(work, `msiexec-${++logs}.log`);
      const r = machine.run('msiexec', [...args, '/l*v', machine.toWindows(log)], timeout);
      return { code: r.error ? `not finished: ${r.error.message}` : r.status, log };
    };
    const tail = (log) => {
      if (!existsSync(log)) return 'no log';
      const raw = readFileSync(log);
      const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('latin1');
      return text.split(/\r?\n/).filter((l) => /error|return value 3|1603|1612|1638|launch condition|current user only|source|WIX_/i.test(l)).slice(-6).join(' | ').slice(0, 900);
    };
    // outside Windows only the low eight bits of the installer's result come through (1603 arrives as 67)
    const ended = (code, expected) => code === (machine.windows ? expected : expected & 0xff);
    const install = (what, pkg, expectCode = 0, extra = ['/qn', '/norestart']) => {
      const r = msiexec(['/i', machine.toWindows(pkg.path), ...extra]);
      check(`${what}: msiexec ends with ${expectCode}`, ended(r.code, expectCode), `ended with ${r.code}; ${tail(r.log)}`);
      return r;
    };
    const registered = (pkg) => {
      const user = reg(`HKCU\\${UNINSTALL}\\${pkg.productCode}`);
      const machineWide = reg(`HKLM\\${UNINSTALL}\\${pkg.productCode}`) ?? reg(`HKLM\\${UNINSTALL}\\${pkg.productCode}`, '/reg:32');
      return { user, machineWide, any: user ?? machineWide };
    };
    // Whom Windows Installer itself says the product is installed for: '0' the user, '1' the machine.
    // The registry hive that holds the entry of the list of installed programs is reported with it.
    const assignment = (pkg) => {
      const ask = `$i = New-Object -ComObject WindowsInstaller.Installer; $i.GetType().InvokeMember('ProductInfo', 'GetProperty', $null, $i, @('${pkg.productCode}', 'AssignmentType'))`;
      const r = machine.run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ask], 120000);
      return r.status === 0 ? r.stdout.trim() : `not known (${String(r.stderr || r.error?.message || '').trim().split(/\r?\n/)[0]})`;
    };

    /** The product `pkg` is installed, whole, and nothing of another build is left. */
    const present = (what, pkg, others = []) => {
      const found = existsSync(dir) ? readdirSync(dir).sort() : null;
      check(`${what}: the folder holds the two files`, JSON.stringify(found) === JSON.stringify([...pkg.files.keys()].sort()), `${dir}: ${JSON.stringify(found)}`);
      for (const [name, data] of pkg.files) {
        const path = join(dir, name);
        check(`${what}: ${name} is the file of the installer`, existsSync(path) && readFileSync(path).equals(data));
      }
      for (const [where, path] of Object.entries(links)) {
        if (!existsSync(path)) {
          check(`${what}: shortcut in the ${where}`, false, `${path} does not exist`);
          continue;
        }
        let lnk;
        try {
          lnk = readLnk(readFileSync(path));
        } catch (e) {
          check(`${what}: shortcut in the ${where} is readable`, false, e.message);
          continue;
        }
        // a shortcut that gives its target only in the code page of the machine (a user folder with letters outside ASCII)
        // is judged by the file name at the end of the target and by its working folder, which is Unicode text
        const whole = lnk.target !== null;
        if (!whole && !notes.some((n) => /code page of the machine/.test(n))) notes.push('a shortcut gives its target only in the code page of the machine: its file name and its working folder were compared, not the whole path');
        const opens = whole ? lower(lnk.target) === lower(`${dirWin}\\${INSTALLED_HTML}`) : lnk.targetName === INSTALLED_HTML && lnk.workingDir !== null && lower(lnk.workingDir) === lower(dirWin);
        check(`${what}: the ${where} shortcut opens the program`, opens, JSON.stringify(lnk));
        check(`${what}: the ${where} shortcut has no arguments and starts in the folder`, !lnk.arguments && lnk.workingDir !== null && lower(lnk.workingDir) === lower(dirWin), JSON.stringify(lnk));
        const iconPath = lnk.icon && machine.toHost(lnk.icon);
        check(`${what}: the ${where} shortcut shows the program's icon`, !!iconPath && existsSync(iconPath) && readFileSync(iconPath).equals(icon), `${lnk.icon}`);
      }
      const own = reg(`HKCU\\${REGISTRY_KEY}`);
      check(`${what}: the product's registry key`, !!own && lower(own.InstallDir ?? '') === lower(dirWin) && own.StartMenuShortcut === '0x1' && own.DesktopShortcut === '0x1' && Object.keys(own).length === 3, JSON.stringify(own));
      const entry = registered(pkg);
      check(`${what}: listed among the installed programs`, !!entry.any && entry.any.DisplayName === PRODUCT_NAME && entry.any.DisplayVersion === pkg.version && entry.any.Publisher === MANUFACTURER, JSON.stringify(entry.any));
      if (machine.windows) {
        const kind = assignment(pkg);
        check(`${what}: installed for the current user, not for the machine`, kind === '0', `assignment type ${kind}; entry of the list under HKCU ${!!entry.user}, under HKLM ${!!entry.machineWide}`);
      }
      for (const o of others) check(`${what}: the ${o.version} build is no longer listed`, !registered(o).any);
    };
    /** Nothing of the product is left. */
    const absent = (what, pkgs) => {
      check(`${what}: the folder is gone`, !existsSync(dir), existsSync(dir) ? JSON.stringify(readdirSync(dir)) : '');
      for (const [where, path] of Object.entries(links)) check(`${what}: no shortcut in the ${where}`, !existsSync(path));
      check(`${what}: the product's registry key is gone`, reg(`HKCU\\${REGISTRY_KEY}`) === null);
      for (const p of pkgs) check(`${what}: version ${p.version} is not listed among the installed programs`, !registered(p).any);
    };
    const remove = (what, target, pkgs) => {
      const r = msiexec(['/x', target, '/qn', '/norestart']);
      check(`${what}: msiexec ends with 0`, r.code === 0, `ended with ${r.code}; ${tail(r.log)}`);
      absent(what, pkgs);
    };
    const all = [current, ...Object.values(other)];
    if (flag('remove-only')) {
      console.log('remove what an earlier run left installed');
      present('before removal', current);
      remove('removal', current.productCode, all);
      return;
    }

    // 0 — the machine is clean (on Windows the profile is real: refuse to touch an installation that is already there)
    const before = all.filter((p) => registered(p).any).length || existsSync(dir);
    if (before) throw new Error(`${PRODUCT_NAME} is already installed here; remove it first`);
    const programsBefore = existsSync(programsDir);

    // 1 — install, look, install again, repair
    console.log('1 install, install again, repair');
    const first = install('install', current);
    present('install', current);
    if (machine.windows) {
      const entry = registered(current);
      const said = readLog(first.log).split(/\r?\n/).filter((l) => /ALLUSERS|MSIINSTALLPERUSER|privileges|assigned|per-machine|per-user/i.test(l)).slice(0, 8).map((l) => l.replace(/^MSI \([cs]\) \([0-9A-F:]+\) \[[\d:]+\]: /, '').trim());
      notes.push(`assignment type ${assignment(current)} (0 is per user); the entry of the list of installed programs is under ${entry.user ? 'HKCU' : ''}${entry.user && entry.machineWide ? ' and ' : ''}${entry.machineWide ? 'HKLM' : ''}; the log says: ${said.join(' / ') || 'nothing about the context'}`);
    }
    install('install again', current);
    present('install again', current);
    // repair, spelt out as properties (every implementation understands this form) ...
    const damage = () => {
      unlinkSync(join(dir, INSTALLED_HTML));
      unlinkSync(links.desktop);
    };
    damage();
    const repair = msiexec(['/i', machine.toWindows(current.path), 'REINSTALL=ALL', 'REINSTALLMODE=omus', '/qn', '/norestart']);
    check('repair: msiexec ends with 0', repair.code === 0, `ended with ${repair.code}; ${tail(repair.log)}`);
    present('repair after the program and a shortcut were deleted', current);
    // ... and the way the list of installed programs asks for it (Wine does not repair by product code)
    if (machine.windows) {
      damage();
      const again = msiexec(['/fomus', current.productCode, '/qn', '/norestart']);
      check('repair by product code: msiexec ends with 0', again.code === 0, `ended with ${again.code}; ${tail(again.log)}`);
      present('repair by product code', current);
    }

    // 2 — remove by product code, the way the list of installed programs does
    console.log('2 remove');
    remove('remove', current.productCode, all);
    notes.push(`the parent folder Programs ${programsBefore ? 'was there before' : 'did not exist before'} and ${existsSync(programsDir) ? 'is there' : 'is gone'} after removal`);

    // 3 — remove with the installer file, after the user deleted a shortcut and added a file of their own
    console.log('3 remove with the installer file');
    install('second install', current);
    unlinkSync(links.desktop);
    writeFileSync(join(dir, 'my notes.txt'), 'kept by the user');
    const r3 = msiexec(['/x', machine.toWindows(current.path), '/qn', '/norestart']);
    check('remove with the file: msiexec ends with 0', r3.code === 0, `ended with ${r3.code}; ${tail(r3.log)}`);
    check('remove with the file: a file the user put in the folder is kept', existsSync(join(dir, 'my notes.txt')) && JSON.stringify(readdirSync(dir)) === '["my notes.txt"]', existsSync(dir) ? JSON.stringify(readdirSync(dir)) : 'folder gone');
    rmSync(dir, { recursive: true, force: true });
    absent('remove with the file', all);

    {
      // 4 — an older version is replaced, and afterwards refused
      console.log('4 upgrade from an older version, downgrade refused');
      install('older version', other.older);
      present('older version', other.older);
      install('upgrade', current);
      present('upgrade', current, [other.older]);
      const down = install('downgrade', other.older, 1603);
      check('downgrade: the log names the reason', /newer version of BPHE Designer is already installed|WIX_DOWNGRADE_DETECTED = \{/i.test(readLog(down.log)), tail(down.log));
      present('after the refused downgrade', current, [other.older]);

      // 5 — another build of the same version replaces this one, and the other way round
      console.log('5 another build of the same version');
      install('other build of this version', other.sibling);
      present('other build of this version', other.sibling, [current]);
      install('back to this build', current);
      present('back to this build', current, [other.sibling]);

      // 6 — a newer version replaces this one; this one is then refused; removal leaves nothing
      console.log('6 newer version');
      install('newer version', other.newer);
      present('newer version', other.newer, [current]);
      install('this version over a newer one', current, 1603);
      present('after the refused install', other.newer, [current]);
      remove('remove the newer version', other.newer.productCode, all);
    }

    // 8 — started for all users: the package is laid out for one user and says no, before anything is written
    console.log('8 for all users: refused');
    const forAll = install('for all users', current, 1603, ['ALLUSERS=1', '/qn', '/norestart']);
    // Windows writes the sentence of the condition into the log; Wine only that it stopped at the conditions
    const refusal = readLog(forAll.log);
    const wrote = /Action start [\d:]+: (InstallInitialize|InstallFiles|WriteRegistryValues|CreateShortcuts)\./.test(refusal);
    check('for all users: stopped by the condition of the package, before anything was written', (/installs for the current user only/i.test(refusal) || /LaunchConditions/.test(refusal)) && /ALLUSERS = 1/.test(refusal) && !wrote, tail(forAll.log));
    if (machine.windows) notes.push(`refused for all users: the log ${/installs for the current user only/i.test(refusal) ? 'carries the sentence of the condition' : 'does not carry the sentence of the condition'}`);
    absent('after the refused installation for all users', all);

    // 9 — the downloaded file is deleted after installing, as people do
    console.log('9 after the downloaded installer was deleted');
    const download = join(work, 'download');
    mkdirSync(download);
    const copy = { ...current, path: join(download, 'downloaded.msi') };
    copyFileSync(current.path, copy.path);
    install('install from a download', copy);
    rmSync(download, { recursive: true, force: true });
    present('after the download was deleted', current);
    if (machine.windows) {
      // What a repair does without the file it was installed from is not known in advance (it depends on
      // what Windows kept of the package): it is tried and reported, and only a half-repaired state fails.
      unlinkSync(join(dir, INSTALLED_HTML));
      const again = msiexec(['/fomus', current.productCode, '/qn', '/norestart']);
      const back = existsSync(join(dir, INSTALLED_HTML)) && readFileSync(join(dir, INSTALLED_HTML)).equals(current.files.get(INSTALLED_HTML));
      notes.push(`repair after the downloaded installer was deleted: msiexec ended with ${again.code}; the deleted program file ${back ? 'was put back' : 'was not put back'}${back ? '' : ` (${tail(again.log)})`}`);
      check('repair without the download: either it works, or it says that it did not', (again.code === 0) === back, `ended with ${again.code}, program file ${back ? 'there' : 'missing'}`);
    }
    remove('removal after the download was deleted', current.productCode, all);

    // 7 — the way a double click runs it: no option at all (the installer shows only its own progress window).
    //     First over an older version, where the search for that version runs in the other half of the installer.
    if (machine.windows) {
      console.log('7 without options: upgrade, then a first install');
      const plain = (what) => {
        const r = msiexec(['/i', machine.toWindows(current.path)], 240000);
        check(`${what}: msiexec ends with 0 without waiting for anybody`, r.code === 0, `ended with ${r.code}; ${tail(r.log)}`);
      };
      install('older version, before the upgrade without options', other.older);
      plain('upgrade without options');
      present('upgrade without options', current, [other.older]);
      remove('removal after the upgrade without options', current.productCode, all);
      plain('install without options');
      present('install without options', current);
      if (!flag('leave-installed')) remove('final removal', current.productCode, all);
    }
  } finally {
    machine.end();
    if (!flag('keep')) rmSync(work, { recursive: true, force: true });
    else console.log(`scratch folder kept: ${work}`);
  }
}

function readLog(log) {
  if (!existsSync(log)) return '';
  const raw = readFileSync(log);
  return raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('latin1');
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
  failures.push(`the check did not finish: ${e.message}`);
  console.log(e.stack);
}
for (const n of notes) console.log(`note: ${n}`);
console.log(`${checks} checks, ${failures.length} failed${WINDOWS ? '' : ` (user ${userInfo().username} in a throw-away Wine prefix)`}`);
annotate(`MSI install check${flag('remove-only') ? ' (removal)' : ''}`, `${machineName}: ${checks} checks, ${failures.length} failed. ${notes.join('. ')}`, failures);
process.exit(failures.length || crashed ? 1 : 0);
