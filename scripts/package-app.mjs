// Groot packaging: builds the app and assembles a self-contained Windows folder.
//
//   node scripts/package-app.mjs [flags]
//
//   --skip-build          do not run `npm run build:helper` / `npm run build:app` (use existing build/ and dist/)
//   --sourcemaps          keep *.map files (dist and node_modules); stripped by default
//   --with-models <dir>   copy a pre-downloaded speech model directory into <resources>/models
//   --asar                pack the app into resources/app.asar (native files unpacked) instead of resources/app/
//   --stop                if the packaged Groot from this output folder is running, stop it (otherwise: exit 2)
//   --out <dir>           parent output directory (default: <repo>/out)
//
// Output: <out>/Groot-win32-x64/Groot.exe  (+ Electron runtime, resources/app, resources/groot-helper.exe)
//
// The output folder is synced in place: unchanged files are skipped (size + mtime), stale files are
// deleted, so reruns are fast and the result only depends on the inputs and flags of the latest run.
// Tools (rcedit, @electron/asar) live in tools/packaging/node_modules (npm install --prefix tools/packaging).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const toolsDir = join(root, 'tools', 'packaging');
const T0 = performance.now();

/* ------------------------------------------------------------------ args */
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
function opt(n) {
  const i = argv.indexOf(n);
  if (i < 0) return null;
  const v = argv[i + 1];
  if (!v || v.startsWith('--')) fail(`${n} needs a value`);
  return v;
}
const known = new Set(['--skip-build', '--sourcemaps', '--with-models', '--asar', '--stop', '--out', '--help', '-h']);
for (let i = 0; i < argv.length; i++) {
  if (!known.has(argv[i])) fail(`unknown argument: ${argv[i]} (see the header of scripts/package-app.mjs)`);
  if (argv[i] === '--with-models' || argv[i] === '--out') i++;
}
if (flag('--help') || flag('-h')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 18).join('\n'));
  process.exit(0);
}
const SKIP_BUILD = flag('--skip-build');
const SOURCEMAPS = flag('--sourcemaps');
const ASAR = flag('--asar');
const STOP = flag('--stop');
const MODELS = opt('--with-models') ? resolve(opt('--with-models')) : null;
const OUT_PARENT = resolve(opt('--out') ?? join(root, 'out'));

const PLATFORM = 'win32';
const ARCH = 'x64';
const APP_DIR_NAME = `Groot-${PLATFORM}-${ARCH}`;
const outDir = join(OUT_PARENT, APP_DIR_NAME);
const cacheDir = join(OUT_PARENT, '.cache');
const resDir = join(outDir, 'resources');

// Pinned: rcedit-x64.exe v2.0.0 from https://github.com/electron/rcedit/releases (unsigned upstream).
const RCEDIT_SHA256 = '3e7801db1a5edbec91b49a24a094aad776cb4515488ea5a4ca2289c400eade2a';

function fail(msg, code = 1) {
  console.error(`package-app: ${msg}`);
  process.exit(code);
}
const log = (m) => console.log(`[${((performance.now() - T0) / 1000).toFixed(1)}s] ${m}`);
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

/* ------------------------------------------------------------------ inputs */
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const productName = pkg.productName || 'Groot';
const version = pkg.version || '0.0.0';
const exeName = `${productName}.exe`;
const electronDist = join(root, 'node_modules', 'electron', 'dist');
if (!existsSync(join(electronDist, 'electron.exe'))) fail(`Electron runtime not found at ${electronDist} (root npm install missing)`);
const electronVersion = readFileSync(join(electronDist, 'version'), 'utf8').trim();
if (MODELS && !existsSync(MODELS)) fail(`--with-models: ${MODELS} does not exist`);

