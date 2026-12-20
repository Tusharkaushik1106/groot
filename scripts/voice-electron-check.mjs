// In-Electron check of the voice engine (the real code path: hidden capture window, AudioWorklet,
// MessagePort, utility process with the sherpa-onnx addon under Electron's ABI).
//
//   npx electron scripts/voice-electron-check.mjs [--seconds 10] [--fake] [--fresh]
//
//   (default)  real microphone: logs level events / VAD activity for N seconds, then stops listening
//              and checks the Windows mic-in-use record (CapabilityAccessManager) went back to "not in use".
//   --fake     feeds synthesized commands instead of the microphone through Chromium's fake capture
//              device (--use-file-for-fake-audio-capture), end to end through getUserMedia, and checks transcripts.
//   --fresh    uses an empty temporary userData dir, so the first-run model download runs inside Electron.
import { app } from 'electron';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACCENT_DIR, ACCENT_HINTS } from './voice-accent-set.mjs';
import { readFileSync } from 'node:fs';
import { argValue, cacheDir, ensureTestSet, hasFlag, normWords, readWav16, repoRoot, requireFromRepo, testSetDir, wordErrors, writeWav16 } from './voice-lib.mjs';

const seconds = Number(argValue('--seconds', hasFlag('--fake') ? 26 : 10));
const fake = hasFlag('--fake');
const fresh = hasFlag('--fresh');
const t0 = performance.now();
const ts = () => `${String(Math.round(performance.now() - t0)).padStart(6)} ms`;
const out = (...a) => console.log(ts(), ...a);

/* ---------------- fake capture audio: several commands separated by silence ---------------- */
let script = [];
if (fake) {
  // --accent: Indian-accented clips (scripts/voice-accent-set.mjs) with names, and setHints() active.
  const items = hasFlag('--accent')
    ? JSON.parse(readFileSync(join(ACCENT_DIR, 'manifest.json'), 'utf8')).filter((x) => ['priyamvada-hello-kartik', 'rohan-shogun', 'pratham-tushar', 'priyamvada-hey-groot-brave', 'rohan-linkedin-kartik'].includes(x.id))
    : ensureTestSet().filter((x) => ['chrome-flights', 'third-result', 'dear-john', 'email-sarah', 'notepad'].includes(x.id));
  const parts = [new Float32Array(16000)];
  let at = 1.0;
  for (const it of items) {
    const w = readWav16(it.file).samples;
    const s = w.slice(Math.round((it.speechStartS - 0.3) * 16000), Math.round((it.speechEndS + 0.3) * 16000));
    script.push({ text: it.text, startS: at + 0.3, endS: at + s.length / 16000 - 0.3 });
    parts.push(s, new Float32Array(Math.round(1.6 * 16000)));
    at += s.length / 16000 + 1.6;
  }
  const n = parts.reduce((a, p) => a + p.length, 0);
  const all = new Float32Array(n);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  const wav = join(testSetDir, 'fake-capture.wav');
  writeWav16(wav, all, 16000);
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', wav);
  console.log(`fake capture file: ${wav} (${(n / 16000).toFixed(1)} s, loops)`);
}

/* ---------------- bundle the engine exactly like build.mjs lays out dist/ ---------------- */
const outDir = join(cacheDir, 'electron-check');
async function bundle() {
  const { build } = await import(pathToFileURL(requireFromRepo.resolve('esbuild')).href);
  rmSync(outDir, { recursive: true, force: true });
  const pkg = requireFromRepo('./package.json');
  const external = ['electron', ...Object.keys(pkg.dependencies ?? {})];
  const common = { bundle: true, sourcemap: true, target: 'es2022', logLevel: 'warning' };
  const src = (p) => join(repoRoot, p);
  await Promise.all([
    build({ ...common, entryPoints: [src('src/main/voice/index.ts')], outfile: join(outDir, 'engine.js'), platform: 'node', format: 'cjs', external }),
    build({ ...common, entryPoints: [src('src/main/voice/voice.worker.ts')], outfile: join(outDir, 'workers', 'voice.worker.js'), platform: 'node', format: 'cjs', external }),
    build({ ...common, entryPoints: [src('src/preload/voice.ts')], outfile: join(outDir, 'preload', 'voice.js'), platform: 'node', format: 'cjs', external: ['electron'] }),
    build({ ...common, entryPoints: [src('src/renderer/voice/index.ts')], outfile: join(outDir, 'renderer', 'voice', 'index.js'), platform: 'browser', format: 'iife' }),
    build({ ...common, entryPoints: [src('src/renderer/voice/capture.worklet.ts')], outfile: join(outDir, 'renderer', 'voice', 'capture.worklet.js'), platform: 'browser', format: 'iife' }),
  ]);
  mkdirSync(join(outDir, 'renderer', 'voice'), { recursive: true });
  const { cpSync } = await import('node:fs');
  cpSync(src('src/renderer/voice/index.html'), join(outDir, 'renderer', 'voice', 'index.html'));
}

