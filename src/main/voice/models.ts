/**
 * Speech models: manifest, first-run download (resume + retry + SHA-256 check) and presence check.
 * Pure Node (no Electron imports) so scripts/voice-fetch-models.mjs and the bench can use it too.
 *
 * Layout under <userDataDir>/models:
 *   silero-vad/silero_vad.onnx
 *   <asr model id>/{encoder,decoder,joiner}.int8.onnx, tokens.txt
 *   <dir>/.complete.json      written last; its presence + file sizes = "installed"
 *   .downloads/               partial downloads (*.part) and temporary extraction dirs
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RELEASE = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models';

export interface ModelFile {
  /** Path inside the model dir. */
  name: string;
  size: number;
}

export interface ModelPackage {
  id: string;
  /** Download URL: a single file, or a .tar.bz2 archive whose top-level folder is `archiveRoot`. */
  url: string;
  /** Bytes and SHA-256 of what is downloaded (the archive for archives). */
  size: number;
  sha256: string;
  archiveRoot?: string;
  /** Files kept in <models>/<id>/ (everything else in the archive is dropped). */
  files: ModelFile[];
}

export type AsrKind = 'nemo_transducer' | 'moonshine_v2';

export interface AsrModel extends ModelPackage {
  kind: AsrKind;
  label: string;
  /** BCP-47 primary language subtags this model handles. */
  languages: string[];
  /** Fbank feature dimension the model expects. */
  featureDim: number;
  /**
   * Contextual-biasing boost for setHints phrases (sherpa-onnx hotwords, modified beam search; NeMo
   * transducers only). Tuned per model on the accented set: higher made "Shogun" turn into "Kartik".
   */
  hotwordsScore?: number;
}

export const VAD_MODEL: ModelPackage = {
  id: 'silero-vad',
  url: `${RELEASE}/silero_vad.onnx`,
  size: 643854,
  sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
  files: [{ name: 'silero_vad.onnx', size: 643854 }],
};

/**
 * The model the app uses. Chosen on Indian-accented command sentences with names
 * (scripts/voice-accent-set.mjs): Parakeet 0.6B v3 + hotwords had the best word accuracy (4.5% WER vs 7.2%
 * for the 110M + hotwords and 16.8% for the 110M without) at ~300 ms decode for a 3 s utterance.
 * Override with the environment variable GROOT_VOICE_MODEL=<id> (e.g. parakeet-tdt-110m-en for speed).
 */
export const DEFAULT_ASR_ID = 'parakeet-tdt-0.6b-v3';

