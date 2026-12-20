// Shared helpers for the voice scripts (bench, fetch, electron check).
// Not an entry point by itself.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
export const requireFromRepo = createRequire(join(repoRoot, 'package.json'));

/** Bundled voice modules live under node_modules/.cache so `require('sherpa-onnx-node')` resolves from them. */
export const cacheDir = join(repoRoot, 'node_modules', '.cache', 'groot-voice');

/** Default models dir: the same place the app uses (<userData>/models), userData = %APPDATA%/Groot. */
export function defaultModelsDir() {
  const appData = process.env.APPDATA || join(process.env.USERPROFILE || tmpdir(), 'AppData', 'Roaming');
  return join(appData, 'Groot', 'models');
}

export function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(name + '='));
  return eq ? eq.slice(name.length + 1) : fallback;
}
export const hasFlag = (name) => process.argv.includes(name);

/** Bundles a TypeScript module of src/main/voice with esbuild (devDependency) and imports it. */
export async function loadVoiceModule(relPath, outName) {
  const { build } = await import(pathToFileURL(requireFromRepo.resolve('esbuild')).href);
  mkdirSync(cacheDir, { recursive: true });
  const outfile = join(cacheDir, outName);
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  await build({
    entryPoints: [join(repoRoot, relPath)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    external: ['electron', ...Object.keys(pkg.dependencies ?? {})],
    logLevel: 'warning',
  });
  return createRequire(outfile)(outfile);
}

/* ---------------------------------------------------------------- WAV I/O */

export function readWav16(path) {
  const b = readFileSync(path);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a wav: ' + path);
  let off = 12;
  let fmt = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = { format: b.readUInt16LE(body), channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!fmt || fmt.format !== 1 || fmt.bits !== 16) throw new Error('need 16-bit PCM wav: ' + path);
      const n = Math.floor(size / 2 / fmt.channels);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = b.readInt16LE(body + i * 2 * fmt.channels) / 32768;
      return { samples: out, sampleRate: fmt.rate };
    }
    off = body + size + (size & 1);
  }
  throw new Error('no data chunk: ' + path);
}

