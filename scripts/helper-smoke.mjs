// Read-only smoke test for build/groot-helper.exe (no Electron, no input sent).
//   node scripts/helper-smoke.mjs [--verbose] [--no-animate] [--dump]
// Exercises ping, windows, listApps, snapshot (image / tree / both / shell scope / specific
// windows by hwnd), waitStable (incl. a busy-screen case with a self-owned, non-activating
// animation window), and prints timings.
import { spawn } from 'node:child_process';
import { startHelper, ms, median } from './helper-rpc.mjs';

const verbose = process.argv.includes('--verbose');
const dump = process.argv.includes('--dump');
const animate = !process.argv.includes('--no-animate');

const h = startHelper({ verbose });
const out = (...a) => console.log(...a);
let failures = 0;
const check = (cond, what) => {
  if (!cond) {
    failures++;
    out(`  FAIL: ${what}`);
  }
};

function summarize(els, n = 12) {
  const roles = {};
  for (const e of els) roles[e.role] = (roles[e.role] || 0) + 1;
  const top = Object.entries(roles)
    .sort((a, b) => b[1] - a[1])
    .map(([r, c]) => `${r}:${c}`)
    .join(' ');
  out(`    roles: ${top}`);
  for (const e of els.slice(0, n)) {
    out(`    #${e.id} ${e.role} "${e.name}"${e.value !== undefined ? ` = "${String(e.value).slice(0, 40)}"` : ''} [${e.flags}] @${e.rect.x},${e.rect.y} ${e.rect.w}x${e.rect.h}`);
  }
}

async function treeOf(label, tree, runs = 2) {
  const times = [];
  let last;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    last = await h.call('snapshot', { tree }, 20000);
    times.push(performance.now() - t0);
    out(
      `  ${label} run ${i + 1}: treeMs ${ms(last.timings.treeMs)}, roundtrip ${ms(times[i])}, ${last.elements.length} elements, complete=${last.treeComplete}, uiaCalls=${last.treeStats?.uiaCalls}, visited=${last.treeStats?.visited}`,
    );
  }
  summarize(last.elements, dump ? 1000 : 12);
  return last;
}

// A small non-activating, topmost window in the bottom-right corner: the left half repaints every
// 30 ms (like a video), the right half changes once, 1500 ms after start, and reports when.
function startAnimator() {
  const ps = `
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System; using System.Drawing; using System.Windows.Forms;
public class GrootAnim : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000 | 0x80; return p; } }
  public Panel L = new Panel(), R = new Panel();
  public GrootAnim() {
    FormBorderStyle = FormBorderStyle.None; TopMost = true; StartPosition = FormStartPosition.Manual;
    var wa = Screen.PrimaryScreen.WorkingArea; Bounds = new Rectangle(wa.Right - 420, wa.Bottom - 220, 400, 200);
    L.Bounds = new Rectangle(0, 0, 200, 200); R.Bounds = new Rectangle(200, 0, 200, 200);
    R.BackColor = Color.FromArgb(40, 40, 40); Controls.Add(L); Controls.Add(R);
    int n = 0; var t = new Timer(); t.Interval = 30;
    t.Tick += (s, e) => { n++; L.BackColor = Color.FromArgb((n * 37) % 256, (n * 91) % 256, (n * 53) % 256); };
    t.Start();
    var once = new Timer(); once.Interval = 1500;
    once.Tick += (s, e) => { once.Stop(); R.BackColor = Color.FromArgb(240, 200, 30); Console.Out.WriteLine("flip " + (DateTime.UtcNow - new DateTime(1970,1,1)).TotalMilliseconds.ToString("F0")); Console.Out.Flush(); };
    once.Start();
    var quit = new Timer(); quit.Interval = 6000; quit.Tick += (s, e) => Close(); quit.Start();
    Shown += (s, e) => { Console.Out.WriteLine("ready " + (DateTime.UtcNow - new DateTime(1970,1,1)).TotalMilliseconds.ToString("F0")); Console.Out.Flush(); };
  }
}
'@
[System.Windows.Forms.Application]::Run((New-Object GrootAnim))
`;
  const enc = Buffer.from(ps, 'utf16le').toString('base64');
  const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  const waiters = [];
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    for (const l of d.split(/\r?\n/).filter(Boolean)) {
      lines.push(l);
      for (const w of [...waiters]) if (l.startsWith(w.prefix)) (waiters.splice(waiters.indexOf(w), 1), w.res(l));
    }
  });
  p.stderr.on('data', (d) => verbose && process.stderr.write(d));
  const waitLine = (prefix, timeout = 15000) =>
    new Promise((res, rej) => {
      const hit = lines.find((l) => l.startsWith(prefix));
      if (hit) return res(hit);
      const w = { prefix, res };
      waiters.push(w);
      setTimeout(() => rej(new Error(`animator: no '${prefix}' line`)), timeout);
    });
  return { proc: p, waitLine };
}