export const ASR_MODELS: AsrModel[] = [
  {
    id: 'parakeet-tdt-0.6b-v3',
    label: 'NVIDIA Parakeet TDT 0.6B v3 (25 European languages, int8)',
    kind: 'nemo_transducer',
    // v3 transcribes 25 European languages and detects the language itself; no Hindi or other Indic languages.
    languages: ['en', 'bg', 'hr', 'cs', 'da', 'nl', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it', 'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk'],
    featureDim: 128,
    hotwordsScore: 4.0,
    url: `${RELEASE}/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2`,
    size: 488251891,
    sha256: 'a2bc508667e1016024d4a335627c1f3d866a0b9e70a2279fed299b18e756e3d1',
    archiveRoot: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    files: [
      { name: 'encoder.int8.onnx', size: 653312901 },
      { name: 'decoder.int8.onnx', size: 11845274 },
      { name: 'joiner.int8.onnx', size: 6355277 },
      { name: 'tokens.txt', size: 93939 },
      { name: 'bpe.vocab', size: 117408 },
    ],
  },
  {
    id: 'parakeet-tdt-110m-en',
    label: 'NVIDIA Parakeet TDT 110M (English, int8) - fast option',
    kind: 'nemo_transducer',
    languages: ['en'],
    featureDim: 80,
    hotwordsScore: 3.0,
    url: `${RELEASE}/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2`,
    size: 108035095,
    sha256: 'f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b',
    archiveRoot: 'sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8',
    files: [
      { name: 'encoder.int8.onnx', size: 131113202 },
      { name: 'decoder.int8.onnx', size: 3955863 },
      { name: 'joiner.int8.onnx', size: 1411403 },
      { name: 'tokens.txt', size: 9953 },
    ],
  },
  // Alternatives measured by the bench; not used by the app unless DEFAULT_ASR_ID changes.
  {
    id: 'moonshine-base-en',
    label: 'Moonshine base v2 (English, quantized)',
    kind: 'moonshine_v2',
    languages: ['en'],
    featureDim: 80,
    url: `${RELEASE}/sherpa-onnx-moonshine-base-en-quantized-2026-02-27.tar.bz2`,
    size: 111266225,
    sha256: '43232c1d13013d37317163baec3135bd771a186a4356f28c889bab453bb0e891',
    archiveRoot: 'sherpa-onnx-moonshine-base-en-quantized-2026-02-27',
    files: [
      { name: 'encoder_model.ort', size: 31326816 },
      { name: 'decoder_model_merged.ort', size: 109424400 },
      { name: 'tokens.txt', size: 549350 },
    ],
  },
  {
    id: 'moonshine-tiny-en',
    label: 'Moonshine tiny v2 (English, quantized)',
    kind: 'moonshine_v2',
    languages: ['en'],
    featureDim: 80,
    url: `${RELEASE}/sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27.tar.bz2`,
    size: 29858559,
    sha256: '9ec31b342d8fa3240c3b81b8f82e1cf7e3ac467c93ca5a999b741d5887164f8d',
    archiveRoot: 'sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27',
    files: [
      { name: 'encoder_model.ort', size: 13281600 },
      { name: 'decoder_model_merged.ort', size: 30412256 },
      { name: 'tokens.txt', size: 549350 },
    ],
  },
];

export function asrModelById(id: string): AsrModel {
  const m = ASR_MODELS.find((x) => x.id === id);
  if (!m) throw new Error(`unknown speech model '${id}' (known: ${ASR_MODELS.map((x) => x.id).join(', ')})`);
  return m;
}

/**
 * Picks the recogniser for a settings language ('auto' or BCP-47). Only English models ship today,
 * so anything else falls back to English; `fallback` is true then so the caller can log it.
 */
export function asrModelForLanguage(language: string): { model: AsrModel; fallback: boolean } {
  const primary = (language || 'auto').toLowerCase().split(/[-_]/)[0];
  const override = process.env.GROOT_VOICE_MODEL;
  const model = asrModelById(override && ASR_MODELS.some((m) => m.id === override) ? override : DEFAULT_ASR_ID);
  return { model, fallback: primary !== 'auto' && !model.languages.includes(primary) };
}

/** True when the model supports setHints biasing (hotwords need a NeMo transducer + modified beam search). */
export function supportsHotwords(m: AsrModel): boolean {
  return m.kind === 'nemo_transducer' && !!m.hotwordsScore;
}

/** sherpa-onnx OfflineRecognizer config for an installed model. */
export function recognizerConfig(modelsDir: string, m: AsrModel, numThreads: number): Record<string, unknown> {
  const p = (f: string) => join(modelsDir, m.id, f);
  const common = { tokens: p('tokens.txt'), numThreads, provider: 'cpu', debug: 0 };
  if (m.kind === 'nemo_transducer') {
    const modelConfig = {
      ...common,
      modelType: 'nemo_transducer',
      transducer: { encoder: p('encoder.int8.onnx'), decoder: p('decoder.int8.onnx'), joiner: p('joiner.int8.onnx') },
      // Hotwords are given as plain words; the BPE vocab lets sherpa-onnx encode them into tokens.
      ...(supportsHotwords(m) ? { modelingUnit: 'bpe', bpeVocab: p('bpe.vocab') } : {}),
    };
    return {
      featConfig: { sampleRate: 16000, featureDim: m.featureDim },
      modelConfig,
      ...(supportsHotwords(m) ? { decodingMethod: 'modified_beam_search', maxActivePaths: 4, hotwordsScore: m.hotwordsScore } : {}),
    };
  }
  const modelConfig = { ...common, moonshine: { encoder: p('encoder_model.ort'), mergedDecoder: p('decoder_model_merged.ort') } };
  return { featConfig: { sampleRate: 16000, featureDim: m.featureDim }, modelConfig };
}

/**
 * Writes <model>/bpe.vocab when the release does not ship one (the 110M): every token from tokens.txt
 * with an equal score, which makes the hotword encoder do longest-match (as in sherpa-onnx's own
 * parakeet hotwords example). Idempotent and cheap.
 */
export function ensureBpeVocab(modelsDir: string, m: AsrModel): void {
  if (!supportsHotwords(m)) return;
  const out = join(modelsDir, m.id, 'bpe.vocab');
  if (existsSync(out)) return;
  const tokens = readFileSync(join(modelsDir, m.id, 'tokens.txt'), 'utf8');
  const vocab = tokens
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => `${l.split(' ')[0]}\t-1.0`)
    .join('\n');
  writeFileSync(out, vocab + '\n');
}

