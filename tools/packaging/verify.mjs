// Verifies a packaged Groot folder without depending on the app's own behaviour.
//
//   node tools/packaging/verify.mjs [--dir <out/Groot-win32-x64>] [--runs N] [--launch]
//
// Checks (all windowless unless --launch):
//   1. layout: Groot.exe, resources/groot-helper.exe, resources/app (or app.asar), no default_app.asar
//   2. Groot.exe version resources and icon (icon pixels compared with assets/icon.ico)
//   3. node-mode probe: the packaged Groot.exe (ELECTRON_RUN_AS_NODE) requires every production dependency
//   4. helper: resources/groot-helper.exe answers {"op":"ping"} and exits when stdin closes
//   5. main-process probe, N runs: a hard-linked twin of the package whose app entry is replaced by a probe
//      (same runtime, same app tree and node_modules layout) times process start -> main script -> ready,
//      bare require() of each production dependency, and read+compile of dist/main.js. No window is created.
//   6. --launch: starts the real packaged Groot twice (< 10 s each): once in GROOT_MOCK mode with
//      GROOT_MOCK_QUIT_AFTER to check a clean quit, once normally (killed after it reports ready);
//      timings come from its log; afterwards no process from the package may remain.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const dir = resolve(opt('--dir', join(root, 'out', 'Groot-win32-x64')));
const RUNS = Number(opt('--runs', '5'));
const LAUNCH = argv.includes('--launch');
const work = join(root, 'out', '.verify');

