/**
 * The recogniser pipeline: 16 kHz frames in, VoiceEvents out.
 *
 *   frame -> level meter
 *         -> Silero VAD (per 32 ms window) -> utterance state machine
 *              speech starts      -> 'speechStart' (pre-roll audio is kept so the onset is not clipped)
 *              while speaking     -> re-decode the growing utterance every PARTIAL_INTERVAL_MS -> 'partial'
 *              silence >= TENTATIVE_SILENCE_MS -> decode the utterance now -> 'tentative' when done
 *                                 (skipped when the text ends in a continuation word such as "and")
 *              speech resumes     -> the tentative result is dropped; a 'partial' is emitted at once
 *                                 ("speech went on") and partials continue as usual
 *              silence >= adaptive endpoint -> 'final' carrying exactly the tentative text, or 'discard'
 *                 ENDPOINT_SILENCE_MS when the text reads as a complete command,
 *                 ENDPOINT_SHORT_MS for 1-2 word fragments that are not a known complete command,
 *                 ENDPOINT_HOLD_MS when it reads unfinished ("search for", "go to my", "hey Groot", trailing comma)
 *
 * Hints (setHints): every decode biases toward the hint phrases (sherpa-onnx hotwords) and every
 * transcript goes through the conservative sounds-alike correction in hints.ts before it is emitted.
 *
 * Runs in the voice utility process (src/main/voice/voice.worker.ts) and, unchanged, in
 * scripts/voice-bench.mjs. All decoding is async (onnxruntime on the libuv pool), so frames keep
 * flowing while a decode runs. The sherpa-onnx module is injected so this file has no native import.
 */
import type { VoiceEvent } from '../../shared/types';
import * as C from './constants';
import { correctWithHints, correctWords, prepareHints, type PreparedHints } from './hints';

/* Minimal typings for the parts of sherpa-onnx-node 2.0.x used here (the package ships JS only). */
export interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  pop(): void;
  clear(): void;
  reset(): void;
}
export interface SherpaOfflineStream {
  acceptWaveform(w: { samples: Float32Array; sampleRate: number }): void;
}
export interface SherpaOfflineRecognizer {
  /** `hotwords`: '/'-separated phrases (needs modified_beam_search + a BPE vocab in the config). */
  createStream(hotwords?: string): SherpaOfflineStream;
  decodeAsync(stream: SherpaOfflineStream): Promise<SherpaResult>;
}
export interface SherpaResult {
  text: string;
  ys_log_probs?: number[];
  /** BPE pieces; a leading space starts a new word. */
  tokens?: string[];
  /** Token start times (s) and durations (s, TDT models) relative to the decoded audio. */
  timestamps?: number[];
  durations?: number[];
}
export interface SherpaModule {
  Vad: new (config: Record<string, unknown>, bufferSizeInSeconds: number) => SherpaVad;
  OfflineRecognizer: { createAsync(config: Record<string, unknown>): Promise<SherpaOfflineRecognizer> };
  version?: string;
}

/** Extra diagnostics for logs and the bench; not part of the VoiceEngine contract. */
export type PipelineDebug =
  | { event: 'debug'; kind: 'final'; decodeMs: number; audioMs: number; speculative: boolean; held: boolean; forced: boolean; utteranceMs: number }
  | { event: 'debug'; kind: 'partial'; decodeMs: number; audioMs: number }
  | { event: 'debug'; kind: 'specCancelled' }
  | { event: 'debug'; kind: 'discard'; reason: string; text?: string }
  | { event: 'debug'; kind: 'hint'; from: string; to: string; text: string }
  | { event: 'debug'; kind: 'endpoint'; ms: number; reason: string }
  | { event: 'debug'; kind: 'commit'; words: string; endMs: number; audioMs: number }
  /** One per utterance: partial count, partial decode p50/max, committed (frozen) chars when final. */
  | { event: 'debug'; kind: 'stream'; partials: number; decodeP50: number; decodeMax: number; committedChars: number; finalChars: number };

export type PipelineOutput = VoiceEvent | PipelineDebug;

