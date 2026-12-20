#!/usr/bin/env node
// Captures real, read-only snapshots for the eval library (eval/snapshots/real-*.json).
//
//   node scripts/eval-capture.mjs [calc|paint|explorer|edge ...]
//
// Rules (privacy + the user is at this machine):
//  - Only windows this script opened itself are walked. A window counts as ours only if its hwnd
//    did not exist before the launch. Pre-existing windows are never walked, captured or stored.
//  - No input is sent: launch, wait for the window, snapshot (tree scoped to our hwnd; image only
//    of our window's rectangle and only while our window is in front), then close what we started.
//  - Closing: processes that did not exist before the launch are killed; Explorer windows (which live
//    in the shell process) are closed through Shell.Application by hwnd.
//  - The stored snapshot keeps only our window: `windows` = [our window], foreground = our window.
//  - Each launch is brief (a few seconds).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHelper } from './helper-rpc.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'eval', 'snapshots');
mkdirSync(outDir, { recursive: true });

const TREE = { scope: 'foreground', maxElements: 200, timeoutMs: 450 }; // = agent TREE_OPTS (src/main/agent/screen.ts)
const IMAGE = { maxEdge: 1280, quality: 60 }; // = agent FULL_IMAGE

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidsOf(name) {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Name '${name}' -ErrorAction SilentlyContinue).Id -join ','`], { encoding: 'utf8', windowsHide: true });
  return new Set((r.stdout || '').trim().split(',').filter(Boolean).map(Number));
}

const APPS = {
  calc: {
    procName: 'CalculatorApp',
    proc: 'calculatorapp.exe',
    launch: () => spawn('calc.exe', [], { detached: true, stdio: 'ignore', windowsHide: false }),
  },
  paint: {
    procName: 'mspaint',
    proc: 'mspaint.exe',
    launch: () => spawn('cmd.exe', ['/c', 'start', '', 'mspaint'], { stdio: 'ignore', windowsHide: true }),
  },
  explorer: {
    proc: 'explorer.exe',
    titleRe: /^Windows$/i,
    launch: () => spawn('explorer.exe', ['C:\\Windows'], { stdio: 'ignore' }),
    closeByHwnd: true,
  },
  edge: {
    procName: 'msedge',
    proc: 'msedge.exe',
    profile: true,
    launch(profileDir) {
      return spawn(
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        [`--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--new-window', '--window-size=1280,860', 'https://example.com'],
        { stdio: 'ignore' },
      );
    },
  },
};

function closeExplorerHwnd(hwnd) {
  const ps = `$s = New-Object -ComObject Shell.Application; foreach ($w in @($s.Windows())) { try { if ([int64]$w.HWND -eq ${hwnd}) { $w.Quit() } } catch {} }`;
  spawnSync('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 8000 });
}

function killPids(pids) {
  for (const pid of pids) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
}

async function captureOne(h, key) {
  const app = APPS[key];
  const beforeHwnds = new Set((await h.call('windows')).map((w) => w.hwnd));
  const beforePids = app.procName ? pidsOf(app.procName) : new Set();
  const profileDir = app.profile ? mkdtempSync(join(tmpdir(), 'groot-eval-edge-')) : null;
  const child = app.launch(profileDir);
  child.on('error', () => {});
  let mine = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 9000 && !mine) {
    await sleep(250);
    const ws = await h.call('windows');
    mine = ws.find((w) => !beforeHwnds.has(w.hwnd) && w.process === app.proc && (!app.titleRe || app.titleRe.test(w.title)) && w.rect.w > 200) ?? null;
  }
  let snap = null;
  try {
    if (!mine) {
      console.log(`${key}: window did not appear`);
      return;
    }
    // Let it finish painting (no input; just wait for the frame to settle).
    await h.call('waitStable', { quietMs: 400, timeoutMs: key === 'edge' ? 4000 : 2500 }).catch(() => {});
    const ws = await h.call('windows');
    const me = ws.find((w) => w.hwnd === mine.hwnd) ?? mine;
    const inFront = !!ws.find((w) => w.hwnd === mine.hwnd && w.foreground);
    const screenW = 1920, screenH = 1080;
    const r = me.rect;
    const region = { x: Math.max(0, r.x), y: Math.max(0, r.y), w: Math.min(screenW, r.x + r.w) - Math.max(0, r.x), h: Math.min(screenH, r.y + r.h) - Math.max(0, r.y) };
    snap = await h.call('snapshot', { tree: { ...TREE, hwnd: mine.hwnd }, image: inFront ? { ...IMAGE, region } : false }, 20000);
    if (!snap.treeComplete || snap.elements.length < 5) {
      // The agent's 450 ms budget is tight on a cold app; take a second walk with more time.
      const again = await h.call('snapshot', { tree: { ...TREE, timeoutMs: 1500, hwnd: mine.hwnd } }, 20000);
      console.log(`${key}: first walk ${snap.elements.length} els complete=${snap.treeComplete}; second ${again.elements.length} complete=${again.treeComplete}`);
      snap.elements = again.elements;
      snap.treeComplete = again.treeComplete;
    }
    if (!inFront) console.log(`${key}: not in front; no image kept`);
  } finally {
    // Close only what we started.
    if (mine && app.closeByHwnd) closeExplorerHwnd(mine.hwnd);
    if (app.procName) {
      await sleep(200);
      const now = pidsOf(app.procName);
      killPids([...now].filter((p) => !beforePids.has(p)));
    }
    if (profileDir) {
      await sleep(800);
      try {
        rmSync(profileDir, { recursive: true, force: true });
      } catch {
        /* locked files: leave the temp dir */
      }
    }
  }
  if (!snap) return;
  const me = { ...mine, foreground: true, minimized: false, elevated: false };
  const clean = {
    gen: 1,
    at: snap.at,
    screen: snap.screen,
    cursor: { x: Math.round(me.rect.x + me.rect.w / 2), y: Math.round(me.rect.y + me.rect.h / 2) },
    foreground: me,
    windows: [me],
    elements: snap.elements.filter((e) => e.hwnd === mine.hwnd),
    treeComplete: snap.treeComplete,
    image: snap.image,
    timings: snap.timings,
    source: `real capture of ${key}`,
  };
  const file = join(outDir, `real-${key}.json`);
  writeFileSync(file, JSON.stringify(clean, null, 1));
  if (clean.image) writeFileSync(join(tmpdir(), `groot-eval-${key}.jpg`), Buffer.from(clean.image.base64, 'base64'));
  console.log(`${key}: ${clean.elements.length} elements, complete=${clean.treeComplete}, image=${clean.image ? `${clean.image.width}x${clean.image.height}` : 'none'} -> ${file}`);
}

const which = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(APPS);
const h = startHelper();
try {
  await h.call('ping');
  for (const k of which) {
    if (!APPS[k]) {
      console.log(`unknown app ${k}`);
      continue;
    }
    await captureOne(h, k);
    await sleep(300);
  }
} finally {
  await h.close();
}
