// Voice latency/accuracy bench. Feeds WAV audio, paced in real time, through the same VoicePipeline
// (Silero VAD + recogniser + endpointing) the app runs in its voice utility process. No microphone needed.
//
//   node scripts/voice-bench.mjs [--model parakeet-tdt-110m-en] [--models-dir DIR] [--synth]
//                                [--only id1,id2] [--threads N] [--wav file.wav --text "expected"]
//                                [--accent [--no-hints]] [--split] [--set NAME=VALUE,...]
//
//   --accent   Indian-accented command set from scripts/voice-accent-set.mjs, with that set's hint list
//              passed to setHints (as the app would) unless --no-hints; also reports name accuracy.
//   --split    the session's split pairs re-created from the US set with real pause lengths.
//   --long     10 / 15 / 20 s utterances (command sentences joined by 150 ms gaps) for streaming cost.
//   --load N   N busy threads burning CPU meanwhile (contention); --prio raises this process to above-normal.
//
// Test audio: a synthetic command set made with Windows' built-in TTS (System.Speech), 16 kHz mono,
// written to %TEMP%\groot-voice-bench (made on first run, --synth to rebuild). Synthetic speech is
// cleaner than real speech: treat accuracy as an upper bound.
//
// Per file it prints: transcript, word errors, speechStart latency after true onset, time to first
// partial after onset, and delay from the TRUE end of speech (known from the file) to 'final'.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { argValue, ensureSplitSet, ensureTestSet, hasFlag, loadVoiceModule, normWords, readWav16, requireFromRepo, wordErrors, defaultModelsDir } from './voice-lib.mjs';
import { ACCENT_DIR, ACCENT_HINTS } from './voice-accent-set.mjs';

const modelsDir = argValue('--models-dir', defaultModelsDir());
const models = await loadVoiceModule('src/main/voice/models.ts', 'models.cjs');
const pipelineMod = await loadVoiceModule('src/main/voice/pipeline.ts', 'pipeline.cjs');
const C = await loadVoiceModule('src/main/voice/constants.ts', 'constants.cjs');
const modelId = argValue('--model', models.DEFAULT_ASR_ID);
const threads = Number(argValue('--threads', C.DECODE_THREADS));
const asr = models.asrModelById(modelId);

for (const pkg of [models.VAD_MODEL, asr]) {
  if (!models.isInstalled(modelsDir, pkg)) {
    console.error(`model '${pkg.id}' is not installed in ${modelsDir}\nrun: node scripts/voice-fetch-models.mjs --model ${asr.id}`);
    process.exit(2);
  }
}

const SR0 = 16000;
let items;
if (argValue('--wav')) {
  const w = readWav16(argValue('--wav'));
  items = [{ id: 'wav', file: argValue('--wav'), text: argValue('--text', ''), speechStartS: Number(argValue('--start', 0)), speechEndS: Number(argValue('--end', w.samples.length / w.sampleRate)), expect: 'text' }];
} else if (hasFlag('--long')) {
  // Long utterances: command sentences back to back with 150 ms gaps (shorter than any endpoint).
  const base = ensureTestSet().filter((x) => x.expect === 'text' && !x.id.startsWith('pause'));
  const mk = (id, targetS) => {
    const parts = [];
    const texts = [];
    let n = 0;
    for (let k = 0; n < targetS * SR0; k++) {
      const it = base[k % base.length];
      const w = readWav16(it.file).samples;
      const seg = w.slice(Math.round(it.speechStartS * SR0), Math.round(it.speechEndS * SR0));
      parts.push(seg, new Float32Array(Math.round(0.15 * SR0)));
      texts.push(it.text);
      n += seg.length + 0.15 * SR0;
    }
    parts.pop();
    const speechLen = parts.reduce((a, p) => a + p.length, 0);
    const all = new Float32Array(Math.round(0.6 * SR0) + speechLen + Math.round(1.8 * SR0));
    let o = Math.round(0.6 * SR0);
    for (const p of parts) {
      all.set(p, o);
      o += p.length;
    }
    return { id, samples: all, text: texts.join(' '), speechStartS: 0.6, speechEndS: 0.6 + speechLen / SR0, expect: 'text' };
  };
  items = [mk('long-10s', 10), mk('long-15s', 15), mk('long-20s', 20)];
} else if (hasFlag('--split')) {
  items = ensureSplitSet(hasFlag('--synth'));
} else if (hasFlag('--accent')) {
  items = JSON.parse(readFileSync(join(ACCENT_DIR, 'manifest.json'), 'utf8'));
  const only = argValue('--only');
  if (only) items = items.filter((x) => only.split(',').some((o) => x.id.includes(o)));
} else {
  items = ensureTestSet(hasFlag('--synth'));
  const only = argValue('--only');
  if (only) items = items.filter((x) => only.split(',').includes(x.id));
}