/* ------------------------------------------------------------------ running-instance guard */
function runningFromOut() {
  if (!existsSync(outDir)) return [];
  const ps = `$d = '${outDir.replace(/'/g, "''")}\\'; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.ExecutablePath }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    console.warn(`package-app: could not list processes (${(r.stderr || '').trim()}); continuing`);
    return [];
  }
  return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
    const [pid, path] = l.split('|');
    return { pid: Number(pid), path };
  });
}

function guardRunning() {
  const procs = runningFromOut();
  if (procs.length === 0) return;
  const list = procs.map((p) => `  pid ${p.pid}  ${p.path}`).join('\n');
  if (!STOP) {
    fail(`the packaged Groot from this folder is running:\n${list}\nQuit Groot (tray icon > Quit), or rerun with --stop to stop it.`, 2);
  }
  log(`stopping packaged Groot from ${outDir}:\n${list}`);
  // Only processes whose executable lives inside our output folder are touched.
  for (const p of procs) spawnSync('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (runningFromOut().length === 0) return;
  }
  fail('packaged Groot is still running after --stop; quit it manually and rerun', 2);
}

/* ------------------------------------------------------------------ build */
function run(cmd, label) {
  return new Promise((res) => {
    const t = performance.now();
    const p = spawn(cmd, { cwd: root, shell: true, windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => res({ code, out, label, ms: performance.now() - t }));
  });
}

async function buildAll() {
  log('building helper and app (in parallel)...');
  const results = await Promise.all([run('npm run build:helper', 'build:helper'), run('npm run build:app', 'build:app')]);
  for (const r of results) {
    if (r.code !== 0) {
      console.error(r.out);
      fail(`${r.label} failed (exit ${r.code})`);
    }
    log(`${r.label} ok (${(r.ms / 1000).toFixed(1)}s)`);
  }
}

/* ------------------------------------------------------------------ desired file map */
// rel path (inside outDir, '/'-separated) -> { src } | { content: Buffer }
const want = new Map();
const addFile = (rel, src) => want.set(rel.split(sep).join('/'), { src });
const addContent = (rel, content) => want.set(rel.split(sep).join('/'), { content: Buffer.from(content) });

function walk(dir, out = [], skip = () => false) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (skip(p, ent)) continue;
    if (ent.isDirectory()) walk(p, out, skip);
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

// Electron runtime: everything except other locales and the default app.
function addElectronRuntime(exeSrc) {
  for (const f of walk(electronDist)) {
    const rel = relative(electronDist, f);
    const norm = rel.split(sep).join('/');
    if (norm === 'electron.exe') continue;
    if (norm.startsWith('locales/') && norm !== 'locales/en-US.pak') continue;
    if (norm === 'resources/default_app.asar') continue;
    addFile(rel, f);
  }
  addFile(exeName, exeSrc);
}

/* ---- production dependency closure (discovered from package.json, mirrors the node_modules layout) */
const OTHER_PLATFORM_DIR = /^(?:node-)?(darwin|linux|linuxmusl|android|freebsd|openbsd|netbsd|sunos|aix|win32|win|windows|mac|macos|osx)(?:[-_](x64|x86_64|amd64|ia32|x86|arm64|aarch64|arm|armv7|armv6|ppc64|s390x|riscv64|loong64|universal))?(?:[-_].*)?$/i;
function isForeignPlatformDir(name) {
  const m = OTHER_PLATFORM_DIR.exec(name);
  if (!m) return false;
  const os = m[1].toLowerCase();
  const arch = (m[2] || '').toLowerCase();
  const osOk = os === 'win32' || os === 'win' || os === 'windows';
  const archOk = !arch || arch === 'x64' || arch === 'x86_64' || arch === 'amd64';
  return !(osOk && archOk);
}
function platformOk(p) {
  const os = p.os;
  const cpu = p.cpu;
  const allow = (list, v) => {
    if (!Array.isArray(list) || list.length === 0) return true;
    const neg = list.filter((x) => x.startsWith('!')).map((x) => x.slice(1));
    const pos = list.filter((x) => !x.startsWith('!'));
    if (neg.includes(v)) return false;
    return pos.length === 0 || pos.includes(v);
  };
  return allow(os, PLATFORM) && allow(cpu, ARCH);
}

function resolvePkgDir(fromDir, name) {
  // Node resolution: <fromDir>/node_modules/<name>, then each parent up to the repo root.
  let d = fromDir;
  for (;;) {
    const cand = join(d, 'node_modules', name);
    if (existsSync(join(cand, 'package.json'))) return cand;
    if (d === root) return null;
    const up = dirname(d);
    if (up === d || relative(root, up).startsWith('..')) return null;
    d = up;
  }
}

function dependencyClosure() {
  const seen = new Map(); // abs dir -> package.json
  const skipped = [];
  const queue = Object.keys(pkg.dependencies ?? {}).map((name) => ({ from: root, name, optional: false, by: 'package.json' }));
  while (queue.length) {
    const { from, name, optional, by } = queue.shift();
    const dir = resolvePkgDir(from, name);
    if (!dir) {
      if (optional) {
        skipped.push(`${name} (optional, not installed)`);
        continue;
      }
      fail(`production dependency ${name} (required by ${by}) is not installed in node_modules`);
    }
    if (seen.has(dir)) continue;
    const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    if (!platformOk(p)) {
      skipped.push(`${name} (not for ${PLATFORM}-${ARCH})`);
      continue;
    }
    seen.set(dir, p);
    const optionalDeps = p.optionalDependencies ?? {};
    const peerMeta = p.peerDependenciesMeta ?? {};
    for (const d of Object.keys(p.dependencies ?? {})) queue.push({ from: dir, name: d, optional: d in optionalDeps, by: p.name });
    for (const d of Object.keys(optionalDeps)) queue.push({ from: dir, name: d, optional: true, by: p.name });
    // Peers are included when installed (npm >= 7 installs required peers); never fatal if absent.
    for (const d of Object.keys(p.peerDependencies ?? {})) if (!peerMeta[d]?.optional || resolvePkgDir(dir, d)) queue.push({ from: dir, name: d, optional: true, by: p.name });
  }
  return { pkgs: [...seen.entries()].map(([dir, p]) => ({ dir, name: p.name, version: p.version })), skipped };
}

const JUNK_FILE = /(?:\.md|\.markdown|\.d\.[cm]?ts|\.tsbuildinfo|\.so(?:\.\d+)*|\.dylib|\.a|\.lib|\.pdb|\.exp|\.ilk|\.obj|\.o|\.gyp|\.gypi|\.cc|\.cpp|\.h|\.hpp|\.c)$/i;
const JUNK_DIR = new Set(['.github', '.vscode', '.idea', 'test', 'tests', '__tests__', 'example', 'examples', 'docs', 'doc', 'benchmark', 'benchmarks', 'coverage', '.nyc_output']);
function addPackage(target, dir) {
  const files = walk(dir, [], (p, ent) => {
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules') return true; // nested deps come from the closure
      if (JUNK_DIR.has(ent.name.toLowerCase())) return true;
      if (isForeignPlatformDir(ent.name)) return true;
      return false;
    }
    if (JUNK_FILE.test(ent.name)) return true;
    if (!SOURCEMAPS && ent.name.endsWith('.map')) return true;
    return false;
  });
  // Same relative layout as the repo's node_modules, so Node resolves exactly as in development.
  for (const f of files) target.set(relative(root, f).split(sep).join('/'), { src: f });
}

function appPackageJson() {
  const p = {
    name: pkg.name,
    productName,
    version,
    description: pkg.description,
    main: pkg.main || 'dist/main.js',
    ...(pkg.author ? { author: pkg.author } : {}),
    ...(pkg.license ? { license: pkg.license } : {}),
    dependencies: pkg.dependencies ?? {},
  };
  return JSON.stringify(p, null, 2) + '\n';
}

// App tree as rel-in-app -> {src|content}; placed under resources/app or packed to app.asar.
function appEntries() {
  const entries = new Map();
  const distDir = join(root, 'dist');
  if (!existsSync(join(distDir, 'main.js'))) fail('dist/main.js missing (build:app did not produce it)');
  entries.set('package.json', { content: Buffer.from(appPackageJson()) });
  for (const f of walk(distDir)) {
    if (!SOURCEMAPS && f.endsWith('.map')) continue;
    entries.set(relative(root, f).split(sep).join('/'), { src: f });
  }
  const { pkgs, skipped } = dependencyClosure();
  for (const p of pkgs) addPackage(entries, p.dir);
  return { entries, pkgs, skipped };
}

/* ------------------------------------------------------------------ icon + exe metadata */
function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function iconFile() {
  const ico = join(root, 'assets', 'icon.ico');
  if (existsSync(ico)) return ico;
  const src = ['icon.png', 'mark.png', 'icon.svg', 'mark.svg'].map((n) => join(root, 'assets', n)).find(existsSync);
  if (!src) {
    console.warn('package-app: no assets/icon.ico, icon.png or mark.svg; Groot.exe keeps the Electron icon');
    return null;
  }
  const outIco = join(cacheDir, 'icon.ico');
  const key = sha256(readFileSync(src)) + '|' + sha256(readFileSync(join(toolsDir, 'make-ico.cjs')));
  const keyFile = outIco + '.key';
  if (existsSync(outIco) && existsSync(keyFile) && readFileSync(keyFile, 'utf8') === key) return outIco;
  log(`generating multi-size icon from ${relative(root, src)} -> ${relative(root, outIco)}`);
  mkdirSync(cacheDir, { recursive: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(join(electronDist, 'electron.exe'), [join(toolsDir, 'make-ico.cjs'), src, outIco], { encoding: 'utf8', env, timeout: 20000, windowsHide: true });
  if (r.status !== 0 || !existsSync(outIco)) fail(`icon generation failed: ${r.stdout}${r.stderr}`);
  writeFileSync(keyFile, key);
  return outIco;
}

// Packaging tools live only in tools/packaging/node_modules (never the repo root's node_modules).
function ensureTools(probe) {
  if (existsSync(join(toolsDir, 'node_modules', ...probe.split('/')))) return;
  log('installing packaging tools into tools/packaging/node_modules (one time)...');
  const cmd = existsSync(join(toolsDir, 'package-lock.json')) ? 'npm ci' : 'npm install';
  const r = spawnSync(`${cmd} --no-audit --no-fund --ignore-scripts`, { cwd: toolsDir, shell: true, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) fail(`could not install packaging tools (${cmd} in tools/packaging):\n${r.stdout}${r.stderr}`);
}

function rceditPath() {
  ensureTools('rcedit/bin/rcedit-x64.exe');
  const p = join(toolsDir, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe');
  if (!existsSync(p)) fail('rcedit not installed: run  npm install --prefix tools/packaging');
  const h = sha256(readFileSync(p));
  if (h !== RCEDIT_SHA256) fail(`rcedit-x64.exe hash mismatch (${h}); refusing to run it`);
  return p;
}

function fileVersion(v) {
  const nums = String(v).split(/[.+-]/).map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n));
  while (nums.length < 4) nums.push(0);
  return nums.slice(0, 4).join('.');
}

// Groot.exe = electron.exe + icon + version resources; cached by input key so reruns skip rcedit.
function brandedExe() {
  const ico = iconFile();
  const company = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name || productName;
  const strings = {
    ProductName: productName,
    FileDescription: productName,
    CompanyName: company,
    LegalCopyright: `Copyright (C) ${new Date().getFullYear()} ${company}`,
    OriginalFilename: exeName,
    InternalName: productName,
  };
  const elec = statSync(join(electronDist, 'electron.exe'));
  const key = JSON.stringify({ elec: [elec.size, elec.mtimeMs, electronVersion], ico: ico ? sha256(readFileSync(ico)) : null, version, strings: { ...strings, LegalCopyright: undefined }, rc: RCEDIT_SHA256 });
  const cached = join(cacheDir, exeName);
  const keyFile = cached + '.key';
  if (existsSync(cached) && existsSync(keyFile) && readFileSync(keyFile, 'utf8') === key) return cached;
  log(`branding ${exeName} (icon, version ${version})`);
  mkdirSync(cacheDir, { recursive: true });
  rmSync(keyFile, { force: true });
  copyFileSync(join(electronDist, 'electron.exe'), cached);
  const args = [cached];
  if (ico) args.push('--set-icon', ico);
  args.push('--set-file-version', fileVersion(version), '--set-product-version', version);
  for (const [k, v] of Object.entries(strings)) args.push('--set-version-string', k, v);
  const r = spawnSync(rceditPath(), args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (r.status !== 0) fail(`rcedit failed (exit ${r.status}): ${r.stdout}${r.stderr}`);
  writeFileSync(keyFile, key);
  return cached;
}

/* ------------------------------------------------------------------ asar */
async function packAsar(entries) {
  const stage = join(cacheDir, 'asar-stage');
  const outAsar = join(cacheDir, 'app.asar');
  rmSync(stage, { recursive: true, force: true });
  rmSync(outAsar, { force: true });
  rmSync(outAsar + '.unpacked', { recursive: true, force: true });
  for (const [rel, e] of entries) {
    const to = join(stage, rel);
    mkdirSync(dirname(to), { recursive: true });
    if (e.src) copyFileSync(e.src, to);
    else writeFileSync(to, e.content);
  }
  ensureTools('@electron/asar/package.json');
  const requireTools = createRequire(join(toolsDir, 'package.json'));
  let asar;
  try {
    asar = requireTools('@electron/asar');
  } catch {
    fail('@electron/asar not installed: run  npm install --prefix tools/packaging');
  }
  // Native addons and the DLLs they load must be real files on disk.
  await asar.createPackageWithOptions(stage, outAsar, { unpack: '*.{node,dll,exe}' });
  rmSync(stage, { recursive: true, force: true });
  addFile(join('resources', 'app.asar'), outAsar);
  if (existsSync(outAsar + '.unpacked')) {
    for (const f of walk(outAsar + '.unpacked')) addFile(join('resources', 'app.asar.unpacked', relative(outAsar + '.unpacked', f)), f);
  }
}

/* ------------------------------------------------------------------ sync */
function sameFile(src, dest) {
  try {
    const a = statSync(src);
    const b = statSync(dest);
    return a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 2;
  } catch {
    return false;
  }
}

function sync() {
  let copied = 0;
  let skipped = 0;
  let removed = 0;
  let bytes = 0;
  mkdirSync(outDir, { recursive: true });
  // Delete what is no longer wanted (files first, then empty dirs, deepest first).
  const existing = walk(outDir);
  for (const f of existing) {
    const rel = relative(outDir, f).split(sep).join('/');
    if (!want.has(rel)) {
      rmSync(f, { force: true });
      removed++;
    }
  }
  const dirs = [];
  (function collect(d) {
    for (const ent of readdirSync(d, { withFileTypes: true })) if (ent.isDirectory()) collect(join(d, ent.name)), dirs.push(join(d, ent.name));
  })(outDir);
  for (const d of dirs) {
    try {
      if (readdirSync(d).length === 0) rmdirSync(d);
    } catch {
      /* not empty */
    }
  }
  const written = new Set();
  for (const [rel, e] of want) {
    const to = join(outDir, rel);
    if (e.src) {
      const st = statSync(e.src);
      bytes += st.size;
      if (sameFile(e.src, to)) {
        skipped++;
        continue;
      }
      written.add(rel);
      mkdirSync(dirname(to), { recursive: true });
      try {
        copyFileSync(e.src, to);
        utimesSync(to, st.atime, st.mtime);
      } catch (err) {
        if (err.code === 'EBUSY' || err.code === 'EPERM') fail(`cannot write ${to} (${err.code}): is Groot or another program using it? Quit it and rerun.`);
        throw err;
      }
      copied++;
    } else {
      bytes += e.content.length;
      if (existsSync(to) && readFileSync(to).equals(e.content)) {
        skipped++;
        continue;
      }
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, e.content);
      copied++;
    }
  }
  return { copied, skipped, removed, bytes, written };
}

// A freshly written 250 MB exe is scanned by antivirus on its first start (~10 s measured here).
// Pay that now, windowless (run-as-node, empty script), instead of on the user's first launch.
function warmUp() {
  const t = performance.now();
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const r = spawnSync(join(outDir, exeName), ['-e', '0'], { env, stdio: 'ignore', windowsHide: true, timeout: 120000 });
  log(`first-start warm-up of ${exeName}: ${((performance.now() - t) / 1000).toFixed(1)}s${r.status === 0 ? '' : ` (exit ${r.status}${r.error ? `, ${r.error.message}` : ''})`}`);
}

/* ------------------------------------------------------------------ main */
guardRunning();
if (!SKIP_BUILD) await buildAll();
else log('--skip-build: using existing build/ and dist/');

const helperExe = join(root, 'build', 'groot-helper.exe');
if (!existsSync(helperExe)) fail('build/groot-helper.exe missing (run without --skip-build)');

addElectronRuntime(brandedExe());
addFile(join('resources', 'groot-helper.exe'), helperExe);
if (existsSync(helperExe + '.config')) addFile(join('resources', 'groot-helper.exe.config'), helperExe + '.config');

const { entries, pkgs, skipped } = appEntries();
if (ASAR) {
  log('packing resources/app.asar (native files unpacked)...');
  await packAsar(entries);
} else {
  for (const [rel, e] of entries) want.set(`resources/app/${rel}`, e);
}

if (MODELS) {
  for (const f of walk(MODELS)) addFile(join('resources', 'models', relative(MODELS, f)), f);
}

log(`syncing ${want.size} files -> ${relative(root, outDir) || outDir}`);
const s = sync();
if (s.written.has(exeName)) warmUp();

// Size report by area.
const areas = {};
for (const [rel, e] of want) {
  const size = e.src ? statSync(e.src).size : e.content.length;
  let a = 'Electron runtime';
  if (rel.startsWith('resources/models/')) a = 'resources/models';
  else if (rel.startsWith('resources/groot-helper')) a = 'resources/groot-helper.exe';
  else if (rel.startsWith('resources/app.asar')) a = 'resources/app.asar (+unpacked)';
  else if (rel.startsWith('resources/app/node_modules/')) a = 'resources/app/node_modules';
  else if (rel.startsWith('resources/app/')) a = 'resources/app (dist, package.json)';
  areas[a] = (areas[a] ?? 0) + size;
}

console.log('');
console.log(`Groot ${version} (Electron ${electronVersion}) -> ${outDir}`);
console.log(`  layout: ${ASAR ? 'resources/app.asar + app.asar.unpacked (native files)' : 'resources/app/ (unpacked)'}`);
console.log(`  production deps: ${pkgs.map((p) => `${p.name}@${p.version}`).join(', ') || '(none)'}`);
if (skipped.length) console.log(`  skipped deps: ${skipped.join(', ')}`);
for (const [k, v] of Object.entries(areas)) console.log(`  ${k.padEnd(30)} ${mb(v).padStart(10)}`);
console.log(`  ${'total'.padEnd(30)} ${mb(s.bytes).padStart(10)}  (${want.size} files)`);
console.log(`  sync: ${s.copied} written, ${s.skipped} unchanged, ${s.removed} removed`);
console.log(`  done in ${((performance.now() - T0) / 1000).toFixed(1)}s`);
console.log(`  run: "${join(outDir, exeName)}"`);
console.log(`  shortcuts: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-shortcuts.ps1`);