/* ---------------- OS-level check: active WASAPI capture sessions owned by this app ---------------- */
// Lists capture sessions on the default recording device (IAudioSessionManager2) and keeps those whose
// process belongs to this Electron app (Chromium captures in its audio-service utility process).
const SESSIONS_PS1 = String.raw`# Lists ACTIVE audio capture sessions on the default recording device (WASAPI IAudioSessionManager2).
# Used by scripts/voice-electron-check.mjs to prove stopListening() really released the microphone.
# Output: one line per session: "<pid> <state>" (state 1 = active, 0 = inactive, 2 = expired).
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace GrootVoiceCheck {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
  }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }
  [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2 {
    int GetAudioSessionControl(IntPtr guid, int flags, out IntPtr ctl);
    int GetSimpleAudioVolume(IntPtr guid, int flags, out IntPtr vol);
    int GetSessionEnumerator(out IAudioSessionEnumerator e);
  }
  [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator {
    int GetCount(out int count);
    int GetSession(int index, out IAudioSessionControl2 session);
  }
  [Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2 {
    int GetState(out int state);
    int GetDisplayName(out IntPtr name);
    int SetDisplayName(IntPtr name, IntPtr ctx);
    int GetIconPath(out IntPtr path);
    int SetIconPath(IntPtr path, IntPtr ctx);
    int GetGroupingParam(out Guid g);
    int SetGroupingParam(IntPtr g, IntPtr ctx);
    int RegisterAudioSessionNotification(IntPtr n);
    int UnregisterAudioSessionNotification(IntPtr n);
    int GetSessionIdentifier(out IntPtr id);
    int GetSessionInstanceIdentifier(out IntPtr id);
    int GetProcessId(out uint pid);
  }
  public static class Sessions {
    public static string List() {
      var en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
      IMMDevice dev;
      if (en.GetDefaultAudioEndpoint(1 /* eCapture */, 0 /* eConsole */, out dev) != 0) return "";
      Guid iid = typeof(IAudioSessionManager2).GUID;
      object o;
      dev.Activate(ref iid, 23 /* CLSCTX_ALL */, IntPtr.Zero, out o);
      var mgr = (IAudioSessionManager2)o;
      IAudioSessionEnumerator se;
      mgr.GetSessionEnumerator(out se);
      int n; se.GetCount(out n);
      var sb = new System.Text.StringBuilder();
      for (int i = 0; i < n; i++) {
        IAudioSessionControl2 s; se.GetSession(i, out s);
        int st; s.GetState(out st);
        uint pid; s.GetProcessId(out pid);
        sb.Append(pid).Append(' ').Append(st).Append('\n');
      }
      return sb.ToString();
    }
  }
}
'@
[GrootVoiceCheck.Sessions]::List()
`;
function activeCaptureSessions() {
  const file = join(cacheDir, 'capture-sessions.ps1');
  writeFileSync(file, SESSIONS_PS1, 'utf8');
  const txt = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
  const ours = new Set(app.getAppMetrics().map((m) => m.pid));
  const rows = txt.split(/\r?\n/).filter(Boolean).map((l) => l.trim().split(/\s+/).map(Number));
  return { ours: rows.filter(([pid]) => ours.has(pid)), activeOurs: rows.filter(([pid, st]) => ours.has(pid) && st === 1) };
}

const log = {
  debug: (m, d) => { if (d && (d.kind === 'discard' || d.kind === 'endpoint')) out('[debug]', m, JSON.stringify(d)); },
  info: (m, d) => out('[info]', m, d === undefined ? '' : JSON.stringify(d)),
  warn: (m, d) => out('[warn]', m, d === undefined ? '' : JSON.stringify(d)),
  error: (m, d) => out('[error]', m, d === undefined ? '' : JSON.stringify(d)),
};

app.on('window-all-closed', () => {}); // the capture window is hidden; keep running
// No top-level await on whenReady(): an ESM main that is still evaluating blocks 'ready'.
app.whenReady().then(main);

