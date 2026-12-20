#!/usr/bin/env node
// Groot model-backend benchmark (standalone Node, no Electron).
//
//   node scripts/bench-backends.mjs [--backend claude|codex|all] [--tier fastest|balanced|smartest|all]
//                                   [--no-image] [--gap <ms>]
//
// Bundles src/main/backends/index.ts with the installed esbuild into a temp file, imports it,
// and for every available backend x tier runs: open -> warm -> idle gap -> 3 turns (text, text,
// text + ~120 KB 1280 px JPEG) -> an interrupted turn -> reset -> one turn after reset -> close.
// Every turn asks for a one-line reply. This spends subscription quota (6 short turns per tier):
// run it sparingly.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const backends = arg('backend', 'all') === 'all' ? ['claude', 'codex'] : [arg('backend')];
const tiers = arg('tier', 'all') === 'all' ? ['fastest', 'balanced', 'smartest'] : [arg('tier')];
const withImage = !argv.includes('--no-image');
// Idle time between warm() and the first turn, standing in for the user still speaking.
const gapMs = Number(arg('gap', '3000'));

const work = mkdtempSync(join(tmpdir(), 'groot-bench-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

/* ------------------------------ load backends ------------------------------ */

const require = createRequire(join(root, 'package.json'));
const esbuild = require('esbuild');
const bundle = join(work, 'backends.mjs');
await esbuild.build({
  entryPoints: [join(root, 'src', 'main', 'backends', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'es2022',
  outfile: bundle,
  logLevel: 'error',
});
const { createBackend } = await import(pathToFileURL(bundle).href);

/* -------------------------------- payloads --------------------------------- */

const SYSTEM = [
  'You are Groot, a Windows desktop agent. You see a compact list of on-screen UI elements and',
  'sometimes a screenshot, and you answer with terse action lines that Groot executes as they stream.',
  'Action language (one per line): click <id> | type <id> "<text>" | key <chord> | scroll <dy> |',
  'launch "<app>" | focus "<window>" | wait <ms> | say "<short reply>" | done.',
  'Rules: never explain; never add prose; prefer element ids over coordinates; prefer keyboard',
  'shortcuts when they are certain; end with done when the request is complete.',
  ...Array.from({ length: 40 }, (_, i) =>
    `Guideline ${i + 1}: when the screen shows situation ${i + 1}, prefer the most direct action, keep output minimal, and do not repeat actions that already succeeded.`,
  ),
  'For this benchmark, whatever the request, reply with exactly one short line.',
].join('\n');

const ROLES = ['button', 'edit', 'menuitem', 'tabitem', 'listitem', 'link', 'checkbox', 'text', 'combobox', 'treeitem'];
const NAMES = ['File', 'Edit', 'View', 'Save', 'Open', 'Search', 'Settings', 'Help', 'Close', 'Minimize', 'New tab',
  'Address and search bar', 'Bookmarks', 'Downloads', 'Inbox', 'Compose', 'Send', 'Reply', 'Forward', 'Archive'];
function elementList(seed) {
  let x = seed * 9301 + 49297;
  const rnd = (n) => ((x = (x * 9301 + 49297) % 233280), Math.floor((x / 233280) * n));
  const lines = [];
  for (let i = 1; i <= 110; i++) {
    const role = ROLES[rnd(ROLES.length)];
    const name = `${NAMES[rnd(NAMES.length)]}${rnd(3) ? '' : ' ' + (i * 7)}`;
    lines.push(`${i} ${role} "${name}" ${rnd(1800)},${rnd(1000)},${40 + rnd(200)},${18 + rnd(30)} ${['i', 'k', 'ik', 'f', 'v', ''][rnd(6)]}`);
  }
  return lines.join('\n');
}
function turnText(request, seed) {
  return `Request: ${request}\nForeground: "Inbox - Mail" (outlook.exe)\nElements (id role name x,y,w,h flags):\n${elementList(seed)}\nReply with one short line.`;
}

/** A synthetic 1280x800 desktop-like JPEG (~120-150 KB), drawn with System.Drawing. */
function makeJpeg() {
  const out = join(work, 'screen.jpg');
  const ps1 = join(work, 'mkimg.ps1');
  writeFileSync(
    ps1,
    `param([string]$out)
Add-Type -AssemblyName System.Drawing
$w = 1280; $h = 800
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.TextRenderingHint = 'AntiAlias'
$g.Clear([System.Drawing.Color]::FromArgb(243, 243, 243))
$rnd = New-Object System.Random 7
$font = New-Object System.Drawing.Font 'Segoe UI', 11
$big = New-Object System.Drawing.Font 'Segoe UI', 40, ([System.Drawing.FontStyle]::Bold)
$g.FillRectangle([System.Drawing.Brushes]::White, 0, 0, $w, 40)
$g.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(32, 32, 40))), 0, $h - 48, $w, 48)
for ($i = 0; $i -lt 60; $i++) {
  $x = $rnd.Next(0, $w - 200); $y = $rnd.Next(50, $h - 100)
  $c = [System.Drawing.Color]::FromArgb($rnd.Next(150, 255), $rnd.Next(150, 255), $rnd.Next(150, 255))
  $g.FillRectangle((New-Object System.Drawing.SolidBrush $c), $x, $y, $rnd.Next(60, 200), $rnd.Next(20, 60))
  $g.DrawString(('Item ' + $i + ' lorem ipsum dolor'), $font, [System.Drawing.Brushes]::Black, $x + 4, $y + 4)
}
for ($i = 0; $i -lt 40; $i++) { $g.DrawString(('Menu entry ' + $i + ' - Settings, File, Edit, View, Help'), $font, [System.Drawing.Brushes]::DimGray, 10 + ($i % 3) * 420, 60 + [int]($i / 3) * 22) }
$g.FillRectangle([System.Drawing.Brushes]::Crimson, 380, 350, 520, 100)
$g.DrawString('GIRAFFE', $big, [System.Drawing.Brushes]::White, 400, 365)
$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$p = New-Object System.Drawing.Imaging.EncoderParameters 1
$p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]70)
$bmp.Save($out, $enc, $p)
`,
  );
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-out', out], {
    windowsHide: true,
    stdio: 'ignore',
    timeout: 30000,
  });
  if (r.status !== 0 || !existsSync(out)) return null;
  return readFileSync(out).toString('base64');
}

/* --------------------------------- running --------------------------------- */

const log = {
  debug() {},
  info() {},
  warn: (m, d) => console.log(`    [warn] ${m}`, d ?? ''),
  error: (m, d) => console.log(`    [error] ${m}`, d ?? ''),
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (r) => (r ? `${r.firstTokenMs}/${r.totalMs}` : '-');
const rows = [];

const jpeg = withImage ? makeJpeg() : null;
if (withImage) console.log(jpeg ? `image: synthetic 1280x800 JPEG, ${Math.round((jpeg.length * 3) / 4 / 1024)} KB` : 'image: could not synthesize; skipping image turn');

for (const id of backends) {
  const probe = createBackend(id, { log });
  const avail = await probe.available();
  console.log(`\n== ${id}: ${JSON.stringify(avail)}`);
  if (!avail.ok) continue;
  const models = await probe.models();
  console.log(`   models: ${models.filter((m) => tiers.includes(m.tier)).slice(0, 3).map((m) => `${m.tier}=${m.id}`).join(', ')}`);
  await probe.close();

  for (const tier of tiers) {
    const b = createBackend(id, { log });
    const row = { backend: id, tier };
    try {
      let t = Date.now();
      await b.open({ system: SYSTEM, tier });
      row.open = Date.now() - t;
      t = Date.now();
      await b.warm();
      row.warm = Date.now() - t;
      await delay(gapMs);
      const send = async (text, image) => {
        const r = await b.send(image ? { text, image: { base64: image, mime: 'image/jpeg' } } : { text }, () => {});
        if (r.error) console.log(`    turn error: ${JSON.stringify(r.error)}`);
        return r;
      };
      row.t1 = await send(turnText('open the latest email from Dana', 1));
      row.t2 = await send(turnText('reply to it saying thanks', 2));
      if (jpeg) row.img = await send(turnText('what word is written in the red box on screen? use the screenshot', 3), jpeg);
      // Interrupt: long reply, cancel at the first token.
      let started;
      const firstToken = new Promise((r) => (started = r));
      const long = b.send({ text: 'Ignore the one-line rule for this message only: write a 300-word story about a fox.' }, () => started());
      await Promise.race([firstToken, delay(15000)]);
      t = Date.now();
      await b.interrupt();
      const ir = await long;
      row.interrupt = Date.now() - t;
      row.interruptOk = ir.interrupted;
      t = Date.now();
      await b.reset();
      row.reset = Date.now() - t;
      row.afterReset = await send(turnText('scroll down', 4));
      row.model = b.resolvedModel;
      row.tokens = row.t2?.usage ? `${row.t2.usage.inputTokens}/${row.t2.usage.cachedInputTokens}` : '-';
      row.imgTokens = row.img?.usage ? `${row.img.usage.inputTokens}` : '-';
      console.log(
        `   ${tier.padEnd(9)} ${String(row.model ?? '?').padEnd(18)} open ${row.open} warm ${row.warm} | t1 ${fmt(row.t1)} t2 ${fmt(row.t2)} img ${fmt(row.img)} | interrupt ${row.interrupt} (${row.interruptOk ? 'ok' : 'NOT interrupted'}) reset ${row.reset} after-reset ${fmt(row.afterReset)} | reply: ${JSON.stringify((row.t1?.text ?? '').trim().slice(0, 60))} img-reply: ${JSON.stringify((row.img?.text ?? '').trim().slice(0, 40))}`,
      );
    } catch (err) {
      console.log(`   ${tier}: FAILED ${err?.stack ?? err}`);
    } finally {
      await b.close();
    }
    rows.push(row);
  }
}

console.log('\nAll times in ms; turn cells are first-token/total. Idle gap after warm: ' + gapMs + ' ms.');
console.log('| backend | tier | model | open (spawn+ready) | warm | first turn | warm turn | image turn | interrupt | reset | after reset | input/cached tok (warm turn) | image turn input tok |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  console.log(`| ${r.backend} | ${r.tier} | ${r.model ?? '-'} | ${r.open ?? '-'} | ${r.warm ?? '-'} | ${fmt(r.t1)} | ${fmt(r.t2)} | ${fmt(r.img)} | ${r.interrupt ?? '-'} | ${r.reset ?? '-'} | ${fmt(r.afterReset)} | ${r.tokens ?? '-'} | ${r.imgTokens ?? '-'} |`);
}