export interface PipelineOptions {
  vadModel: string;
  recognizer: Record<string, unknown>;
  emit: (e: PipelineOutput) => void;
  now?: () => number;
  /** Overrides for constants.ts values (the bench uses this for A/B runs; the app uses the defaults). */
  tune?: Partial<Tunables>;
  /** The recogniser config enables hotwords (modified beam search + BPE vocab): pass hints to each stream. */
  hotwords?: boolean;
}

export const DEFAULT_TUNABLES = {
  VAD_THRESHOLD: C.VAD_THRESHOLD,
  VAD_MIN_SPEECH_MS: C.VAD_MIN_SPEECH_MS,
  VAD_MIN_SILENCE_MS: C.VAD_MIN_SILENCE_MS,
  PREROLL_MS: C.PREROLL_MS,
  ENDPOINT_SILENCE_MS: C.ENDPOINT_SILENCE_MS,
  ENDPOINT_HOLD_MS: C.ENDPOINT_HOLD_MS,
  ENDPOINT_SHORT_MS: C.ENDPOINT_SHORT_MS,
  LEFT_CONTEXT_MS: C.LEFT_CONTEXT_MS,
  TAIL_PAD_MS: C.TAIL_PAD_MS,
  COMMIT_GUARD_MS: C.COMMIT_GUARD_MS,
  TAIL_MAX_MS: C.TAIL_MAX_MS,
  TAIL_KEEP_MS: C.TAIL_KEEP_MS,
  FULL_DECODE_MAX_MS: C.FULL_DECODE_MAX_MS,
  TENTATIVE_SILENCE_MS: C.TENTATIVE_SILENCE_MS,
  MIN_VOICED_MS: C.MIN_VOICED_MS,
  MAX_UTTERANCE_MS: C.MAX_UTTERANCE_MS,
  FIRST_PARTIAL_MS: C.FIRST_PARTIAL_MS,
  PARTIAL_INTERVAL_MS: C.PARTIAL_INTERVAL_MS,
  LEVEL_INTERVAL_MS: C.LEVEL_INTERVAL_MS,
};
export type Tunables = typeof DEFAULT_TUNABLES;

const MS = C.SAMPLE_RATE / 1000; // samples per ms

/**
 * Words after which a pause usually means "more is coming": conjunctions, prepositions, articles,
 * possessives, determiners, ordinals and verbs that need an object. Compared lower-case, punctuation stripped.
 */
const CONTINUATION = new Set(
  (
    'and or but then so because if when while to the a an for of in on at with from into onto about by as than via ' +
    'my your his her its their our this that these those some any every each another ' +
    'first second third fourth fifth sixth seventh eighth ninth tenth ' +
    'is are was were be been am will would can could should shall may might must please ' +
    'do does did have has had i we they he she ' +
    'saying says say said called named like um uh er comma plus end ' +
    'type write search open select press find go switch tell ask message send show navigate'
  ).split(' '),
);
/** Wake/greeting words: "hey Groot" alone is the start of a request, not a request. */
const GREETING = new Set('hey hi hello ok okay yo'.split(' '));
/** Short utterances that are complete commands or answers on their own (lower-case, no punctuation). */
const COMPLETE_SHORT = new Set(
  (
    'yes|no|yeah|yep|nope|ok|okay|sure|stop|cancel|undo|redo|enter|done|continue|pause|resume|play|mute|unmute|' +
    'refresh|reload|back|next|previous|copy|paste|cut|save|close|minimize|maximize|restore|delete|retry|again|' +
    'thanks|thank you|never mind|go back|go forward|go home|scroll down|scroll up|page down|page up|zoom in|zoom out|' +
    'volume up|volume down|close it|close this|open it|select all|new tab|close tab|next tab|press enter|' +
    'try again|do it|that one|this one|not that|go ahead|sounds good|that is all|that\'s all|hello|hi'
  ).split('|'),
);