let failures = 0;
const ok = (cond, what, extra = '') => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${what}${extra ? `  ${extra}` : ''}`);
  if (!cond) failures++;
  return cond;
};
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN;
};
const ps = (cmd) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', windowsHide: true });

const exe = join(dir, 'Groot.exe');
const res = join(dir, 'resources');
const asar = existsSync(join(res, 'app.asar'));
const appDir = asar ? join(res, 'app.asar') : join(res, 'app');
const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/* 1. layout */
console.log(`layout (${asar ? 'asar' : 'unpacked'}): ${dir}`);
ok(existsSync(exe), 'Groot.exe');
ok(existsSync(join(res, 'groot-helper.exe')), 'resources/groot-helper.exe (process.resourcesPath/groot-helper.exe)');
ok(existsSync(appDir), asar ? 'resources/app.asar' : 'resources/app/');
ok(!existsSync(join(res, 'default_app.asar')), 'no default_app.asar');
ok(!(asar && existsSync(join(res, 'app'))), 'only one app layout present');
const locales = readdirSync(join(dir, 'locales'));
ok(locales.length === 1 && locales[0] === 'en-US.pak', 'locales: en-US only', locales.join(','));

/* 2. version resources + icon */
console.log('Groot.exe resources');
{
  const ico = existsSync(join(root, 'assets', 'icon.ico')) ? join(root, 'assets', 'icon.ico') : join(root, 'out', '.cache', 'icon.ico');
  const r = ps(`
    $v = (Get-Item -LiteralPath '${exe}').VersionInfo
    [pscustomobject]@{ ProductName=$v.ProductName; FileDescription=$v.FileDescription; ProductVersion=$v.ProductVersion; FileVersion=$v.FileVersion; CompanyName=$v.CompanyName; OriginalFilename=$v.OriginalFilename } | ConvertTo-Json -Compress`);
  let v = {};
  try {
    v = JSON.parse(r.stdout.trim());
  } catch {
    console.log(r.stdout, r.stderr);
  }
  ok(v.ProductName === (rootPkg.productName || 'Groot'), 'ProductName', v.ProductName);
  ok(v.FileDescription === (rootPkg.productName || 'Groot'), 'FileDescription', v.FileDescription);
  ok(v.ProductVersion === rootPkg.version, 'ProductVersion', v.ProductVersion);
  ok(String(v.FileVersion).startsWith(rootPkg.version), 'FileVersion', v.FileVersion);
  ok(v.CompanyName && !/github/i.test(v.CompanyName), 'CompanyName (not Electron default)', v.CompanyName);
  ok(v.OriginalFilename === 'Groot.exe', 'OriginalFilename', v.OriginalFilename);
  // rcedit stores each .ico image verbatim as an RT_ICON resource: every image must occur in the exe.
  const icoBuf = readFileSync(ico);
  const exeBuf = readFileSync(exe);
  const n = icoBuf.readUInt16LE(4);
  const sizes = [];
  let found = 0;
  for (let i = 0; i < n; i++) {
    const o = 6 + 16 * i;
    const len = icoBuf.readUInt32LE(o + 8);
    const off = icoBuf.readUInt32LE(o + 12);
    sizes.push(icoBuf[o] || 256);
    if (exeBuf.indexOf(icoBuf.subarray(off, off + len)) >= 0) found++;
  }
  ok(found === n, `icon: all ${n} images of ${relative(root, ico)} embedded`, `${sizes.join('/')} px, ${found}/${n} found`);
}

/* 3. node-mode probe from the packaged exe */
console.log('node-mode probe (packaged Groot.exe, ELECTRON_RUN_AS_NODE)');
const deps = Object.keys(rootPkg.dependencies ?? {});
{
  const code = `
    const { join } = require('path');
    const out = {};
    for (const d of ${JSON.stringify(deps)}) {
      const t = performance.now();
      try {
        const p = require.resolve(d, { paths: [${JSON.stringify(appDir)}] });
        const m = require(p);
        out[d] = { ok: true, ms: Math.round(performance.now() - t), resolved: p, exports: Object.keys(m).length };
      } catch (e) { out[d] = { ok: false, error: String(e && e.message || e).slice(0, 300) }; }
    }
    out.__versions = { electron: process.versions.electron, node: process.versions.node, modules: process.versions.modules };
    console.log(JSON.stringify(out));`;
  mkdirSync(work, { recursive: true });
  const probeFile = join(work, 'node-probe.cjs');
  writeFileSync(probeFile, code);
  // The first start of a freshly written Groot.exe can be slow while antivirus scans it (no window here).
  const tSpawn = Date.now();
  const r = spawnSync(exe, [probeFile], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 60000, windowsHide: true });
  console.log(`  process start -> exit: ${Date.now() - tSpawn} ms`);
  let out = {};
  try {
    out = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  } catch {
    console.log(`  status ${r.status} ${r.error ?? ''}\n${r.stdout}\n${r.stderr}`);
  }
  console.log(`  runtime: Electron ${out.__versions?.electron}, Node ${out.__versions?.node}`);
  for (const d of deps) {
    const x = out[d] ?? { ok: false, error: 'no result' };
    ok(x.ok && x.resolved.startsWith(dir), `require('${d}')`, x.ok ? `${x.exports} exports, ${x.ms} ms, ${relative(dir, x.resolved)}` : x.error);
  }
}

/* 4. helper ping */
console.log('helper');
await new Promise((done) => {
  const t = performance.now();
  const h = spawn(join(res, 'groot-helper.exe'), [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buf = '';
  let answered = false;
  const timer = setTimeout(() => {
    ok(false, 'helper answered ping within 5 s');
    h.kill();
  }, 5000);
  h.stdout.on('data', (d) => {
    buf += d;
    if (!answered && /"id"\s*:\s*1\b/.test(buf)) {
      answered = true;
      ok(true, 'helper answered ping', `${Math.round(performance.now() - t)} ms: ${buf.split('\n').find((l) => /"id"\s*:\s*1\b/.test(l)).slice(0, 120)}`);
      h.stdin.end();
    }
  });
  h.on('exit', (code) => {
    clearTimeout(timer);
    if (answered) ok(true, 'helper exited after stdin closed', `code ${code}`);
    done();
  });
  h.stdin.write(JSON.stringify({ id: 1, op: 'ping' }) + '\n');
});

/* 5. main-process probe in a hard-linked twin */
function linkOrCopy(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  try {
    linkSync(src, dst);
  } catch {
    copyFileSync(src, dst);
  }
}
function walk(d, out = []) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}
const PROBE = `
const T = { main: Date.now() };
const { app } = require('electron');
const fs = require('fs'), path = require('path'), vm = require('vm');
app.setPath('userData', process.env.GROOT_PROBE_USERDATA);
const pkg = require('./package.json');
app.whenReady().then(() => {
  T.ready = Date.now();
  const r = { isPackaged: app.isPackaged, appPath: app.getAppPath(), resourcesPath: process.resourcesPath, deps: {} };
  for (const d of Object.keys(pkg.dependencies || {})) {
    const s = performance.now();
    try { const m = require(d); r.deps[d] = { ok: true, ms: performance.now() - s, resolved: require.resolve(d), exports: Object.keys(m).length }; }
    catch (e) { r.deps[d] = { ok: false, error: String(e && e.message || e).slice(0, 300) }; }
  }
  T.deps = Date.now();
  const mainFile = path.join(__dirname, pkg.probeOf);
  const s = performance.now();
  try { const src = fs.readFileSync(mainFile, 'utf8'); new vm.Script(src, { filename: mainFile }); r.main = { ok: true, bytes: src.length, ms: performance.now() - s }; }
  catch (e) { r.main = { ok: false, error: String(e.message) }; }
  r.helper = { path: path.join(process.resourcesPath, 'groot-helper.exe') };
  r.helper.exists = fs.existsSync(r.helper.path);
  T.done = Date.now();
  fs.writeFileSync(process.env.GROOT_PROBE_OUT, JSON.stringify({ T, r }));
  app.exit(0);
});
`;
async function makeTwin() {
  const twin = join(work, 'twin');
  rmSync(twin, { recursive: true, force: true });
  for (const f of walk(dir)) {
    const rel = relative(dir, f);
    if (rel.startsWith(join('resources', 'app.asar'))) continue;
    if (rel === join('resources', 'app', 'package.json')) continue;
    linkOrCopy(f, join(twin, rel));
  }
  const realPkg = JSON.parse(readFileSync(join(asar ? join(work, 'asar-x') : join(dir, 'resources', 'app'), 'package.json'), 'utf8'));
  const probePkg = JSON.stringify({ ...realPkg, main: 'probe.js', probeOf: realPkg.main });
  if (!asar) {
    writeFileSync(join(twin, 'resources', 'app', 'package.json'), probePkg);
    writeFileSync(join(twin, 'resources', 'app', 'probe.js'), PROBE);
  } else {
    const A = createRequire(join(here, 'package.json'))('@electron/asar');
    const x = join(work, 'asar-x');
    writeFileSync(join(x, 'package.json'), probePkg);
    writeFileSync(join(x, 'probe.js'), PROBE);
    await A.createPackageWithOptions(x, join(twin, 'resources', 'app.asar'), { unpack: '*.{node,dll,exe}' });
  }
  return twin;
}
function probeRun(twin) {
  return new Promise((done) => {
    const outFile = join(work, 'probe.json');
    rmSync(outFile, { force: true });
    const env = { ...process.env, GROOT_PROBE_OUT: outFile, GROOT_PROBE_USERDATA: join(work, 'userdata') };
    delete env.ELECTRON_RUN_AS_NODE;
    const t0 = Date.now();
    const p = spawn(join(twin, 'Groot.exe'), [], { env, stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => p.kill(), 10000);
    p.on('exit', () => {
      clearTimeout(timer);
      const tExit = Date.now();
      if (!existsSync(outFile)) return done(null);
      const { T, r } = JSON.parse(readFileSync(outFile, 'utf8'));
      done({ toMain: T.main - t0, toReady: T.ready - t0, deps: T.deps - T.ready, mainCompile: r.main.ms, toDone: T.done - t0, toExit: tExit - t0, r });
    });
  });
}

console.log(`main-process probe (twin of the package, ${RUNS} runs, no window)`);
mkdirSync(work, { recursive: true });
if (asar) {
  rmSync(join(work, 'asar-x'), { recursive: true, force: true });
  createRequire(join(here, 'package.json'))('@electron/asar').extractAll(join(res, 'app.asar'), join(work, 'asar-x'));
}
const twin = await makeTwin();
const runs = [];
for (let i = 0; i < RUNS; i++) {
  const x = await probeRun(twin);
  if (!x) {
    ok(false, `probe run ${i + 1} produced no result`);
    break;
  }
  runs.push(x);
}
if (runs.length) {
  const r = runs[0].r;
  ok(r.isPackaged, 'app.isPackaged in the packaged layout');
  ok(r.helper.exists, 'process.resourcesPath/groot-helper.exe exists', relative(join(work, 'twin'), r.helper.path));
  ok(r.main.ok, 'dist/main.js reads and compiles', r.main.ok ? `${(r.main.bytes / 1024).toFixed(0)} KB` : r.main.error);
  for (const [d, x] of Object.entries(r.deps)) ok(x.ok, `main process require('${d}')`, x.ok ? `${x.exports} exports, resolved ${relative(join(work, 'twin'), x.resolved)}` : x.error);
  const fmt = (k) => `${Math.round(median(runs.map((x) => x[k])))} ms (${runs.map((x) => Math.round(x[k])).join(' ')})`;
  console.log(`  first run spawn->ready: ${runs[0].toReady} ms`);
  console.log(`  spawn -> main script     median ${fmt('toMain')}`);
  console.log(`  spawn -> app ready       median ${fmt('toReady')}`);
  console.log(`  require prod deps        median ${fmt('deps')}`);
  console.log(`  read+compile main.js     median ${fmt('mainCompile')}`);
  console.log(`  spawn -> probe done      median ${fmt('toDone')}`);
  console.log(`  spawn -> process exit    median ${fmt('toExit')}`);
}
rmSync(join(work, 'twin'), { recursive: true, force: true });
rmSync(join(work, 'asar-x'), { recursive: true, force: true });

/* 6. real app launches */
function procsFromDir() {
  const r = ps(`$d='${dir}\\'; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.Name }`);
  return r.stdout.split(/\r?\n/).filter(Boolean);
}
function descendants(pid) {
  const r = ps(`$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name; $q = @(${pid}); $out = @(); while ($q.Count) { $p = $q[0]; $q = @($q | Select-Object -Skip 1); foreach ($c in ($all | Where-Object { $_.ParentProcessId -eq $p })) { $out += ('{0}|{1}' -f $c.ProcessId, $c.Name); $q += $c.ProcessId } }; $out`);
  return r.stdout.split(/\r?\n/).filter(Boolean);
}
function alive(pids) {
  if (!pids.length) return [];
  const r = ps(`Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}' -f $_.Id, $_.ProcessName }`);
  return r.stdout.split(/\r?\n/).filter(Boolean);
}
const logFile = join(process.env.APPDATA, rootPkg.productName || 'Groot', 'logs', 'groot.log');
function stampToMs(s) {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3})/.exec(s);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]).getTime() : NaN;
}
async function launch({ mock, until, maxMs }) {
  const before = existsSync(logFile) ? statSync(logFile).size : 0;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (mock) Object.assign(env, { GROOT_MOCK: '1', GROOT_MOCK_QUIT_AFTER: String(mock) });
  const t0 = Date.now();
  const p = spawn(exe, [], { env, stdio: 'ignore', windowsHide: false, detached: false });
  let exited = null;
  p.on('exit', (code) => (exited = { code, at: Date.now() }));
  const newLog = () => {
    if (!existsSync(logFile)) return '';
    const b = readFileSync(logFile);
    return b.subarray(Math.min(before, b.length)).toString('utf8');
  };
  let kids = [];
  while (Date.now() - t0 < maxMs && !exited) {
    await new Promise((r) => setTimeout(r, 150));
    if (until.test(newLog())) break;
  }
  if (!exited) kids = descendants(p.pid);
  const text = newLog();
  let killed = false;
  if (mock) {
    // wait for the app's own quit
    while (!exited && Date.now() - t0 < maxMs) await new Promise((r) => setTimeout(r, 100));
  }
  if (!exited) {
    spawnSync('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killed = true;
    while (!exited) await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 400));
  const pidsOf = (lines) => lines.map((l) => Number(l.split('|')[0]));
  return { t0, text, exited, killed, kids, leftovers: [...new Set([...alive(pidsOf(kids)), ...procsFromDir()])] };
}
function logTiming(text, t0) {
  const lines = text.split(/\r?\n/);
  const find = (re) => lines.find((l) => re.test(l));
  const start = find(/\[main\] Groot .* starting/);
  const pick = (re) => {
    const l = find(re);
    return l ? `${stampToMs(l) - t0} ms` : 'n/a';
  };
  return { start, startMs: start ? stampToMs(start) - t0 : NaN, bar: pick(/bar shown/), helper: pick(/helper up at/), ready: pick(/\] ready \d+ ms/), voice: pick(/\bvoice ready/) };
}