export function vadModelPath(modelsDir: string): string {
  return join(modelsDir, VAD_MODEL.id, VAD_MODEL.files[0].name);
}

/* ------------------------------------------------------------ install */

export interface DownloadProgress {
  /** 0..1 over all packages that need work. */
  progress: number;
  label: string;
}

export interface EnsureOptions {
  onProgress?: (p: DownloadProgress) => void;
  signal?: AbortSignal;
  /** fetch implementation; defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

const MARKER = '.complete.json';

/** True when the package is installed: marker present and every file has the expected size. Cheap (stat only). */
export function isInstalled(modelsDir: string, pkg: ModelPackage): boolean {
  const dir = join(modelsDir, pkg.id);
  if (!existsSync(join(dir, MARKER))) return false;
  for (const f of pkg.files) {
    try {
      if (statSync(join(dir, f.name)).size !== f.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Makes sure every package is installed; downloads only what is missing. */
export async function ensureModels(modelsDir: string, pkgs: ModelPackage[], opts: EnsureOptions = {}): Promise<void> {
  const todo = pkgs.filter((p) => !isInstalled(modelsDir, p));
  if (todo.length === 0) return;
  mkdirSync(join(modelsDir, '.downloads'), { recursive: true });
  // Weight: download bytes, plus a share for unpacking archives (bz2 is slow-ish).
  const unpackWeight = (p: ModelPackage) => (p.archiveRoot ? p.size * 0.25 : 0);
  const total = todo.reduce((a, p) => a + p.size + unpackWeight(p), 0);
  let doneBefore = 0;
  for (const pkg of todo) {
    const report = (bytes: number, label: string) =>
      opts.onProgress?.({ progress: Math.min(1, (doneBefore + bytes) / total), label });
    await installPackage(modelsDir, pkg, report, opts);
    doneBefore += pkg.size + unpackWeight(pkg);
    report(0, 'Speech model downloaded');
  }
}

async function installPackage(
  modelsDir: string,
  pkg: ModelPackage,
  report: (bytes: number, label: string) => void,
  opts: EnsureOptions,
): Promise<void> {
  const dl = join(modelsDir, '.downloads');
  const part = join(dl, `${pkg.id}.part`);
  const done = join(dl, `${pkg.id}.download`);
  const mb = (n: number) => (n / 1048576).toFixed(0);

  if (!(existsSync(done) && statSync(done).size === pkg.size)) {
    await downloadWithRetry(pkg, part, (got) => report(got, `Downloading speech model ${mb(got)} / ${mb(pkg.size)} MB`), opts);
    renameSync(part, done);
  }
  // Verify the whole download (also covers files completed by an earlier, interrupted run).
  report(pkg.size, 'Verifying speech model');
  const sha = await sha256File(done);
  if (sha !== pkg.sha256) {
    rmSync(done, { force: true });
    throw new Error(`speech model ${pkg.id} failed verification (sha256 ${sha.slice(0, 12)}...), it will be downloaded again next time`);
  }

  const dir = join(modelsDir, pkg.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (pkg.archiveRoot) {
    report(pkg.size, 'Unpacking speech model');
    const tmp = join(dl, `${pkg.id}.extract`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    const members = pkg.files.map((f) => `${pkg.archiveRoot}/${f.name}`);
    await run(tarExe(), ['-xjf', done, '-C', tmp, ...members]);
    for (const f of pkg.files) renameSync(join(tmp, pkg.archiveRoot, f.name), join(dir, f.name));
    rmSync(tmp, { recursive: true, force: true });
  } else {
    renameSync(done, join(dir, pkg.files[0].name));
  }
  for (const f of pkg.files) {
    const got = statSync(join(dir, f.name)).size;
    if (got !== f.size) throw new Error(`speech model file ${pkg.id}/${f.name} has ${got} bytes, expected ${f.size}`);
  }
  writeFileSync(join(dir, MARKER), JSON.stringify({ id: pkg.id, sha256: pkg.sha256, files: pkg.files, at: new Date().toISOString() }));
  rmSync(done, { force: true });
  opts.log?.(`installed ${pkg.id}`);
}

function tarExe(): string {
  // bsdtar ships with Windows 10 1803+ and reads .tar.bz2.
  if (process.platform === 'win32') return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return 'tar';
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 4 * 1048576 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${String(stderr || err.message).trim()}`));
      else resolve();
    });
  });
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path, { highWaterMark: 1 << 20 })
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

const MAX_ATTEMPTS = 6;
const STALL_MS = 30_000;

async function downloadWithRetry(pkg: ModelPackage, part: string, onBytes: (n: number) => void, opts: EnsureOptions): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) throw new Error('download cancelled');
    try {
      await downloadOnce(pkg, part, onBytes, opts);
      return;
    } catch (e) {
      lastErr = e;
      if (opts.signal?.aborted) throw new Error('download cancelled');
      opts.log?.(`download of ${pkg.id} failed (attempt ${attempt}/${MAX_ATTEMPTS}): ${(e as Error).message}`);
      if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, Math.min(15_000, 1000 * 2 ** (attempt - 1))));
    }
  }
  throw new Error(`could not download the speech model (${(lastErr as Error)?.message ?? 'unknown error'}). Check the internet connection and try again.`);
}

/** One HTTP attempt; resumes from an existing .part with a Range request. */
async function downloadOnce(pkg: ModelPackage, part: string, onBytes: (n: number) => void, opts: EnsureOptions): Promise<void> {
  let have = existsSync(part) ? statSync(part).size : 0;
  if (have > pkg.size) {
    rmSync(part, { force: true });
    have = 0;
  }
  if (have === pkg.size) return;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener('abort', onAbort);
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => ctrl.abort(), STALL_MS);
  };
  try {
    armStall();
    const f = opts.fetchImpl ?? fetch;
    const res = await f(pkg.url, { headers: have > 0 ? { Range: `bytes=${have}-` } : {}, signal: ctrl.signal, redirect: 'follow' });
    if (res.status === 200 && have > 0) have = 0; // server ignored Range: start over
    else if (res.status !== 200 && res.status !== 206) throw new Error(`HTTP ${res.status}`);
    if (!res.body) throw new Error('empty response');
    const out = createWriteStream(part, { flags: have > 0 ? 'a' : 'w' });
    const outDone = new Promise<void>((resolve, reject) => {
      out.on('finish', () => resolve());
      out.on('error', reject);
    });
    let got = have;
    let lastReport = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armStall();
        got += value.byteLength;
        if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
        const now = Date.now();
        if (now - lastReport > 100) {
          lastReport = now;
          onBytes(got);
        }
      }
    } finally {
      out.end();
      await outDone;
    }
    onBytes(got);
    if (got !== pkg.size) throw new Error(`connection ended at ${got} of ${pkg.size} bytes`);
  } finally {
    clearTimeout(stallTimer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** For scripts: reads the marker of an installed package (or null). */
export function installedInfo(modelsDir: string, pkg: ModelPackage): unknown {
  try {
    return JSON.parse(readFileSync(join(modelsDir, pkg.id, MARKER), 'utf8'));
  } catch {
    return null;
  }
}