/** How long the trailing silence must be before this transcript is final, and why. */
export function endpointFor(text: string, k: { ENDPOINT_SILENCE_MS: number; ENDPOINT_SHORT_MS: number; ENDPOINT_HOLD_MS: number }): { ms: number; reason: string } {
  const t = text.trim();
  const words = t.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (endsWithContinuation(t)) return { ms: k.ENDPOINT_HOLD_MS, reason: 'unfinished' };
  if (words.length > 0 && words.length <= 3 && GREETING.has(words[0]) && words.length > 1) return { ms: k.ENDPOINT_HOLD_MS, reason: 'greeting' };
  if (words.length <= 2 && !COMPLETE_SHORT.has(words.join(' '))) {
    // "open LinkedIn", "close Spotify": verb + object is complete.
    if (words.length === 2 && /^(open|close|launch|start|play|show|stop|quit|minimize|maximize|call|mute)$/.test(words[0])) {
      return { ms: k.ENDPOINT_SILENCE_MS, reason: 'complete' };
    }
    return { ms: k.ENDPOINT_SHORT_MS, reason: 'short' };
  }
  return { ms: k.ENDPOINT_SILENCE_MS, reason: 'complete' };
}
/** Transcripts made only of these are noise/hesitation: discard. */
const FILLERS = new Set('uh um umm hmm hm mm mhm er ah oh huh eh ha'.split(' '));

interface Decode {
  gen: number;
  startedAt: number;
  audioSamples: number;
  done: boolean;
  text: string;
  ms: number;
  /** Mean token log-probability (NaN when the model does not report it). */
  conf: number;
}

interface TimedWord {
  text: string;
  /** Start / end in seconds relative to the decoded audio (made absolute samples by decodeTail). */
  start: number;
  end: number;
}
interface TailWord {
  text: string;
  /** Lower-case letters/digits only: what agreement compares. */
  norm: string;
  /** Absolute start / end sample of the word in the utterance buffer. */
  start: number;
  end: number;
}

const normWord = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/** Groups BPE tokens into words with times (a token starting with a space begins a word). */
function timedWords(r: SherpaResult): TimedWord[] {
  const toks = r.tokens ?? [];
  const ts = r.timestamps ?? [];
  if (!toks.length || ts.length !== toks.length) return [];
  const du = r.durations ?? [];
  const out: TimedWord[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const tEnd = ts[i] + (du[i] ?? 0.08);
    if (!out.length || /^\s/.test(t)) {
      const piece = t.trim();
      if (!piece) continue;
      // Punctuation-only tokens stick to the previous word.
      if (out.length && !/[\p{L}\p{N}]/u.test(piece)) {
        out[out.length - 1].text += piece;
        continue;
      }
      out.push({ text: piece, start: ts[i], end: tEnd });
    } else {
      out[out.length - 1].text += t;
      // Trailing punctuation tokens (the final "." can sit seconds later) do not extend the word.
      if (/[\p{L}\p{N}]/u.test(t)) out[out.length - 1].end = Math.max(out[out.length - 1].end, tEnd);
    }
  }
  return out;
}

interface Utterance {
  id: number;
  buf: Float32Array;
  len: number;
  voicedSamples: number;
  /** Frames since the VAD last reported speech. */
  silentSamples: number;
  /** now() when the last speech frame arrived. */
  lastSpeechAt: number;
  startedAt: number;
  lastPartialLen: number;
  lastPartialText: string;
  partialBusy: boolean;
  spec: Decode | null;
  specGen: number;
  held: boolean;
  closing: boolean;
  forced: boolean;
  /** Text of the 'tentative' emitted for the current pause, or null. */
  tentativeText: string | null;
  /** The speculative result was already computed when the endpoint was reached (no decode wait). */
  specReadyAtClose: boolean;
  /** Frozen words (never change again) and the sample where their audio ends. */
  committed: string[];
  committedEnd: number;
  /** Uncommitted words of the last partial decode (LocalAgreement compares the next one against it). */
  prevTail: TailWord[] | null;
  lastStable: number;
  stats: { partials: number; decodeMs: number[] };
}

export class VoicePipeline {
  private readonly vad: SherpaVad;
  private readonly emit: (e: PipelineOutput) => void;
  private readonly now: () => number;
  private utt: Utterance | null = null;
  private nextId = 1;
  private preroll: Float32Array[] = [];
  private prerollLen = 0;
  private levelPeak = 0;
  private lastLevelAt = 0;
  private stopped = false;
  private hints: PreparedHints = prepareHints([]);
  private useHotwords = false;
  /** How long create() spent per stage, for logs. */
  loadTimings = { recognizerMs: 0, vadMs: 0, warmUpMs: 0 };