const sherpa = requireFromRepo('sherpa-onnx-node');
if (hasFlag('--prio')) os.setPriority(0, os.constants.priority.PRIORITY_ABOVE_NORMAL);
const loadThreads = Number(argValue('--load', 0));
const burners = [];
// The load runs in a SEPARATE process so --prio (this process) does not also raise the load.
if (loadThreads > 0) {
  const code = `const { Worker } = require('node:worker_threads'); for (let i = 0; i < ${loadThreads}; i++) new Worker('let x = 0; for (;;) { x = (x * 1103515245 + 12345) % 2147483647; }', { eval: true });`;
  burners.push(spawn(process.execPath, ['-e', code], { stdio: 'ignore' }));
}
let sink = () => {};
const t0 = performance.now();
// --set TENTATIVE_SILENCE_MS=128,PARTIAL_INTERVAL_MS=320 overrides constants.ts for this run only.
const tune = Object.fromEntries(
  (argValue('--set', '') || '')
    .split(',')
    .filter(Boolean)
    .map((kv) => kv.split('='))
    .map(([k, v]) => {
      if (!(k in pipelineMod.DEFAULT_TUNABLES)) throw new Error(`unknown tunable ${k}`);
      return [k, Number(v)];
    }),
);
const K = { ...pipelineMod.DEFAULT_TUNABLES, ...tune };
models.ensureBpeVocab(modelsDir, asr);
const pipeline = await pipelineMod.VoicePipeline.create(sherpa, {
  vadModel: models.vadModelPath(modelsDir),
  recognizer: models.recognizerConfig(modelsDir, asr, threads),
  emit: (e) => sink(e),
  tune,
  hotwords: models.supportsHotwords(asr),
});
const useHints = hasFlag('--accent') && !hasFlag('--no-hints');
if (useHints) pipeline.setHints(ACCENT_HINTS);
const loadMs = performance.now() - t0;
console.log(`sherpa-onnx ${sherpa.version} | model ${asr.id} | threads ${threads} | load+warm-up ${loadMs.toFixed(0)} ms | hints ${useHints ? ACCENT_HINTS.length + ' phrases' : 'none'}${models.supportsHotwords(asr) ? ' (hotwords on)' : ''}`);
console.log(`endpoint ${K.ENDPOINT_SILENCE_MS} ms (short ${K.ENDPOINT_SHORT_MS}, hold ${K.ENDPOINT_HOLD_MS} ms), tentative at ${K.TENTATIVE_SILENCE_MS} ms, VAD min speech ${K.VAD_MIN_SPEECH_MS} ms / min silence ${K.VAD_MIN_SILENCE_MS} ms, partials ${K.FIRST_PARTIAL_MS}/${K.PARTIAL_INTERVAL_MS} ms${Object.keys(tune).length ? `  (overrides: ${JSON.stringify(tune)})` : ''}\n`);

const SR = 16000;
const FRAME = C.FRAME_SAMPLES;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(t, spin) {
  const d = t - performance.now();
  if (d > 3) await sleep(spin ? d - 2 : d);
  if (spin) while (performance.now() < t) await new Promise((r) => setImmediate(r));
}

/** Feeds samples paced in real time. Sample k is "spoken" at base + k/SR; a frame is delivered when its last sample is. */
async function feed(samples, spin = true) {
  const events = [];
  const base = performance.now();
  sink = (e) => events.push({ t: performance.now() - base, e });
  for (let i = 0; i < samples.length; i += FRAME) {
    const end = Math.min(samples.length, i + FRAME);
    await until(base + (end / SR) * 1000, spin);
    pipeline.acceptFrame(samples.slice(i, end));
  }
  await sleep(400);
  sink = () => {};
  return events;
}

// Idle CPU: VAD + level meter on room tone only. Measured after a settle period: right after model
// load/warm-up onnxruntime's thread pool keeps spinning for a few seconds (~30% of a core), which is
// not the steady state the app sits in while listening.
await sleep(4000);
{
  const tone = new Float32Array(SR * 4);
  for (let i = 0; i < tone.length; i++) tone[i] = (Math.random() * 2 - 1) * 0.0015;
  const c0 = process.cpuUsage();
  const w0 = performance.now();
  await feed(tone, false); // no spin-wait here, so the number is the pipeline's own cost
  const c = process.cpuUsage(c0);
  const wall = performance.now() - w0;
  console.log(`idle listening CPU (VAD + meter, room tone): ${(((c.user + c.system) / 1000 / wall) * 100).toFixed(1)}% of one core\n`);
  pipeline.reset();
}