export function writeWav16(path, samples, sampleRate = 16000) {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(36 + samples.length * 2, 4);
  b.write('WAVEfmt ', 8, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  writeFileSync(path, b);
}

/* ------------------------------------------------------- synthetic test set */

export const testSetDir = join(tmpdir(), 'groot-voice-bench');

/** [id, text, voice, rate]. Rate is SpeechSynthesizer.Rate (-10..10). */
export const SENTENCES = [
  ['chrome-flights', 'open Chrome and search for flights to Tokyo', 'David', 0],
  ['dear-john', 'type dear John comma thank you', 'Zira', 0],
  ['third-result', 'click the third result', 'David', 1],
  ['scroll-down', 'scroll down', 'Zira', 0],
  ['vscode', 'switch to Visual Studio Code', 'David', 0],
  ['close-window', 'close this window', 'Zira', 1],
  ['notepad', 'open notepad', 'David', 0],
  ['email-sarah', 'send an email to Sarah saying I will be late', 'Zira', 0],
  ['volume', 'turn the volume up', 'David', 0],
  ['bluetooth', 'find the Bluetooth settings', 'Zira', 0],
  ['spotify', 'open Spotify and play my discover weekly playlist', 'David', 1],
  ['screenshot', 'take a screenshot and save it to the desktop', 'Zira', 0],
  ['ctrl-s', 'press control S', 'David', 0],
  ['excel', 'open Excel and make a new spreadsheet', 'Zira', 0],
];

const LEAD_S = 0.6; // leading room-tone before speech
const TAIL_S = 1.6; // trailing room-tone after speech (endpoint must happen inside it)
const NOISE_FLOOR = 0.0015; // ~ -56 dBFS room tone, so the VAD sees a realistic floor

function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
}
function roomTone(n, seed) {
  const r = lcg(seed);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = r() * NOISE_FLOOR;
  return out;
}
function concat(parts) {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Float32Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
/** Trims TTS leading/trailing silence by energy (20 ms windows above -45 dBFS). */
function trimSpeech(x, sr) {
  const w = Math.round(sr * 0.02);
  const thr = 0.0056;
  let first = -1;
  let last = -1;
  for (let i = 0; i + w <= x.length; i += w) {
    let e = 0;
    for (let j = i; j < i + w; j++) e += x[j] * x[j];
    if (Math.sqrt(e / w) > thr) {
      if (first < 0) first = i;
      last = i + w;
    }
  }
  if (first < 0) return x;
  return x.subarray(first, last);
}

function ttsToWav(items, outDir) {
  // One PowerShell process synthesises every raw clip (16 kHz mono 16-bit).
  const lines = items.map(([id, text, voice, rate]) => {
    const p = join(outDir, `raw-${id}.wav`).replace(/'/g, "''");
    return `$s.SelectVoice('Microsoft ${voice} Desktop'); $s.Rate = ${rate}; $s.SetOutputToWaveFile('${p}', $fmt); $s.Speak('${text.replace(/'/g, "''")}');`;
  });
  const script = [
    'Add-Type -AssemblyName System.Speech;',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
    '$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono);',
    ...lines,
    '$s.SetOutputToNull(); $s.Dispose();',
  ].join('\n');
  const ps1 = join(outDir, 'synth.ps1');
  writeFileSync(ps1, script, 'utf8');
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { stdio: 'inherit' });
}

/**
 * Builds the synthetic test set in the OS temp dir (idempotent unless force).
 * Returns [{id, file, text, speechStartS, speechEndS, expect: 'text'|'none'}].
 */
export function ensureTestSet(force = false) {
  const manifestPath = join(testSetDir, 'manifest.json');
  if (!force && existsSync(manifestPath)) return JSON.parse(readFileSync(manifestPath, 'utf8'));
  mkdirSync(testSetDir, { recursive: true });
  const pauseParts = [
    ['pause-a', 'open Chrome and', 'David', 0],
    ['pause-b', 'search for flights to Tokyo', 'David', 0],
  ];
  ttsToWav([...SENTENCES, ...pauseParts], testSetDir);
  const sr = 16000;
  const out = [];
  let seed = 1;
  const add = (id, text, speech, expect, extra = {}) => {
    const lead = roomTone(Math.round(LEAD_S * sr), seed++);
    const tail = roomTone(Math.round(TAIL_S * sr), seed++);
    const all = concat([lead, speech, tail]);
    const file = join(testSetDir, `${id}.wav`);
    writeWav16(file, all, sr);
    out.push({ id, file, text, speechStartS: LEAD_S, speechEndS: LEAD_S + speech.length / sr, expect, ...extra });
  };
  for (const [id, text] of SENTENCES) {
    const raw = readWav16(join(testSetDir, `raw-${id}.wav`));
    add(id, text, trimSpeech(raw.samples, sr), 'text');
  }
  // Mid-sentence pause: "open Chrome and" <450 ms> "search for flights to Tokyo" must stay ONE utterance.
  {
    const a = trimSpeech(readWav16(join(testSetDir, 'raw-pause-a.wav')).samples, sr);
    const b = trimSpeech(readWav16(join(testSetDir, 'raw-pause-b.wav')).samples, sr);
    add('pause-450ms', 'open Chrome and search for flights to Tokyo', concat([a, roomTone(Math.round(0.45 * sr), 99), b]), 'text');
  }
  // Non-speech: keyboard-like clicks (short decaying broadband bursts) -> must not produce a final.
  {
    const r = lcg(7);
    const n = Math.round(2.0 * sr);
    const x = roomTone(n, 8);
    for (let k = 0; k < 14; k++) {
      const at = Math.round((0.05 + k * 0.13 + Math.abs(r()) * 0.04) * sr);
      for (let i = 0; i < 0.012 * sr && at + i < n; i++) x[at + i] += r() * 0.5 * Math.exp(-i / (0.0025 * sr));
    }
    add('noise-keyboard', '', x, 'none');
  }
  // Non-speech: cough-like burst (250 ms band-limited noise with a fast attack and a decay).
  {
    const r = lcg(11);
    const n = Math.round(0.25 * sr);
    const x = new Float32Array(n);
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < n; i++) {
      const env = Math.min(1, i / (0.01 * sr)) * Math.exp(-i / (0.08 * sr));
      // crude resonator around ~600 Hz on white noise
      const w = r();
      const y = w + 1.85 * y1 - 0.9 * y2;
      y2 = y1;
      y1 = y;
      x[i] = y * 0.04 * env;
    }
    add('noise-cough', '', x, 'none');
  }
  writeFileSync(manifestPath, JSON.stringify(out, null, 2));
  return out;
}