  /** Replaces the hint phrases (names, apps, on-screen labels). Takes effect for the next decode. */
  setHints(phrases: readonly string[]): void {
    this.hints = prepareHints(phrases);
  }

  /** Applies the sounds-alike correction and logs each replacement. */
  private correct(raw: string): string {
    const r = correctWithHints(raw, this.hints);
    for (const x of r.replacements) this.emit({ event: 'debug', kind: 'hint', from: x.from, to: x.to, text: r.text });
    return r.text;
  }

  static async create(sherpa: SherpaModule, opts: PipelineOptions): Promise<VoicePipeline> {
    const k: Tunables = { ...DEFAULT_TUNABLES, ...opts.tune };
    const t0 = performance.now();
    const recognizer = await sherpa.OfflineRecognizer.createAsync(opts.recognizer);
    const t1 = performance.now();
    const vad = new sherpa.Vad(
      {
        sileroVad: {
          model: opts.vadModel,
          threshold: k.VAD_THRESHOLD,
          minSpeechDuration: k.VAD_MIN_SPEECH_MS / 1000,
          minSilenceDuration: k.VAD_MIN_SILENCE_MS / 1000,
          windowSize: 512,
          maxSpeechDuration: k.MAX_UTTERANCE_MS / 1000 + 5,
        },
        sampleRate: C.SAMPLE_RATE,
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
      60,
    );
    const p = new VoicePipeline(vad, recognizer, opts, k);
    const t2 = performance.now();
    await p.warmUp();
    p.loadTimings = { recognizerMs: Math.round(t1 - t0), vadMs: Math.round(t2 - t1), warmUpMs: Math.round(performance.now() - t2) };
    return p;
  }

  private constructor(
    vad: SherpaVad,
    private readonly recognizer: SherpaOfflineRecognizer,
    opts: PipelineOptions,
    private readonly k: Tunables,
  ) {
    this.vad = vad;
    this.useHotwords = !!opts.hotwords;
    this.emit = opts.emit;
    this.now = opts.now ?? (() => performance.now());
  }

  /** One decode so onnxruntime has allocated and the first real utterance is not slow. */
  private async warmUp(): Promise<void> {
    const x = new Float32Array(C.SAMPLE_RATE);
    let s = 1;
    for (let i = 0; i < x.length; i++) {
      s = (s * 1664525 + 1013904223) >>> 0;
      x[i] = (s / 4294967296 - 0.5) * 0.01;
    }
    await this.decode(x);
  }

  /** Feed one mono 16 kHz frame (any length; FRAME_SAMPLES from the capture worklet). */
  acceptFrame(frame: Float32Array): void {
    if (this.stopped) return;
    const now = this.now();
    this.meter(frame, now);

    this.vad.acceptWaveform(frame);
    const speech = this.vad.isDetected();
    while (!this.vad.isEmpty()) this.vad.pop(); // we keep our own audio; drop the VAD's segments

    const u = this.utt;
    if (!u) {
      if (speech) this.begin(frame, now);
      else this.pushPreroll(frame);
      return;
    }
    this.append(u, frame);
    if (u.closing) return;

    if (speech) {
      u.silentSamples = 0;
      u.voicedSamples += frame.length;
      u.lastSpeechAt = now;
      if (u.spec) {
        // Speech resumed: the speculative decode is stale.
        u.spec = null;
        u.held = false;
        this.emit({ event: 'debug', kind: 'specCancelled' });
        if (u.tentativeText !== null) {
          // Contract: a 'tentative' is followed by 'partial's when speech goes on. Say so immediately.
          u.stats.partials++;
          this.emit({ event: 'partial', text: u.tentativeText, stableChars: u.committed.join(' ').length });
          u.lastPartialText = u.tentativeText;
          u.tentativeText = null;
        }
        u.lastPartialLen = 0; // decode the continuation right away
      }
      this.maybePartial(u);
    } else {
      u.silentSamples += frame.length;
      if (!u.spec && this.silenceMs(u) >= this.k.TENTATIVE_SILENCE_MS && u.voicedSamples >= this.k.MIN_VOICED_MS * MS) this.startSpec(u);
      this.checkEndpoint(u);
    }
    if (u.len >= this.k.MAX_UTTERANCE_MS * MS && !u.closing) {
      if (!u.spec) this.startSpec(u);
      this.close(u, true);
    }
  }

  /** Drops any utterance in progress (mic closed). Emits 'discard' if 'speechStart' was sent. */
  reset(): void {
    if (this.utt && !this.utt.closing) this.emit({ event: 'discard' });
    this.utt = null;
    this.preroll = [];
    this.prerollLen = 0;
    this.vad.reset();
    this.levelPeak = 0;
  }

  dispose(): void {
    this.stopped = true;
    this.utt = null;
  }

  /* ------------------------------------------------------------ internals */

  private meter(frame: Float32Array, now: number): void {
    let e = 0;
    for (let i = 0; i < frame.length; i++) e += frame[i] * frame[i];
    const rms = Math.sqrt(e / Math.max(1, frame.length));
    // -60 dBFS -> 0, -6 dBFS -> 1 (speech at a normal distance sits around 0.5-0.8)
    const v = Math.max(0, Math.min(1, (20 * Math.log10(rms + 1e-9) + 60) / 54));
    if (v > this.levelPeak) this.levelPeak = v;
    if (now - this.lastLevelAt >= this.k.LEVEL_INTERVAL_MS) {
      this.lastLevelAt = now;
      this.emit({ event: 'level', value: Math.round(this.levelPeak * 100) / 100 });
      this.levelPeak = 0;
    }
  }

  private pushPreroll(frame: Float32Array): void {
    this.preroll.push(frame.slice());
    this.prerollLen += frame.length;
    const max = this.k.PREROLL_MS * MS;
    while (this.preroll.length > 1 && this.prerollLen - this.preroll[0].length >= max) {
      this.prerollLen -= this.preroll.shift()!.length;
    }
  }

  private begin(frame: Float32Array, now: number): void {
    const u: Utterance = {
      id: this.nextId++,
      buf: new Float32Array(C.SAMPLE_RATE * 8),
      len: 0,
      voicedSamples: frame.length,
      silentSamples: 0,
      lastSpeechAt: now,
      startedAt: now,
      lastPartialLen: 0,
      lastPartialText: '',
      partialBusy: false,
      spec: null,
      specGen: 0,
      held: false,
      closing: false,
      forced: false,
      tentativeText: null,
      specReadyAtClose: false,
      committed: [],
      committedEnd: 0,
      prevTail: null,
      lastStable: 0,
      stats: { partials: 0, decodeMs: [] },
    };
    for (const f of this.preroll) this.append(u, f);
    this.preroll = [];
    this.prerollLen = 0;
    this.append(u, frame);
    this.utt = u;
    this.emit({ event: 'speechStart' });
  }

  private append(u: Utterance, frame: Float32Array): void {
    if (u.len + frame.length > u.buf.length) {
      const b = new Float32Array(Math.max(u.buf.length * 2, u.len + frame.length));
      b.set(u.buf.subarray(0, u.len));
      u.buf = b;
    }
    u.buf.set(frame, u.len);
    u.len += frame.length;
  }

  /** Silence since the speech ended, including the VAD's own hysteresis. */
  private silenceMs(u: Utterance): number {
    return u.silentSamples / MS + this.k.VAD_MIN_SILENCE_MS;
  }

  private async decode(samples: Float32Array): Promise<{ text: string; ms: number; conf: number; words: TimedWord[] }> {
    const t = this.now();
    const hot = this.useHotwords ? this.hints.hotwords : '';
    const stream = hot ? this.recognizer.createStream(hot) : this.recognizer.createStream();
    stream.acceptWaveform({ samples, sampleRate: C.SAMPLE_RATE }); // features computed synchronously
    const r = await this.recognizer.decodeAsync(stream);
    const lp = r.ys_log_probs ?? [];
    const conf = lp.length ? lp.reduce((a, b) => a + b, 0) / lp.length : NaN;
    return { text: r.text ?? '', ms: this.now() - t, conf, words: timedWords(r) };
  }

  /**
   * Decodes only the uncommitted tail of the utterance: LEFT_CONTEXT_MS of already-committed audio
   * (so the model has context at the cut) + everything after it + TAIL_PAD_MS of silence (so the last
   * word is emitted completely). Cost is bounded by the tail length, not the utterance length.
   * Returns the tail words (hint-corrected) with their absolute end sample.
   */
  private async decodeTail(u: Utterance): Promise<{ tail: TailWord[]; ms: number; conf: number; audioSamples: number; end: number }> {
    const end = u.len;
    const start = Math.max(0, u.committedEnd - this.k.LEFT_CONTEXT_MS * MS);
    const pad = Math.round(this.k.TAIL_PAD_MS * MS);
    const samples = new Float32Array(end - start + pad);
    samples.set(u.buf.subarray(start, end));
    const r = await this.decode(samples);
    let words: TimedWord[];
    if (r.words.length) {
      // Words that lie mostly inside the left context were committed already: drop them.
      words = r.words
        .map((w) => ({ ...w, start: start + w.start * C.SAMPLE_RATE, end: Math.min(end, start + w.end * C.SAMPLE_RATE) }))
        .filter((w) => (w.start + w.end) / 2 >= u.committedEnd);
      // Committed words re-recognised right at the cut (timestamps shift by a frame or two between
      // decodes) are duplicates, not repetitions: "to | to Tokyo", "email to | email to Sarah".
      for (let k = Math.min(3, u.committed.length, words.length); k >= 1; k--) {
        const tailOfCommitted = u.committed.slice(-k).map(normWord).join(' ');
        const head = words.slice(0, k);
        if (head.map((w) => normWord(w.text)).join(' ') === tailOfCommitted && head[0].start < u.committedEnd + 0.3 * C.SAMPLE_RATE) {
          words.splice(0, k);
          break;
        }
      }
    } else {
      // Model without token timestamps: whole-text fallback (no commits possible).
      words = r.text.split(/\s+/).filter(Boolean).map((text) => ({ text, start: end, end }));
    }
    const corrected = correctWords(
      words.map((w) => w.text),
      this.hints,
    );
    for (const x of corrected.replacements) this.emit({ event: 'debug', kind: 'hint', from: x.from, to: x.to, text: corrected.words.join(' ') });
    const tail = corrected.words.map((text, i) => ({ text, norm: normWord(text), start: words[corrected.spans[i][0]].start, end: words[corrected.spans[i][1] - 1].end }));
    return { tail, ms: r.ms, conf: r.conf, audioSamples: samples.length - pad, end };
  }

  /** committed words + tail as one string; trailing punctuation is trimmed from the tail only. */
  private composeText(u: Utterance, tail: TailWord[], partial: boolean): string {
    const tailText = cleanText(tail.map((w) => w.text).join(' '), partial);
    const committed = u.committed.join(' ');
    if (!committed) return tailText;
    return tailText ? `${committed} ${tailText}` : committed;
  }

  private maybePartial(u: Utterance): void {
    if (u.partialBusy || u.voicedSamples < this.k.FIRST_PARTIAL_MS * MS) return;
    if (u.len - u.lastPartialLen < this.k.PARTIAL_INTERVAL_MS * MS && u.lastPartialLen > 0) return;
    u.partialBusy = true;
    u.lastPartialLen = u.len;
    const committedAt = u.committedEnd;
    this.decodeTail(u)
      .then((d) => {
        u.partialBusy = false;
        u.stats.decodeMs.push(d.ms);
        if (this.utt !== u || u.closing || u.spec?.done) return; // a newer (speculative) result exists
        if (u.committedEnd !== committedAt) return; // committed meanwhile; this tail is stale
        this.emit({ event: 'debug', kind: 'partial', decodeMs: d.ms, audioMs: d.audioSamples / MS });
        this.agree(u, d.tail, d.end);
        this.emitPartial(u, this.composeText(u, u.prevTail ?? [], true));
      })
      .catch((e) => {
        u.partialBusy = false;
        this.emit({ event: 'error', message: `speech decode failed: ${(e as Error).message}` });
      });
  }

  /**
   * LocalAgreement-2: words on which this tail and the previous one agree (from the start of the tail)
   * are committed: they never change again and their audio leaves the decode window. Words too close
   * to the live edge are never committed. If the tail grows past TAIL_MAX_MS without agreement, its
   * older words are committed anyway so decode cost stays bounded.
   */
  private agree(u: Utterance, tail: TailWord[], end: number): void {
    const prev = u.prevTail;
    const edge = end - this.k.COMMIT_GUARD_MS * MS;
    let n = 0;
    if (prev) while (n < tail.length && n < prev.length && tail[n].norm && tail[n].norm === prev[n].norm && tail[n].end <= edge) n++;
    if (end - u.committedEnd > this.k.TAIL_MAX_MS * MS) {
      const old = end - this.k.TAIL_KEEP_MS * MS;
      while (n < tail.length && tail[n].end <= old) n++;
    }
    if (n > 0) {
      for (const w of tail.slice(0, n)) u.committed.push(w.text.replace(/[.!?]+$/, '')); // sentence ends are re-decided later
      // TDT token durations can run into the next word: never move the cut past where it starts.
      u.committedEnd = Math.min(tail[n - 1].end, tail[n]?.start ?? Infinity);
      this.emit({ event: 'debug', kind: 'commit', words: tail.slice(0, n).map((w) => w.text).join(' '), endMs: Math.round(u.committedEnd / MS), audioMs: Math.round(end / MS) });
    }
    u.prevTail = tail.slice(n);
  }

  private emitPartial(u: Utterance, text: string): void {
    const stableChars = u.committed.join(' ').length;
    if (!text || (text === u.lastPartialText && stableChars === u.lastStable)) return;
    u.lastPartialText = text;
    u.lastStable = stableChars;
    u.stats.partials++;
    this.emit({ event: 'partial', text, stableChars });
  }

  private startSpec(u: Utterance): void {
    const d: Decode = { gen: ++u.specGen, startedAt: this.now(), audioSamples: u.len, done: false, text: '', ms: 0, conf: NaN };
    u.spec = d;
    // Up to FULL_DECODE_MAX_MS: one pass over the whole utterance, no padding (most accurate: 4.1% WER on
    // the accented set vs 8.6% for frozen prefix + tail). Longer: frozen prefix + one tail decode (bounded cost).
    const full = u.len <= this.k.FULL_DECODE_MAX_MS * MS;
    const job: Promise<{ text: string; ms: number; conf: number }> = full
      ? this.decode(u.buf.subarray(0, u.len)).then((r) => {
          const clean = cleanText(r.text, false);
          const c = correctWords(clean ? clean.split(' ') : [], this.hints);
          for (const x of c.replacements) this.emit({ event: 'debug', kind: 'hint', from: x.from, to: x.to, text: c.words.join(' ') });
          return { text: c.words.join(' '), ms: r.ms, conf: r.conf };
        })
      : this.decodeTail(u).then((r) => ({ text: this.composeText(u, r.tail, false), ms: r.ms, conf: r.conf }));
    job
      .then(({ text, ms, conf }) => {
        d.done = true;
        d.ms = ms;
        d.conf = conf;
        if (this.utt !== u || u.spec !== d) return; // cancelled by resumed speech or reset
        // Stored once, so 'tentative' and 'final' carry the identical string.
        d.text = text;
        const frozen = u.committed.join(' ');
        if (frozen && !text.startsWith(frozen)) {
          this.emit({ event: 'debug', kind: 'discard', reason: `final revises frozen prefix "${frozen}"`, text });
        }
        if (u.closing) {
          this.finish(u);
          return;
        }
        const clean = d.text;
        const ep = endpointFor(clean, this.k);
        this.emit({ event: 'debug', kind: 'endpoint', ms: ep.ms, reason: ep.reason });
        // No speculation on text that reads unfinished ("search for", "hey Groot"): more speech is likely.
        if (clean && !isFillerOnly(clean) && !lowConfidence(clean, conf) && ep.reason !== 'unfinished' && ep.reason !== 'greeting') {
          u.tentativeText = clean;
          this.emit({ event: 'tentative', text: clean });
        }
        this.checkEndpoint(u);
      })
      .catch((e) => {
        d.done = true;
        if (this.utt === u && u.spec === d) {
          this.emit({ event: 'error', message: `speech decode failed: ${(e as Error).message}` });
          this.utt = null;
          this.emit({ event: 'discard' });
        }
      });
  }

  private checkEndpoint(u: Utterance): void {
    if (u.closing || this.utt !== u) return;
    const sil = this.silenceMs(u);
    if (sil < this.k.ENDPOINT_SILENCE_MS) return;
    if (u.voicedSamples < this.k.MIN_VOICED_MS * MS) {
      this.utt = null;
      this.emit({ event: 'debug', kind: 'discard', reason: 'too short' });
      this.emit({ event: 'discard' });
      return;
    }
    if (!u.spec) this.startSpec(u);
    const spec = u.spec!;
    if (!spec.done) return; // its completion calls back here
    const need = endpointFor(spec.text, this.k).ms;
    if (sil < need) {
      u.held = true; // keep listening a little longer: the request is probably not over
      return;
    }
    this.close(u, false);
  }

  private close(u: Utterance, forced: boolean): void {
    u.closing = true;
    u.forced = forced;
    u.specReadyAtClose = !!u.spec?.done;
    if (u.spec?.done) this.finish(u);
    else if (!u.spec) this.startSpec(u);
  }

  private finish(u: Utterance): void {
    if (this.utt !== u) return;
    this.utt = null;
    const spec = u.spec!;
    const text = spec.text; // already cleaned + corrected: identical to the 'tentative' text
    const now = this.now();
    const endOfSpeech = u.lastSpeechAt - this.k.VAD_MIN_SILENCE_MS;
    if (!text || isFillerOnly(text) || lowConfidence(text, spec.conf)) {
      this.emit({ event: 'debug', kind: 'discard', reason: !text ? 'no words' : isFillerOnly(text) ? 'filler' : `low confidence ${spec.conf.toFixed(2)}`, text: spec.text });
      this.emit({ event: 'discard' });
      return;
    }
    this.emit({
      event: 'debug',
      kind: 'final',
      decodeMs: spec.ms,
      audioMs: spec.audioSamples / MS,
      speculative: u.specReadyAtClose,
      held: u.held,
      forced: u.forced,
      utteranceMs: u.len / MS,
    });
    const ds = u.stats.decodeMs.slice().sort((a, b) => a - b);
    this.emit({
      event: 'debug',
      kind: 'stream',
      partials: u.stats.partials,
      decodeP50: Math.round(ds[Math.floor(ds.length / 2)] ?? 0),
      decodeMax: Math.round(ds[ds.length - 1] ?? 0),
      committedChars: u.committed.join(' ').length,
      finalChars: text.length,
    });
    this.emit({ event: 'final', text, ms: Math.max(0, Math.round(now - endOfSpeech)) });
  }
}

/** Trims, collapses spaces, drops a single trailing period (commands read better without it). */
export function cleanText(raw: string, partial: boolean): string {
  let t = raw.replace(/\s+/g, ' ').trim();
  if (!/[\p{L}\p{N}]/u.test(t)) return '';
  if (t.endsWith('.') && !t.endsWith('..')) t = t.slice(0, -1);
  if (partial) t = t.replace(/[,;:]$/, '');
  return t;
}

function lastWord(text: string): string {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, ' ').trim().split(/\s+/);
  return words[words.length - 1] ?? '';
}

export function endsWithContinuation(text: string): boolean {
  const t = text.trim();
  if (/[,;:-]$/.test(t)) return true;
  return CONTINUATION.has(lastWord(t));
}

/**
 * A 1-2 word result the recogniser itself is unsure of is almost always noise (a cough came out as
 * "Yeah" at mean token log-prob -0.53; the least confident real utterance in both test sets was -0.32).
 * Longer results are never dropped on confidence.
 */
function lowConfidence(text: string, conf: number): boolean {
  if (!Number.isFinite(conf) || conf >= C.LOW_CONFIDENCE_LOGPROB) return false;
  return text.trim().split(/\s+/).length <= C.LOW_CONFIDENCE_MAX_WORDS;
}

function isFillerOnly(text: string): boolean {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  return words.length === 0 || words.every((w) => FILLERS.has(w));
}
