// LIVE input test for build/groot-helper.exe. Sends real mouse/keyboard input, but ONLY to windows
// this script opened itself (a new Notepad window and, unless --no-browser, a new Microsoft Edge
// window with a throw-away profile). Before every input step it verifies that the foreground window
// is the one it opened, and aborts otherwise. Restores the mouse cursor at the end.
//
//   node scripts/helper-live.mjs [--no-browser] [--verbose]
//
// Do not run this while you are typing: your keystrokes could land in the test window.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { startHelper, ms, median } from './helper-rpc.mjs';

const verbose = process.argv.includes('--verbose');
const withBrowser = !process.argv.includes('--no-browser');
const h = startHelper({ verbose });
const out = (...a) => console.log(...a);
const sleep = (n) => new Promise((r) => setTimeout(r, n));
let failures = 0;
const check = (cond, what) => {
  out(`  ${cond ? 'ok  ' : 'FAIL'} ${what}`);
  if (!cond) failures++;
};

class Abort extends Error {}
let target = null; // hwnd we are allowed to send input to
const opened = []; // hwnds we opened (closed on abort)

async function guard() {
  let fg = await h.call('foreground');
  if (fg && fg.hwnd !== target && fg.process === 'electron.exe' && /groot/i.test(fg.title)) {
    // Groot's own UI (run by another developer) took focus: put our own test window back in front.
    out(`  (Groot's window "${fg.title}" took focus; refocusing our test window)`);
    await h.call('act', { steps: [{ t: 'focusWindow', hwnd: target }] });
    fg = await h.call('foreground');
  }
  if (!fg || fg.hwnd !== target) throw new Abort(`foreground is "${fg?.title}" (${fg?.process}), not our test window; aborting before sending input`);
}

async function act(step, label) {
  if (['click', 'clickEl', 'type', 'paste', 'key', 'setValue', 'scroll', 'drag', 'focusEl'].includes(step.t)) await guard();
  const t0 = performance.now();
  const [r] = await h.call('act', { steps: [step] }, 30000);
  const rt = performance.now() - t0;
  out(`  ${r.ok ? '->' : '!!'} ${label ?? step.t}: ${r.ok ? r.detail : `${r.code}: ${r.error}`} (helper ${ms(r.ms)}, roundtrip ${ms(rt)})${r.at ? ` at ${r.at.x},${r.at.y}` : ''}`);
  return r;
}

async function tree(hwnd, max = 300, timeoutMs = 2500) {
  return h.call('snapshot', { tree: { scope: 'foreground', maxElements: max, timeoutMs, hwnd } }, 20000);
}

const area = (e) => e.rect.w * e.rect.h;
const findDoc = (s) => s.elements.filter((e) => e.role === 'document' || e.role === 'edit').sort((a, b) => area(b) - area(a))[0];

function clipboardHash() {
  try {
    const t = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw -Format Text'], { encoding: 'utf8', windowsHide: true });
    return createHash('sha256').update(t).digest('hex').slice(0, 12); // never printed in clear
  } catch {
    return 'unavailable';
  }
}

async function waitForNewWindow(pred, before, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const wins = await h.call('windows');
    const w = wins.find((x) => !before.has(x.hwnd) && pred(x));
    if (w) return w;
    await sleep(100);
  }
  return null;
}

async function waitGone(hwnd, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const wins = await h.call('windows');
    if (!wins.some((w) => w.hwnd === hwnd)) return true;
    await sleep(100);
  }
  return false;
}

// ----------------------------------------------------------------------------- Notepad