/**
 * Split pairs from the 2026-12-20 user session, re-created with TTS and the pause lengths measured in that
 * log (gap between one final's speech end and the next speechStart). `one: true` = should arrive as ONE
 * final. The two ~1.8-1.9 s gaps are longer than any endpoint we would use; they are reported, not expected.
 */
export const SPLIT_PAIRS = [
  ['now-github-newtab', 'yeah now go to GitHub', 'in a new tab', 0.35, true],
  ['search-for-profile', 'and search for', 'my profile first', 0.8, true],
  ['warp-code', 'go to my Warp, open my Warp browser', 'where the code is running', 0.5, true],
  ['hey-groot-brave', 'hey Groot', 'open my Brave browser', 0.33, true],
  ['first-post', 'go to my first', 'post', 0.4, true],
  ['hi-kartik', 'hi Kartik', 'how are you doing', 0.8, true],
  ['brave-hub-long', 'hey Groot open my Brave browser', 'and go to my GitHub', 1.9, false],
  ['gitub-profile-long', 'yeah and search for my GitHub', 'profile', 1.8, false],
];

export function ensureSplitSet(force = false) {
  const dir = join(tmpdir(), 'groot-voice-split');
  const manifestPath = join(dir, 'manifest.json');
  if (!force && existsSync(manifestPath)) return JSON.parse(readFileSync(manifestPath, 'utf8'));
  mkdirSync(dir, { recursive: true });
  const parts = [];
  for (const [id, a, b] of SPLIT_PAIRS) parts.push([`${id}-a`, a, 'David', 0], [`${id}-b`, b, 'David', 0]);
  ttsToWav(parts, dir);
  const sr = 16000;
  const out = [];
  let seed = 31;
  for (const [id, a, b, gap, one] of SPLIT_PAIRS) {
    const sa = trimSpeech(readWav16(join(dir, `raw-${id}-a.wav`)).samples, sr);
    const sb = trimSpeech(readWav16(join(dir, `raw-${id}-b.wav`)).samples, sr);
    const lead = roomTone(Math.round(LEAD_S * sr), seed++);
    const all = concat([lead, sa, roomTone(Math.round(gap * sr), seed++), sb, roomTone(Math.round(TAIL_S * sr), seed++)]);
    const file = join(dir, `${id}.wav`);
    writeWav16(file, all, sr);
    out.push({ id, file, text: `${a} ${b}`, speechStartS: LEAD_S, speechEndS: LEAD_S + (sa.length + Math.round(gap * sr) + sb.length) / sr, expect: 'text', gapS: gap, one });
  }
  writeFileSync(manifestPath, JSON.stringify(out, null, 2));
  return out;
}

/** Lower-case word list without punctuation, for WER. Spells out a few equivalents. */
export function normWords(s) {
  return s
    .toLowerCase()
    .replace(/[.,!?;:"]/g, ' ')
    .replace(/-/g, ' ')
    .replace(/\bctrl\b/g, 'control')
    .split(/\s+/)
    .filter(Boolean);
}
export function wordErrors(ref, hyp) {
  const r = normWords(ref);
  const h = normWords(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...new Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++)
    for (let j = 1; j <= h.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
  return { errors: d[r.length][h.length], words: r.length };
}