if (LAUNCH) {
  const others = ps(`Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'Groot.exe' -or ($_.Name -eq 'electron.exe' -and $_.CommandLine -match 'Groot' -and $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch '\\.m?js')) } | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.CommandLine }`).stdout.split(/\r?\n/).filter(Boolean);
  if (others.length) {
    console.log(`launch: skipped, another Groot instance holds the single-instance lock:\n  ${others.join('\n  ')}`);
  } else {
    console.log('launch 1: packaged Groot, GROOT_MOCK=1, quits itself after 3 s');
    const a = await launch({ mock: 3000, until: /\] bye/, maxMs: 9000 });
    const ta = logTiming(a.text, a.t0);
    ok(!!ta.start, 'main bundle ran', ta.start ? ta.start.slice(24, 90) : 'no "starting" line in log');
    console.log(`  spawn->main() ${ta.startMs} ms, bar shown ${ta.bar}, helper up ${ta.helper}, ready ${ta.ready}`);
    ok(/helper up/.test(a.text), 'helper started from resources/');
    ok(!a.killed && a.exited, 'quit by itself (normal quit path)', a.exited ? `exit code ${a.exited.code} after ${a.exited.at - a.t0} ms` : '');
    ok(a.leftovers.length === 0, 'no processes left after quit', a.leftovers.join(', '));

    console.log('launch 2: packaged Groot, normal mode, stopped once voice is ready (max 9 s)');
    const b = await launch({ mock: 0, until: /\bvoice (ready|unavailable|error)|voice.*fail/i, maxMs: 9000 });
    const tb = logTiming(b.text, b.t0);
    ok(!!tb.start, 'main bundle ran');
    console.log(`  spawn->main() ${tb.startMs} ms, bar shown ${tb.bar}, helper up ${tb.helper}, ready ${tb.ready}, voice ready ${tb.voice}`);
    const errs = b.text.split(/\r?\n/).filter((l) => / (ERROR|WARN) /.test(l));
    if (errs.length) console.log(`  log warnings/errors (app modules, not packaging):\n    ${errs.slice(0, 8).map((l) => l.slice(24, 220)).join('\n    ')}`);
    ok(/voice ready/.test(b.text), 'voice engine (sherpa-onnx in utilityProcess) loaded in the packaged app');
    ok(b.leftovers.length === 0, 'no processes left after stop', `${b.kids.length} child processes were running; ${b.leftovers.join(', ')}`);
  }
}

rmSync(work, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