async function main() {
const failures = [];
try {
  await bundle();
  out(`electron ${process.versions.electron}, node ABI ${process.versions.modules}; engine bundled to ${outDir}`);
  const userDataDir = fresh ? mkdtempSync(join(tmpdir(), 'groot-voice-fresh-')) : app.getPath('appData') + '\\Groot';
  out(`userDataDir ${userDataDir}`);
  const { createVoiceEngine } = createRequire(join(outDir, 'engine.js'))(join(outDir, 'engine.js'));
  const engine = createVoiceEngine({ userDataDir, language: 'auto', log });
  const counts = { level: 0, speechStart: 0, partial: 0, tentative: 0, final: 0, discard: 0, error: 0, loading: 0 };
  let maxLevel = 0;
  let lastLoading = -1;
  const finals = [];
  let listenT0 = 0;
  engine.on((e) => {
    counts[e.event] = (counts[e.event] ?? 0) + 1;
    if (e.event === 'level') {
      maxLevel = Math.max(maxLevel, e.value);
      return;
    }
    if (e.event === 'loading') {
      if (e.progress - lastLoading < 0.1 && e.progress < 1) return;
      lastLoading = e.progress;
    }
    if (e.event === 'final') finals.push({ ...e, at: (performance.now() - listenT0) / 1000 });
    out('event', JSON.stringify(e));
  });

  if (hasFlag('--accent')) {
    engine.setHints(ACCENT_HINTS);
    out(`setHints(${ACCENT_HINTS.length} phrases)`);
  }
  const p0 = performance.now();
  await engine.prepare();
  out(`prepare() resolved in ${Math.round(performance.now() - p0)} ms`);
  for (const m of app.getAppMetrics().filter((x) => x.type === 'Utility')) out(`process ${m.name ?? m.serviceName ?? 'utility'} (pid ${m.pid}): working set ${Math.round(m.memory.workingSetSize / 1024)} MB, private ${Math.round((m.memory.privateBytes ?? 0) / 1024)} MB`);
  const s0 = performance.now();
  listenT0 = performance.now();
  await engine.startListening();
  out(`startListening() resolved in ${Math.round(performance.now() - s0)} ms, listening=${engine.listening}`);
  if (!engine.listening) failures.push('engine did not start listening');
  const before = { ...counts };
  await new Promise((r) => setTimeout(r, seconds * 1000));
  const levels = counts.level - before.level;
  out(`after ${seconds} s: ${levels} level events (${(levels / seconds).toFixed(1)}/s), max level ${maxLevel}, speechStart ${counts.speechStart}, partial ${counts.partial}, tentative ${counts.tentative}, final ${counts.final}, discard ${counts.discard}, error ${counts.error}`);
  if (levels < seconds * 5) failures.push('too few level events: audio frames are not flowing');
  if (levels > seconds * 21) failures.push('level events exceed 20 Hz');

  if (!fake) {
    const s1 = activeCaptureSessions();
    out(`WASAPI capture sessions of this app while listening: ${s1.ours.length} (active ${s1.activeOurs.length}) ${JSON.stringify(s1.ours)}`);
    if (s1.activeOurs.length === 0) failures.push('no active capture session while listening (check did not see the mic)');
  }
  const st0 = performance.now();
  await engine.stopListening();
  out(`stopListening() resolved in ${Math.round(performance.now() - st0)} ms, listening=${engine.listening}`);
  await new Promise((r) => setTimeout(r, 1500));
  const lvlAfter = counts.level;
  await new Promise((r) => setTimeout(r, 1000));
  if (counts.level !== lvlAfter) failures.push('level events continue after stopListening');
  if (!fake) {
    const s2 = activeCaptureSessions();
    out(`WASAPI capture sessions of this app 2.5 s after stop: active ${s2.activeOurs.length} ${JSON.stringify(s2.ours)} -> ${s2.activeOurs.length ? 'STILL CAPTURING' : 'microphone released (Windows mic indicator off for this app)'}`);
    if (s2.activeOurs.length) failures.push('microphone still in use after stopListening');
  }

  // Warm re-open: the panel opens and closes all the time.
  const r0 = performance.now();
  await engine.startListening();
  out(`second startListening() resolved in ${Math.round(performance.now() - r0)} ms`);
  const r1 = performance.now();
  await engine.stopListening();
  out(`second stopListening() resolved in ${Math.round(performance.now() - r1)} ms`);

  if (fake) {
    out('fake-capture transcripts (the file loops, so later finals repeat the script):');
    for (const f of finals) {
      const best = script.map((s) => ({ s, e: wordErrors(s.text, f.text) })).sort((a, b) => a.e.errors - b.e.errors)[0];
      out(`  final ${JSON.stringify(f.text)}  ms=${f.ms}  vs ${JSON.stringify(best.s.text)}: ${best.e.errors} word errors`);
    }
    const expected = script.filter((s) => s.endS + 0.8 < seconds).length;
    const exact = finals.filter((f) => script.some((s) => normWords(s.text).join(' ') === normWords(f.text).join(' '))).length;
    out(`exact transcripts ${exact} / ${finals.length} finals (${expected}+ utterances were fully played)`);
    if (finals.length < Math.min(expected, 3)) failures.push('too few finals from fake capture audio');
  }
  await engine.dispose();
  out('disposed');
  if (fresh) rmSync(userDataDir, { recursive: true, force: true });
} catch (e) {
  failures.push(String(e?.stack ?? e));
}
console.log(failures.length ? `\nFAIL\n - ${failures.join('\n - ')}` : '\nPASS');
app.exit(failures.length ? 1 : 0);
}