async function main() {
  // ---- ping / cold start
  const t0 = performance.now();
  const pong = await h.call('ping');
  const coldMs = performance.now() - h.startedAt;
  out(`ping: helper v${pong.version} pid ${pong.pid}, spawn->first pong ${ms(coldMs)}`);
  const pings = [];
  for (let i = 0; i < 20; i++) {
    const s = performance.now();
    await h.call('ping');
    pings.push(performance.now() - s);
  }
  out(`ping round trip: median ${ms(median(pings))}`);

  // ---- windows
  let s = performance.now();
  const wins = await h.call('windows');
  out(`windows: ${wins.length} in ${ms(performance.now() - s)}`);
  for (const w of wins.slice(0, 10))
    out(`  ${w.foreground ? '*' : ' '} ${w.hwnd} ${w.process} "${w.title.slice(0, 50)}" ${w.rect.w}x${w.rect.h}${w.minimized ? ' (min)' : ''}${w.elevated ? ' (elevated)' : ''}`);

  // ---- listApps
  s = performance.now();
  const apps = await h.call('listApps', {}, 30000);
  const appsMs = performance.now() - s;
  s = performance.now();
  await h.call('listApps', {}, 30000);
  out(`listApps: ${apps.length} apps, first call ${ms(appsMs)} (built in background since spawn), cached call ${ms(performance.now() - s)}`);
  for (const want of ['Notepad', 'File Explorer', 'Settings', 'Calculator']) {
    const hit = apps.find((a) => a.name.toLowerCase() === want.toLowerCase());
    out(`  ${want}: ${hit ? `target "${hit.target}"` : 'not found'}`);
  }
  check(apps.length > 10, 'listApps returned a real list');

  // ---- image-only snapshots
  out('snapshot image (maxEdge 1280, q70):');
  const caps = [], encs = [], tots = [];
  let img;
  for (let i = 0; i < 6; i++) {
    img = await h.call('snapshot', { image: { maxEdge: 1280, quality: 70 } });
    if (i > 0) (caps.push(img.timings.captureMs), encs.push(img.timings.encodeMs), tots.push(img.timings.totalMs));
    if (i === 0) out(`  cold: capture ${ms(img.timings.captureMs)}, encode ${ms(img.timings.encodeMs)}, total ${ms(img.timings.totalMs)}`);
  }
  out(
    `  warm median: capture ${ms(median(caps))}, downscale+encode ${ms(median(encs))}, total ${ms(median(tots))}; ` +
      `${img.image.width}x${img.image.height} from ${img.image.region.w}x${img.image.region.h} @scale ${img.screen.scale}, ${Math.round((img.image.base64.length * 3) / 4 / 1024)} KB JPEG, frameHash ${img.frameHash}`,
  );
  check(img.image.base64.startsWith('/9j/'), 'JPEG base64');
  const img2 = await h.call('snapshot', { image: { maxEdge: 1024, quality: 55 } });
  out(`  maxEdge 1024 q55: total ${ms(img2.timings.totalMs)}, ${Math.round((img2.image.base64.length * 3) / 4 / 1024)} KB`);
  const reg = await h.call('snapshot', { image: { maxEdge: 800, quality: 70, region: { x: 0, y: 0, w: 640, h: 360 } } });
  out(`  region 640x360: total ${ms(reg.timings.totalMs)}, image ${reg.image.width}x${reg.image.height}`);

  // ---- tree: foreground
  out(`tree, foreground (${img.foreground?.process} "${img.foreground?.title?.slice(0, 40)}"):`);
  await treeOf('foreground', { scope: 'foreground', maxElements: 150, timeoutMs: 1500 }, 3);

  // ---- combined (what the agent does per turn)
  const both = [];
  let comb;
  for (let i = 0; i < 3; i++) {
    comb = await h.call('snapshot', { image: { maxEdge: 1280, quality: 70 }, tree: { scope: 'foreground', maxElements: 150, timeoutMs: 1500 } });
    both.push(comb.timings.totalMs);
  }
  out(`image+tree in parallel: median total ${ms(median(both))} (capture ${ms(comb.timings.captureMs)}, encode ${ms(comb.timings.encodeMs)}, tree ${ms(comb.timings.treeMs)})`);

  // ---- tree: shell scope
  out('tree, shell scope:');
  const shell = await treeOf('shell', { scope: 'shell', maxElements: 250, timeoutMs: 2000 }, 2);
  check(shell.elements.length > 0, 'shell scope found elements');

  // ---- tree: specific windows by hwnd (read-only; no focus change)
  const pick = (pred) => wins.find((w) => !w.minimized && pred(w));
  const targets = [
    ['Notepad', pick((w) => w.process === 'notepad.exe')],
    ['File Explorer', pick((w) => w.process === 'explorer.exe' && w.title !== 'Program Manager')],
    ['Browser', pick((w) => ['chrome.exe', 'msedge.exe', 'brave.exe', 'firefox.exe'].includes(w.process))],
    ['Settings', pick((w) => w.process === 'systemsettings.exe')],
  ];
  for (const [label, w] of targets) {
    if (!w) {
      out(`tree, ${label}: no such window open (skipped)`);
      continue;
    }
    out(`tree, ${label} (${w.process} "${w.title.slice(0, 50)}"):`);
    await treeOf(label, { scope: 'foreground', maxElements: 200, timeoutMs: 2500, hwnd: w.hwnd }, 3);
  }

  // ---- all scope
  out('tree, all scope (budget 3000 ms):');
  await treeOf('all', { scope: 'all', maxElements: 400, timeoutMs: 3000 }, 1);

  // ---- waitStable on the current screen
  for (let i = 0; i < 2; i++) {
    const r = await h.call('waitStable', { quietMs: 200, timeoutMs: 2000 });
    out(`waitStable(quiet 200, timeout 2000) on current screen: stable=${r.stable} in ${ms(r.ms)}, busyCells=${r.busyCells}, samples=${r.samples}, hash ${r.frameHash}`);
  }
  const fgw = wins.find((w) => w.foreground);
  if (fgw) {
    const r = await h.call('waitStable', { quietMs: 5000, timeoutMs: 3000, untilWindow: fgw.process });
    out(`waitStable(untilWindow "${fgw.process}"): stable=${r.stable} in ${ms(r.ms)} (should resolve at once)`);
    check(r.stable && r.ms < 200, 'untilWindow resolves immediately');
  }
  const to = await h.call('waitStable', { quietMs: 5000, timeoutMs: 400 });
  out(`waitStable(quiet 5000, timeout 400): stable=${to.stable} in ${ms(to.ms)} (should time out at ~400)`);
  check(!to.stable, 'timeout path');

  // ---- busy-screen case
  if (animate) {
    out('waitStable with an animating window on screen (non-activating test window, bottom-right):');
    const anim = startAnimator();
    try {
      const ready = Number((await anim.waitLine('ready')).split(' ')[1]);
      await new Promise((r) => setTimeout(r, 100));
      // (a) continuous animation only: should still resolve promptly with busy cells excluded.
      let r = await h.call('waitStable', { quietMs: 200, timeoutMs: 3000 });
      out(`  (a) animation running: stable=${r.stable} in ${ms(r.ms)}, busyCells=${r.busyCells}`);
      check(r.stable && r.ms < 900, 'stable despite animation');
      check((r.busyCells ?? 0) > 0, 'busy cells detected');
      // (b) new content appears in a quiet cell (right panel flips at ready+1500): must reset the timer.
      const startAt = ready + 1250;
      const wait = startAt - Date.now();
      if (wait > 0) await new Promise((res) => setTimeout(res, wait));
      const called = Date.now();
      r = await h.call('waitStable', { quietMs: 300, timeoutMs: 3000 });
      const resolved = Date.now();
      const flip = Number((await anim.waitLine('flip', 3000)).split(' ')[1]);
      out(
        `  (b) quiet-cell change ${flip - called} ms after the call: stable=${r.stable} in ${ms(r.ms)} => resolved ${resolved - flip} ms after the change (needs >= quiet 300), busyCells=${r.busyCells}`,
      );
      check(resolved - flip >= 280, 'new content in a quiet cell reset the quiet timer');
    } catch (e) {
      out(`  animator case failed: ${e.message}`);
      failures++;
    } finally {
      anim.proc.kill();
    }
  }

  // ---- user-input watch (passive: counts your own real input for 2 s; the helper injects nothing)
  {
    const before = h.events.length;
    s = performance.now();
    await h.call('watch', { armed: true });
    const armMs = performance.now() - s;
    await new Promise((r) => setTimeout(r, 2000));
    await h.call('watch', { armed: false });
    const evs = h.events.slice(before).filter((e) => e.event === 'userInput');
    const byKind = evs.reduce((a, e) => ((a[e.kind] = (a[e.kind] || 0) + 1), a), {});
    out(`userInput watch armed for 2 s (arm ${ms(armMs)}): ${evs.length} events ${JSON.stringify(byKind)} (0 if nobody touched mouse/keyboard; max ~20 per kind by the 100 ms throttle)`);
    check(evs.length <= 42, 'throttle respected');
  }

  // ---- TTS (opt-in: audible)
  if (process.argv.includes('--tts')) {
    const done = new Promise((r) => {
      const off = h.onEvent((e) => e.event === 'speechDone' && (off(), r(performance.now())));
    });
    s = performance.now();
    await h.call('speak', { text: 'Groot helper test.', rate: 1.2 });
    const startedMs = performance.now() - s;
    const doneAt = await Promise.race([done, new Promise((r) => setTimeout(() => r(null), 8000))]);
    out(`speak: resolved when speech started after ${ms(startedMs)}; speechDone after ${doneAt ? ms(doneAt - s) : 'never (FAIL)'}`);
    check(!!doneAt, 'speechDone event');
    await h.call('speak', { text: 'This sentence is stopped right away.' });
    s = performance.now();
    await h.call('stopSpeaking');
    out(`stopSpeaking: ${ms(performance.now() - s)}`);
  }

  // ---- errors are replies, not crashes
  try {
    await h.call('act', { steps: [{ t: 'clickEl', id: 1, gen: 999999 }] });
  } catch (e) {
    out(`(unexpected) act threw: ${e.message}`);
  }
  const bad = await h.call('act', { steps: [{ t: 'clickEl', id: 1, gen: 999999 }, { t: 'wait', ms: 1 }] });
  out(`stale element step -> ${JSON.stringify(bad)}`);
  check(bad.length === 1 && bad[0].code === 'stale_element', 'stale_element code and stop at first failure');
  const badKey = await h.call('act', { steps: [{ t: 'key', chord: 'ctrl+nosuchkey' }] });
  out(`bad chord -> code ${badKey[0].code}: ${badKey[0].error}`);
  try {
    await h.call('nosuchop');
  } catch (e) {
    out(`unknown op -> code ${e.code}`);
  }
  const p = await h.call('ping');
  out(`still alive after errors: ${p.pong}`);

  const code = await h.close();
  out(`helper exited with code ${code} after stdin closed`);
  check(code === 0, 'clean exit on stdin close');
  out(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => {
  console.error('smoke failed:', e);
  await h.close();
  process.exit(1);
});