const rows = [];
const pad = (s, n) => String(s).padEnd(n);
const f0 = (x) => (x == null || Number.isNaN(x) ? '   -' : String(Math.round(x)).padStart(4));
console.log('columns (ms): start = speechStart after true onset, 1st-p = first partial after onset,');
console.log('              tent = tentative after TRUE end of speech, final = final after true end, dec = final decode time');
console.log(`${pad('file', 16)} ${'start'.padStart(5)} ${'1st-p'.padStart(5)} ${'tent'.padStart(5)} ${'final'.padStart(5)} ${'dec'.padStart(4)}  spec  ok   transcript`);
for (const it of items) {
  const w = it.samples ? { samples: it.samples } : readWav16(it.file);
  const events = await feed(w.samples);
  pipeline.reset();
  const onset = it.speechStartS * 1000;
  const endS = it.speechEndS * 1000;
  const start = events.find((x) => x.e.event === 'speechStart');
  const firstPartial = events.find((x) => x.e.event === 'partial');
  const finals = events.filter((x) => x.e.event === 'final');
  const dbgFinal = events.filter((x) => x.e.event === 'debug' && x.e.kind === 'final');
  const discards = events.filter((x) => x.e.event === 'discard').length;
  const text = finals.map((x) => x.e.text).join(' | ');
  let ok;
  let we = null;
  if (it.expect === 'none') ok = finals.length === 0;
  else {
    we = wordErrors(it.text, finals.map((x) => x.e.text).join(' '));
    ok = finals.length === 1 && we.errors === 0;
  }
  // Tentative: the last one emitted before the (last) final is the one the agent would have used.
  const lastFinal = finals[finals.length - 1];
  const tents = events.filter((x) => x.e.event === 'tentative');
  const tentForFinal = lastFinal ? [...tents].reverse().find((x) => x.t <= lastFinal.t) : null;
  const norm = (s) => normWords(s).join(' ');
  const r0 = {
    tentDelay: tentForFinal ? tentForFinal.t - endS : null,
    tentAgree: lastFinal ? (tentForFinal ? norm(tentForFinal.e.text) === norm(lastFinal.e.text) : null) : null,
    tentCount: tents.length,
    cancelled: events.filter((x) => x.e.event === 'debug' && x.e.kind === 'specCancelled').length,
  };
  // Streaming: partial decode cost, cadence while speaking, and whether frozen prefixes ever changed.
  const partialEv = events.filter((x) => x.e.event === 'partial');
  const pDec = events.filter((x) => x.e.event === 'debug' && x.e.kind === 'partial').map((x) => x.e.decodeMs);
  const gaps = [];
  for (let i = 1; i < partialEv.length; i++) if (partialEv[i].t <= endS) gaps.push(partialEv[i].t - partialEv[i - 1].t);
  let violations = 0;
  const later = [...partialEv, ...finals];
  for (let i = 0; i < partialEv.length; i++) {
    const p = partialEv[i].e;
    const pre = p.text.slice(0, p.stableChars ?? 0);
    for (let j = i + 1; j < later.length; j++) if (!later[j].e.text.startsWith(pre)) violations++;
  }
  const r = {
    ...r0,
    pDec,
    gaps,
    violations,
    maxStable: Math.max(0, ...partialEv.map((x) => x.e.stableChars ?? 0)),
    id: it.id,
    expect: it.expect,
    startLat: start ? start.t - onset : null,
    firstPartial: firstPartial ? firstPartial.t - onset : null,
    finalDelay: finals.length ? finals[finals.length - 1].t - endS : null,
    selfMs: finals.length ? finals[finals.length - 1].e.ms : null,
    decodeMs: dbgFinal.length ? dbgFinal[dbgFinal.length - 1].e.decodeMs : null,
    spec: dbgFinal.length ? dbgFinal[dbgFinal.length - 1].e.speculative : null,
    held: dbgFinal.some((x) => x.e.held),
    finals: finals.length,
    discards,
    we,
    ok,
    text,
  };
  rows.push(r);
  const tentNote = r.tentCount ? ` [tent x${r.tentCount}${r.tentAgree === false ? ' DIFFERS' : ''}${r.cancelled ? `, ${r.cancelled} resumed` : ''}]` : '';
  const note = it.expect === 'none' ? `(noise: ${finals.length} finals, ${discards} discards, ${r.tentCount} tentatives)${text ? ` ${JSON.stringify(text)}` : ""}` : JSON.stringify(text) + (we?.errors ? `  [${we.errors} err]` : '') + (r.held ? ' [held]' : '') + tentNote;
  console.log(`${pad(it.id, 16)} ${f0(r.startLat)}  ${f0(r.firstPartial)}  ${f0(r.tentDelay)}  ${f0(r.finalDelay)} ${f0(r.decodeMs)}  ${r.spec == null ? ' -  ' : r.spec ? 'yes ' : 'no  '}  ${ok ? 'ok ' : 'BAD'}  ${note}`);
}

