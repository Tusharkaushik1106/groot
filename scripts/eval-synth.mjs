#!/usr/bin/env node
// Builds eval/snapshots/syn-*.json from eval/screens.mjs (types.ts Snapshots with a rendered mock JPEG),
// and gives real captures without an image (window was not in front) a rendered one too.
//   node scripts/eval-synth.mjs
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const snapDir = join(root, 'eval', 'snapshots');
const { SCREENS } = await import(pathToFileURL(join(root, 'eval', 'screens.mjs')).href);
const SCREEN = { x: 0, y: 0, w: 1920, h: 1080 };
const OUT_W = 1280, OUT_H = 720;

function kindOf(e) {
  switch (e.role) {
    case 'button': case 'splitbutton': return 'button';
    case 'edit': case 'combobox': return 'edit';
    case 'document': return 'doc';
    case 'link': case 'hyperlink': return 'link';
    case 'checkbox': case 'radiobutton': return 'check';
    case 'tabitem': return 'tab';
    case 'text': return 'text';
    default: return 'item';
  }
}

function itemsFor(fg, elements, draw, title = true) {
  const items = [];
  if (fg && !fg.minimized) {
    items.push({ k: 'win', ...fg.rect });
    if (title) items.push({ k: 'title', x: fg.rect.x, y: fg.rect.y, w: fg.rect.w - 140, h: 30, text: '  ' + fg.title });
  }
  for (const e of elements) {
    const k = kindOf(e);
    let text = e.name;
    let color;
    if (k === 'edit') {
      if (/p/.test(e.flags)) text = e._filled ? '••••••••' : '';
      else if (e.value) text = ' ' + e.value;
      else {
        text = ' ' + e.name;
        color = 'placeholder';
      }
    }
    if (k === 'doc') text = e.value ?? '';
    if (k === 'check' && /c|s/.test(e.flags)) color = 'on';
    if (k === 'tab' && /s/.test(e.flags)) color = '#ffffff';
    if (e.role === 'dataitem') text = e.value ?? '';
    items.push({ k, ...e.rect, text, color });
  }
  items.push(...draw);
  return items;
}

const jobs = [];
const written = [];
let gen = 1;
for (const [name, sc] of Object.entries(SCREENS)) {
  const fg = sc.fg ? { ...sc.fg, foreground: true } : null;
  const others = sc.others.map((w) => ({ ...w, foreground: false, minimized: sc.noFg ? true : w.minimized }));
  const elements = sc.els.map((e, i) => {
    const o = { id: i + 1, role: e.role, name: e.name, rect: e.rect, flags: e.flags, hwnd: fg?.hwnd ?? 0 };
    if (e.value !== undefined && !/p/.test(e.flags)) o.value = e.value;
    return o;
  });
  const snap = {
    gen: gen++,
    at: 1765000000000,
    screen: { rect: SCREEN, scale: 1.25 },
    cursor: { x: 960, y: 540 },
    foreground: fg,
    windows: fg ? [fg, ...others] : others,
    elements,
    treeComplete: sc.treeComplete,
    timings: { captureMs: 0, encodeMs: 0, treeMs: 0, totalMs: 0 },
    source: 'synthetic (eval/screens.mjs)',
  };
  const out = join(tmpdir(), `groot-eval-syn-${name}.jpg`);
  jobs.push({ out, srcW: SCREEN.w, srcH: SCREEN.h, outW: OUT_W, outH: OUT_H, quality: 60, bg: sc.bg ?? '#2d5f8a', items: itemsFor(fg, sc.els, sc.draw).map(fixColor) });
  written.push({ file: join(snapDir, `syn-${name}.json`), snap, out, region: SCREEN, w: OUT_W, h: OUT_H });
}

// Real captures lacking an image: render one from their own elements (window region only).
const neutralOthers = Object.values(SCREENS)[0] ? [
  { hwnd: 9001, title: 'Inbox - Outlook', process: 'olk.exe', pid: 9001, rect: { x: 0, y: 0, w: 1920, h: 1040 }, minimized: false, foreground: false, elevated: false },
  { hwnd: 9002, title: 'Downloads - File Explorer', process: 'explorer.exe', pid: 9002, rect: { x: 0, y: 0, w: 1920, h: 1040 }, minimized: false, foreground: false, elevated: false },
] : [];
for (const f of readdirSync(snapDir).filter((n) => /^real-.*\.json$/.test(n))) {
  const file = join(snapDir, f);
  const snap = JSON.parse(readFileSync(file, 'utf8'));
  if (snap.windows.length === 1) snap.windows.push(...neutralOthers);
  if (snap.image) {
    writeFileSync(file, JSON.stringify(snap, null, 1));
    continue;
  }
  const r = snap.foreground.rect;
  const region = { x: Math.max(0, r.x), y: Math.max(0, r.y), w: Math.min(1920, r.x + r.w) - Math.max(0, r.x), h: Math.min(1080, r.y + r.h) - Math.max(0, r.y) };
  const k = Math.min(1, 1280 / Math.max(region.w, region.h));
  const w = Math.round(region.w * k), h = Math.round(region.h * k);
  const shift = (it) => ({ ...it, x: it.x - region.x, y: it.y - region.y });
  const out = join(tmpdir(), `groot-eval-${f}.jpg`);
  jobs.push({ out, srcW: region.w, srcH: region.h, outW: w, outH: h, quality: 60, bg: '#f3f3f3', items: itemsFor(snap.foreground, snap.elements, [], false).map(shift).map(fixColor) });
  snap.source = (snap.source ?? '') + ' (+ rendered mock image)';
  written.push({ file, snap, out, region, w, h });
}

function fixColor(it) {
  if (it.color === 'placeholder' || it.color === 'on') return { ...it, color: '#888888' };
  return it;
}

const work = mkdtempSync(join(tmpdir(), 'groot-eval-render-'));
const jobFile = join(work, 'jobs.json');
writeFileSync(jobFile, JSON.stringify(jobs));
const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'eval', 'lib', 'render.ps1'), '-Job', jobFile], { encoding: 'utf8', windowsHide: true });
if (r.status !== 0) {
  console.error(r.stdout, r.stderr);
  process.exit(1);
}
rmSync(work, { recursive: true, force: true });
for (const w of written) {
  w.snap.image = { base64: readFileSync(w.out).toString('base64'), mime: 'image/jpeg', width: w.w, height: w.h, region: w.region };
  writeFileSync(w.file, JSON.stringify(w.snap, null, 1));
  console.log(`${w.file.replace(root, '.')}  ${w.snap.elements.length} els  img ${w.w}x${w.h} ${Math.round(w.snap.image.base64.length / 1365)} KB`);
}