async function notepadPhase() {
  out('\n=== Notepad ===');
  const before = new Set((await h.call('windows')).map((w) => w.hwnd));
  let t0 = performance.now();
  const lr = await act({ t: 'launch', target: 'notepad' });
  check(lr.ok, 'launch notepad');
  const ws = await h.call('waitStable', { quietMs: 5000, timeoutMs: 6000, untilWindow: 'notepad' });
  // (Other developers' e2e tests may drive their own Notepad windows concurrently: never pick those.)
  const win = await waitForNewWindow((w) => w.process === 'notepad.exe' && !/e2e/i.test(w.title), before);
  if (!win) throw new Abort('no new Notepad window appeared');
  opened.push(win.hwnd);
  out(`  new window ${win.hwnd} "${win.title}" ${ms(performance.now() - t0)} after launch (waitStable untilWindow: ${ms(ws.ms)})`);
  target = win.hwnd;
  let fg = await h.call('foreground');
  if (fg?.hwnd !== win.hwnd) {
    out(`  Notepad not in front (foreground: ${fg?.process}); using focusWindow on our own window`);
    await h.call('act', { steps: [{ t: 'focusWindow', hwnd: win.hwnd }] });
    fg = await h.call('foreground');
  }
  check(fg?.hwnd === win.hwnd, 'our Notepad window is the foreground window');
  await guard();

  let s = await tree(win.hwnd);
  out(`  tree: ${s.elements.length} elements in ${ms(s.timings.treeMs)} (complete=${s.treeComplete})`);
  if (verbose) for (const e of s.elements) out(`    #${e.id} ${e.role} "${e.name}" [${e.flags}]${e.value !== undefined ? ` = ${JSON.stringify(e.value)}` : ''}`);
  let doc = findDoc(s);
  if (!doc) throw new Abort('no text area found in Notepad');
  if ((doc.value ?? '') !== '' || !/^(untitled|notepad$)/i.test(win.title)) {
    out('  Notepad restored existing content; opening a fresh tab with ctrl+n');
    await act({ t: 'key', chord: 'ctrl+n' });
    await h.call('waitStable', { quietMs: 150, timeoutMs: 1500 });
    s = await tree(win.hwnd);
    doc = findDoc(s);
    if (!doc || (doc.value ?? '') !== '') throw new Abort('could not get an empty Notepad tab; not typing');
  }
  out(`  text area: #${doc.id} ${doc.role} "${doc.name}" [${doc.flags}] ${doc.rect.w}x${doc.rect.h}`);

  await h.call('watch', { armed: true });
  const evBefore = h.events.filter((e) => e.event === 'userInput').length;
  const phaseStart = Date.now();

  // SendInput is asynchronous: the app drains its input queue at its own pace. Poll the tree until
  // the expected value shows up, and report how long the app took to absorb the input.
  const settle = async (pred, timeoutMs = 4000) => {
    const t0 = performance.now();
    let st, d;
    while (performance.now() - t0 < timeoutMs) {
      st = await tree(win.hwnd);
      d = findDoc(st);
      if (pred((d?.value ?? '').replace(/\r/g, ''))) return { s: st, doc: d, ms: performance.now() - t0, ok: true };
      await sleep(30);
    }
    return { s: st, doc: d, ms: performance.now() - t0, ok: false };
  };

  // 1. type (incl. a surrogate pair and accents) and read back through the tree
  const typed = 'Hello from Groot \u{1F44B} éß\nsecond line';
  await act({ t: 'type', text: typed }, 'type');
  let r1 = await settle((v) => v.includes(typed));
  out(`  read back after ${ms(r1.ms)}: ${JSON.stringify(r1.doc?.value)}`);
  check(r1.ok, `typed text (emoji, accents, newline) reads back through the tree (Notepad absorbed ${typed.length} UTF-16 units in ~${Math.round(r1.ms)} ms)`);

  // 2. setValue
  s = r1.s;
  doc = r1.doc;
  await act({ t: 'setValue', id: doc.id, gen: s.gen, text: 'Set by setValue' }, 'setValue');
  r1 = await settle((v) => v === 'Set by setValue', 1500);
  out(`  read back after ${ms(r1.ms)}: ${JSON.stringify(r1.doc?.value)}`);
  check(r1.ok, 'setValue replaced the text');

  // 3. key chord ctrl+a, then type over the selection
  await act({ t: 'key', chord: 'ctrl+a' });
  await act({ t: 'type', text: 'replaced' });
  r1 = await settle((v) => v === 'replaced', 3000);
  s = r1.s;
  doc = r1.doc;
  check(r1.ok, `ctrl+a selected all and typing replaced it (value ${JSON.stringify(doc?.value)}, ${Math.round(r1.ms)} ms)`);

  // 4. paste preserves the clipboard
  const clipBefore = clipboardHash();
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of pasted text`).join('\n');
  await act({ t: 'key', chord: 'ctrl+a' });
  await act({ t: 'paste', text: lines }, 'paste 60 lines');
  await sleep(700);
  s = await tree(win.hwnd);
  doc = findDoc(s);
  check((doc?.value ?? '').startsWith('line 1 of pasted text'), 'pasted text arrived');
  const clipAfter = clipboardHash();
  check(clipBefore === clipAfter, `clipboard restored after paste (hash ${clipBefore} -> ${clipAfter})`);

  // 5. scroll: frame of the text area must change
  await act({ t: 'key', chord: 'ctrl+home' });
  await h.call('waitStable', { quietMs: 120, timeoutMs: 1000 });
  const region = { x: doc.rect.x, y: doc.rect.y, w: doc.rect.w, h: doc.rect.h };
  const f1 = (await h.call('snapshot', { image: { maxEdge: 400, quality: 50, region } })).frameHash;
  await act({ t: 'scroll', dy: 5, x: doc.rect.x + Math.floor(doc.rect.w / 2), y: doc.rect.y + Math.floor(doc.rect.h / 2) }, 'scroll down 5');
  await h.call('waitStable', { quietMs: 150, timeoutMs: 1500 });
  const f2 = (await h.call('snapshot', { image: { maxEdge: 400, quality: 50, region } })).frameHash;
  check(f1 !== f2, `scroll changed the text area (${f1} -> ${f2})`);

  // 6. waitStable with the caret blinking in Notepad
  await act({ t: 'key', chord: 'ctrl+end' });
  const wsTimes = [];
  for (let i = 0; i < 3; i++) {
    const r = await h.call('waitStable', { quietMs: 200, timeoutMs: 3000 });
    wsTimes.push(r.ms);
    out(`  waitStable(quiet 200) with blinking caret: stable=${r.stable} in ${ms(r.ms)}, busyCells=${r.busyCells}, samples=${r.samples}`);
  }
  check(Math.max(...wsTimes) < 1500, 'waitStable resolves promptly while the caret blinks');

  // 7. menu: pattern click (ExpandCollapse) on "File", then a real mouse click on "Edit"
  s = await tree(win.hwnd);
  const fileMenu = s.elements.find((e) => e.role === 'menuitem' && /^file$/i.test(e.name));
  const editMenu = s.elements.find((e) => e.role === 'menuitem' && /^edit$/i.test(e.name));
  if (fileMenu) {
    await act({ t: 'clickEl', id: fileMenu.id, gen: s.gen }, 'clickEl File (auto)');
    await h.call('waitStable', { quietMs: 150, timeoutMs: 1500 });
    const m = await tree(win.hwnd);
    const items = m.elements.filter((e) => e.role === 'menuitem').map((e) => e.name);
    out(`  menu items now visible: ${items.slice(0, 14).join(' | ')}`);
    const okMenu = items.some((n) => /save|new tab|open/i.test(n));
    check(okMenu, 'File menu opened and its items are in the tree');
    if (!okMenu) {
      const z = await h.call('zorder');
      out('  z-order (top 12) while the menu is open:');
      for (const w of z.slice(0, 12)) out(`    ${w.hwnd} ${w.process} cls=${w.cls} "${w.title}" ${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h} owner=${w.owner} style=${w.style} ex=${w.exstyle}`);
    }
    await act({ t: 'key', chord: 'esc' });
  } else check(false, 'File menu item found');
  if (editMenu) {
    await h.call('waitStable', { quietMs: 100, timeoutMs: 1000 });
    s = await tree(win.hwnd);
    const em = s.elements.find((e) => e.role === 'menuitem' && /^edit$/i.test(e.name));
    await act({ t: 'clickEl', id: em.id, gen: s.gen, how: 'mouse' }, 'clickEl Edit (mouse)');
    await h.call('waitStable', { quietMs: 150, timeoutMs: 1500 });
    const m = await tree(win.hwnd);
    const items = m.elements.filter((e) => e.role === 'menuitem').map((e) => e.name);
    check(items.some((n) => /undo|cut|copy|paste|select all/i.test(n)), `Edit menu opened by a real click (${items.slice(0, 8).join(' | ')})`);
    await act({ t: 'key', chord: 'esc' });
  }

  // 8. stale element after the gen is evicted
  const stale = await h.call('act', { steps: [{ t: 'clickEl', id: 1, gen: s.gen - 10 }] });
  check(stale[0].code === 'stale_element', 'old gen -> stale_element');

  const userEvents = h.events.filter((e) => e.event === 'userInput').slice(evBefore);
  out(
    `  userInput events while the helper injected input: ${userEvents.length} (expected 0 unless you touched the mouse/keyboard)` +
      (userEvents.length ? ` ${userEvents.map((e) => `${e.kind}@+${e.at - phaseStart}ms`).join(', ')}` : ''),
  );
  await h.call('watch', { armed: false });

  // 9. close our tab, answering the Save prompt with "Don't save"
  await h.call('waitStable', { quietMs: 100, timeoutMs: 1000 });
  await act({ t: 'key', chord: 'ctrl+w' }, 'ctrl+w (close tab)');
  let prompted = false;
  for (let i = 0; i < 20; i++) {
    if (!(await h.call('windows')).some((w) => w.hwnd === win.hwnd)) break;
    const p = await tree(win.hwnd, 300, 1500);
    const dont = p.elements.find((e) => e.role === 'button' && /don.?t\s*save/i.test(e.name));
    if (dont) {
      prompted = true;
      await act({ t: 'clickEl', id: dont.id, gen: p.gen }, "clickEl Don't save");
      break;
    }
    await sleep(100);
  }
  out(`  save prompt ${prompted ? 'appeared and was answered' : 'did not appear'}`);
  let gone = await waitGone(win.hwnd, 3000);
  if (!gone) {
    out('  window still open (other tabs?); asking it to close');
    await h.call('act', { steps: [{ t: 'windowOp', op: 'close', hwnd: win.hwnd }] });
    gone = await waitGone(win.hwnd, 3000);
  }
  check(gone, 'our Notepad window closed');
  target = null;
  if (gone) opened.splice(opened.indexOf(win.hwnd), 1);
}

// ----------------------------------------------------------------------------- Browser

async function browserPhase() {
  out('\n=== Browser (Microsoft Edge, throw-away profile) ===');
  const dir = mkdtempSync(join(tmpdir(), 'groot-live-'));
  const page = join(dir, 'page.html');
  const links = Array.from({ length: 40 }, (_, i) => `<li><a href="#s${i}">Section link ${i + 1}</a></li>`).join('');
  const paras = Array.from({ length: 30 }, (_, i) => `<p id="s${i}">Paragraph ${i + 1}: some readable text with an <a href="#top">inline link ${i + 1}</a>.</p>`).join('');
  writeFileSync(
    page,
    `<!doctype html><html><head><meta charset="utf-8"><title>Groot helper test page</title></head><body id="top">
<h1>Groot helper test page</h1>
<a id="lnk" href="#" onclick="document.title='link clicked';return false">Change title link</a>
<button id="btn" onclick="document.title='button clicked'">Press me</button>
<label>Name <input id="inp" type="text" oninput="document.title='input: '+this.value"></label>
<label>Secret <input type="password" value="hunter2"></label>
<label><input type="checkbox" id="cb"> Remember</label>
<ul>${links}</ul>${paras}</body></html>`,
  );
  const profile = join(dir, 'profile');
  const before = new Set((await h.call('windows')).map((w) => w.hwnd));
  const url = 'file:///' + page.replace(/\\/g, '/');
  // InPrivate + a throw-away profile: no sign-in, no sync, no history.
  await act({ t: 'launch', target: 'msedge', args: `--inprivate --user-data-dir="${profile}" --no-first-run --no-default-browser-check --new-window "${url}"` });
  const win = await waitForNewWindow((w) => w.process === 'msedge.exe' && /groot helper test page/i.test(w.title), before, 20000);
  if (!win) {
    out('  Edge window with the test page did not appear; skipping browser phase');
    for (const w of await h.call('windows'))
      if (!before.has(w.hwnd) && w.process === 'msedge.exe') await h.call('act', { steps: [{ t: 'windowOp', op: 'close', hwnd: w.hwnd }] });
    return;
  }
  opened.push(win.hwnd);
  target = win.hwnd;
  let fg = await h.call('foreground');
  if (fg?.hwnd !== win.hwnd) {
    await h.call('act', { steps: [{ t: 'focusWindow', hwnd: win.hwnd }] });
    fg = await h.call('foreground');
  }
  check(fg?.hwnd === win.hwnd, 'our Edge window is the foreground window');

  const times = [];
  let s;
  for (let i = 0; i < 3; i++) {
    s = await tree(win.hwnd, 300, 3000);
    times.push(s.timings.treeMs);
    const web = s.elements.filter((e) => e.rect.y > 100);
    out(`  tree run ${i + 1}: ${s.elements.length} elements (${s.elements.filter((e) => e.role === 'link').length} links) in ${ms(s.timings.treeMs)}, complete=${s.treeComplete}, uiaCalls=${s.treeStats?.uiaCalls}`);
    if (i === 0 && verbose) for (const e of s.elements.slice(0, 60)) out(`    #${e.id} ${e.role} "${e.name}" [${e.flags}]${e.value !== undefined ? ` = ${JSON.stringify(e.value)}` : ''}`);
    void web;
  }
  const lnk = s.elements.find((e) => e.role === 'link' && e.name === 'Change title link');
  const btn = s.elements.find((e) => e.role === 'button' && e.name === 'Press me');
  const inp = s.elements.find((e) => e.role === 'edit' && /name/i.test(e.name));
  const pwd = s.elements.find((e) => e.flags.includes('p'));
  check(!!lnk && !!btn && !!inp, 'web content reached: link, button and input are in the tree');
  check(!!pwd && pwd.value === undefined, 'password field flagged p and has no value');
  const titleNow = async () => (await h.call('windows')).find((w) => w.hwnd === win.hwnd)?.title ?? '';
  const waitTitle = async (re) => {
    for (let i = 0; i < 30; i++) {
      if (re.test(await titleNow())) return true;
      await sleep(50);
    }
    return false;
  };
  if (lnk) {
    await act({ t: 'clickEl', id: lnk.id, gen: s.gen }, 'clickEl web link (auto => Invoke)');
    check(await waitTitle(/link clicked/), 'link click ran the page handler');
  }
  if (btn) {
    await act({ t: 'clickEl', id: btn.id, gen: s.gen }, 'clickEl web button (auto => mouse)');
    check(await waitTitle(/button clicked/), 'button click ran the page handler');
  }
  if (inp) {
    await act({ t: 'setValue', id: inp.id, gen: s.gen, text: 'hello web' }, 'setValue web input');
    const s2 = await tree(win.hwnd, 300, 3000);
    const inp2 = s2.elements.find((e) => e.role === 'edit' && /name/i.test(e.name));
    check(inp2?.value === 'hello web', `web input value reads back (${JSON.stringify(inp2?.value)})`);
  }

  // A real page, for timing.
  await act({ t: 'key', chord: 'ctrl+l' });
  await act({ t: 'type', text: 'https://en.wikipedia.org/wiki/Microsoft_Windows\n' });
  const wl = await h.call('waitStable', { quietMs: 60000, timeoutMs: 10000, untilWindow: 'wikipedia' });
  const ws = await h.call('waitStable', { quietMs: 300, timeoutMs: 6000 });
  out(`  wikipedia: title matched in ${ms(wl.ms)}, then stable=${ws.stable} after ${ms(ws.ms)} (busyCells ${ws.busyCells})`);
  const wt = [];
  for (let i = 0; i < 3; i++) {
    const r = await tree(win.hwnd, 300, 3000);
    wt.push(r.timings.treeMs);
    out(`  wikipedia tree run ${i + 1}: ${r.elements.length} elements (${r.elements.filter((e) => e.role === 'link').length} links, ${r.elements.filter((e) => e.role === 'text').length} text) in ${ms(r.timings.treeMs)}, complete=${r.treeComplete}, uiaCalls=${r.treeStats?.uiaCalls}`);
    if (i === 0) for (const e of r.elements.slice(0, 15)) out(`    #${e.id} ${e.role} "${e.name.slice(0, 60)}" [${e.flags}]`);
  }
  const r150 = await tree(win.hwnd, 150, 1500);
  out(`  wikipedia tree maxElements 150 / 1500 ms: ${r150.elements.length} elements in ${ms(r150.timings.treeMs)}, complete=${r150.treeComplete}`);
  const both = await h.call('snapshot', { image: { maxEdge: 1280, quality: 70 }, tree: { scope: 'foreground', maxElements: 150, timeoutMs: 1500 } });
  out(`  image+tree on wikipedia: total ${ms(both.timings.totalMs)} (capture ${ms(both.timings.captureMs)}, encode ${ms(both.timings.encodeMs)}, tree ${ms(both.timings.treeMs)})`);

  target = null;
  await h.call('act', { steps: [{ t: 'windowOp', op: 'close', hwnd: win.hwnd }] });
  const gone = await waitGone(win.hwnd, 5000);
  check(gone, 'our Edge window closed');
  if (gone) opened.splice(opened.indexOf(win.hwnd), 1);
  for (let i = 0; i < 20; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      await sleep(250);
    }
  }
}

async function main() {
  await h.call('ping');
  const start = await h.call('snapshot', {});
  const cursor = start.cursor;
  out(`cursor at ${cursor.x},${cursor.y}; foreground "${start.foreground?.title}"`);
  try {
    await notepadPhase();
    if (withBrowser) await browserPhase();
  } catch (e) {
    if (e instanceof Abort) out(`\nABORTED: ${e.message}`);
    else out(`\nERROR: ${e.stack ?? e}`);
    failures++;
    target = null;
    for (const hwnd of opened) await h.call('act', { steps: [{ t: 'windowOp', op: 'close', hwnd }] }).catch(() => {});
  } finally {
    await h.call('act', { steps: [{ t: 'move', x: cursor.x, y: cursor.y }] }).catch(() => {});
    const end = await h.call('snapshot', {});
    out(`\ncursor restored to ${end.cursor.x},${end.cursor.y}`);
    await h.close();
  }
  out(failures ? `\n${failures} check(s) FAILED` : '\nall live checks passed');
  process.exit(failures ? 1 : 0);
}

main();