const speech = rows.filter((r) => r.expect === 'text');
const stat = (arr) => {
  const a = arr.filter((x) => x != null).sort((x, y) => x - y);
  if (!a.length) return '-';
  const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  return `mean ${Math.round(a.reduce((x, y) => x + y, 0) / a.length)} / median ${Math.round(q(0.5))} / p90 ${Math.round(q(0.9))} / max ${Math.round(a[a.length - 1])} ms`;
};
const allDec = speech.flatMap((r) => r.pDec);
const allGaps = speech.flatMap((r) => r.gaps);
console.log('\nstreaming');
console.log(`  partial decode time          : ${stat(allDec)}`);
console.log(`  interval between partials   : ${stat(allGaps)}  (while speaking)`);
console.log(`  frozen-prefix violations     : ${speech.reduce((a, r) => a + r.violations, 0)}  (later partial/final not starting with an earlier stable prefix)`);
console.log(`  frozen chars at end (mean)   : ${Math.round(speech.reduce((a, r) => a + r.maxStable, 0) / Math.max(1, speech.length))}`);
for (const r of speech.filter((x) => x.id.startsWith('long'))) {
  const d = r.pDec.slice().sort((a, b) => a - b);
  console.log(`  ${r.id}: ${r.pDec.length} partial decodes, p90 ${Math.round(d[Math.floor(d.length * 0.9)] ?? 0)} ms, max ${Math.round(d[d.length - 1] ?? 0)} ms, final ${Math.round(r.finalDelay ?? -1)} ms after speech end`);
}
const errs = speech.reduce((a, r) => a + (r.we?.errors ?? 0), 0);
const words = speech.reduce((a, r) => a + (r.we?.words ?? 0), 0);
console.log('\nsummary');
console.log(`  speechStart after true onset : ${stat(speech.map((r) => r.startLat))}`);
console.log(`  first partial after onset    : ${stat(speech.map((r) => r.firstPartial))}`);
console.log(`  end of speech -> tentative   : ${stat(speech.map((r) => r.tentDelay))}`);
console.log(`  end of speech -> final       : ${stat(speech.map((r) => r.finalDelay))}`);
const withFinal = speech.filter((r) => r.finals > 0);
const agreed = withFinal.filter((r) => r.tentAgree === true).length;
const noTent = withFinal.filter((r) => r.tentAgree === null).length;
console.log(`  tentative == final (lower-case, no punctuation): ${agreed}/${withFinal.length} utterances (${noTent} final(s) had no tentative, e.g. held after a continuation word)`);
console.log(`  tentatives later cancelled by resumed speech: ${speech.reduce((a, r) => a + r.cancelled, 0)} in ${speech.length} utterances`);
console.log(`  (engine's own 'ms' field     : ${stat(speech.map((r) => r.selfMs))})`);
console.log(`  final decode time            : ${stat(speech.map((r) => r.decodeMs))}`);
console.log(`  WER ${((100 * errs) / Math.max(1, words)).toFixed(1)}% (${errs}/${words} words), utterances exact ${speech.filter((r) => r.ok).length}/${speech.length}, split/missed ${speech.filter((r) => r.finals !== 1).length}`);
{
  // Names (accent set): each expected name must appear, ignoring case and spaces.
  const squash = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  let hit = 0;
  let all = 0;
  const missed = [];
  for (const r of speech) {
    const it = items.find((x) => x.id === r.id);
    for (const n of it?.names ?? []) {
      all++;
      if (squash(r.text).includes(squash(n))) hit++;
      else missed.push(`${n} (${r.id}: "${r.text}")`);
    }
  }
  if (all) {
    console.log(`  names recognised: ${hit}/${all}`);
    const shogun = speech.filter((r) => r.id.endsWith('shogun'));
    if (shogun.length) console.log(`  "Shogun" kept (not turned into a hint name): ${shogun.filter((r) => /shogun/i.test(r.text)).length}/${shogun.length}`);
    if (hasFlag('-v')) for (const m of missed) console.log(`    missed ${m}`);
  }
}
if (hasFlag('--split')) {
  const should = items.filter((x) => x.one);
  const merged = should.filter((x) => rows.find((r) => r.id === x.id)?.finals === 1).length;
  console.log(`  split pairs arriving as ONE final: ${merged}/${should.length} (pauses 0.33-0.8 s); long-gap pairs (1.8-1.9 s) merged: ${items.filter((x) => !x.one && rows.find((r) => r.id === x.id)?.finals === 1).length}/${items.filter((x) => !x.one).length}`);
}
const noise = rows.filter((r) => r.expect === 'none');
if (noise.length) console.log(`  noise clips without a final: ${noise.filter((r) => r.ok).length}/${noise.length}`);
pipeline.dispose();
for (const b of burners) b.kill();
process.exit(0);
