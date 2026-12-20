/**
 * Groot voice engine: local, offline speech-to-text with neural endpointing.
 *
 *   capture window (hidden renderer)      voice utility process                 main (this file)
 *   getUserMedia -> AudioWorklet  --MessagePort-->  Silero VAD + Parakeet TDT  --parentPort-->  VoiceEvents
 *   16 kHz Float32, 32 ms frames                    (sherpa-onnx native addon)
 *
 * Nothing heavy happens until prepare(): it downloads the models on first run (<userData>/models,
 * ~104 MB), starts the utility process and keeps the recogniser warm for the engine's lifetime.
 * startListening()/stopListening() only open/close the microphone.
 */
import { MessageChannelMain, net, systemPreferences, utilityProcess, type UtilityProcess } from 'electron';
import { join } from 'node:path';
import type { CreateVoiceEngine, Logger, VoiceEngine, VoiceEvent } from '../../shared/types';
import { CaptureWindow } from './capture-window';
import { DECODE_THREADS } from './constants';
import { asrModelForLanguage, ensureBpeVocab, ensureModels, isInstalled, recognizerConfig, supportsHotwords, VAD_MODEL, vadModelPath, type AsrModel } from './models';
import type { FromCapture, FromWorker, ToWorker } from './protocol';

const OPEN_TIMEOUT_MS = 8000;
const CLOSE_TIMEOUT_MS = 1500;
const MAX_RESTARTS_PER_MIN = 3;

class LocalVoiceEngine implements VoiceEngine {
  private readonly listeners = new Set<(e: VoiceEvent) => void>();
  private readonly modelsDir: string;
  private readonly model: AsrModel;
  private readonly distDir: string;
  private prepared: Promise<void> | null = null;
  private worker: UtilityProcess | null = null;
  private workerReady: Promise<void> | null = null;
  private capture: CaptureWindow | null = null;
  private wantListening = false;
  private _listening = false;
  private disposed = false;
  private restarts: number[] = [];
  private openWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private closeWaiter: (() => void) | null = null;
  private lastCaptureError = '';
  private hints: string[] = [];

  constructor(private readonly opts: { userDataDir: string; language: string; log?: Logger }) {
    this.modelsDir = join(opts.userDataDir, 'models');
    const pick = asrModelForLanguage(opts.language);
    this.model = pick.model;
    if (pick.fallback) opts.log?.warn(`voice: language '${opts.language}' is not supported yet; using English`);
    // dist/main.js is the bundle this code lives in; workers/, preload/ and renderer/ sit next to it.
    this.distDir = __dirname;
  }

  /**
   * True from startListening() until stopListening() (or a fatal mic/permission error), including
   * while the microphone is still opening or waiting for a device to be plugged in. Callers that
   * guard stopListening() with `listening` therefore always release the device.
   */
  get listening(): boolean {
    return this.wantListening;
  }

  on(listener: (e: VoiceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(e: VoiceEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (err) {
        this.opts.log?.error('voice: listener threw', err);
      }
    }
  }

  /* --------------------------------------------------------------- prepare */

  prepare(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('voice engine disposed'));
    if (!this.prepared) {
      this.prepared = this.doPrepare().catch((e: Error) => {
        this.prepared = null; // a later call retries (e.g. once the network is back)
        this.emit({ event: 'error', message: e.message });
        throw e;
      });
    }
    return this.prepared;
  }

  private async doPrepare(): Promise<void> {
    const t0 = Date.now();
    const log = this.opts.log;
    const pkgs = [VAD_MODEL, this.model];
    const needDownload = pkgs.some((p) => !isInstalled(this.modelsDir, p));
    // The capture window does not need the models: bring it up in parallel.
    const windowReady = this.ensureCapture();
    if (needDownload) {
      log?.info(`voice: downloading speech models to ${this.modelsDir}`);
      this.emit({ event: 'loading', progress: 0, label: 'Downloading speech model' });
      let lastEmit = 0;
      await ensureModels(this.modelsDir, pkgs, {
        // Chromium's network stack: honours the system proxy configuration.
        fetchImpl: net.fetch as unknown as typeof fetch,
        onProgress: ({ progress, label }) => {
          const now = Date.now();
          if (now - lastEmit < 100) return;
          lastEmit = now;
          this.emit({ event: 'loading', progress: Math.round(progress * 900) / 1000, label });
        },
        log: (m) => log?.info(`voice: ${m}`),
      });
    }
    this.emit({ event: 'loading', progress: needDownload ? 0.92 : 0.5, label: 'Loading speech model' });
    ensureBpeVocab(this.modelsDir, this.model);
    await Promise.all([this.ensureWorker(), windowReady]);
    this.connectAudio();
    log?.info(`voice: ready in ${Date.now() - t0} ms (model ${this.model.id})`);
    this.emit({ event: 'loading', progress: 1, label: 'Speech model ready' });
    this.emit({ event: 'ready' });
  }

  private ensureWorker(): Promise<void> {
    if (this.workerReady) return this.workerReady;
    const log = this.opts.log;
    const child = utilityProcess.fork(join(this.distDir, 'workers', 'voice.worker.js'), [], {
      serviceName: 'Groot Voice',
      stdio: 'pipe',
    });
    this.worker = child;
    child.stdout?.on('data', (d: Buffer) => log?.debug(`voice-worker: ${String(d).trim()}`));
    child.stderr?.on('data', (d: Buffer) => log?.warn(`voice-worker: ${String(d).trim()}`));
    this.workerReady = new Promise<void>((resolve, reject) => {
      let settled = false;
      child.on('message', (m: FromWorker) => {
        if (m.type === 'ready') {
          settled = true;
          log?.info(`voice: recogniser loaded in ${m.loadMs} ms (sherpa-onnx ${m.sherpaVersion})`);
          resolve();
        } else if (m.type === 'fatal') {
          log?.error('voice: worker failed', m.message);
          if (!settled) {
            settled = true;
            reject(new Error(`Speech recogniser failed to start: ${m.message}`));
          } else this.emit({ event: 'error', message: `Speech recogniser error: ${m.message}` });
        } else this.onWorkerMessage(m);
      });
      child.once('exit', (code) => {
        if (this.worker === child) {
          this.worker = null;
          this.workerReady = null;
        }
        if (!settled) {
          settled = true;
          reject(new Error(`Speech recogniser process exited during start (code ${code})`));
          return;
        }
        if (!this.disposed) this.onWorkerCrash(code);
      });
    });
    child.postMessage({
      type: 'init',
      vadModel: vadModelPath(this.modelsDir),
      recognizer: recognizerConfig(this.modelsDir, this.model, DECODE_THREADS),
      hotwords: supportsHotwords(this.model),
    } satisfies ToWorker);
    if (this.hints.length) child.postMessage({ type: 'hints', phrases: this.hints } satisfies ToWorker);
    return this.workerReady;
  }

  private onWorkerCrash(code: number | null): void {
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < 60_000);
    this.opts.log?.error(`voice: recogniser process exited (code ${code})`);
    if (this.restarts.length >= MAX_RESTARTS_PER_MIN) {
      this._listening = false;
      this.wantListening = false;
      this.prepared = null;
      this.capture?.send({ type: 'stop' });
      this.emit({ event: 'error', message: 'The speech recogniser keeps crashing; voice input is off.' });
      return;
    }
    this.restarts.push(now);
    this.ensureWorker()
      .then(() => {
        this.connectAudio();
        if (this.wantListening) this.worker?.postMessage({ type: 'start' } satisfies ToWorker);
      })
      .catch((e: Error) => this.emit({ event: 'error', message: e.message }));
  }

  private onWorkerMessage(m: FromWorker): void {
    if (m.type === 'event') {
      // Events that arrive after stopListening (e.g. a decode finishing) are dropped, except the
      // discard that closes an utterance the listener already saw start.
      if (!this._listening && m.e.event !== 'discard' && m.e.event !== 'error') return;
      if (m.e.event === 'final') this.opts.log?.info(`voice: final "${m.e.text}" (${m.e.ms} ms after speech end)`);
      this.emit(m.e);
    } else if (m.type === 'debug') {
      const d = m.d;
      if (d.kind === 'hint') this.opts.log?.info(`voice: hint "${d.from}" -> "${d.to}" in "${d.text}"`);
      else if (d.kind === 'stream') {
        // One compact line per utterance.
        this.opts.log?.debug(
          `voice: utterance partials=${d.partials} decode p50=${d.decodeP50}ms max=${d.decodeMax}ms frozen=${d.committedChars}/${d.finalChars} chars`,
        );
      } else if (d.kind === 'final' || d.kind === 'discard' || d.kind === 'endpoint') this.opts.log?.debug('voice: pipeline', d);
      // per-partial / per-commit events are bench-only (too chatty for the app log)
    }
  }

  private ensureCapture(): Promise<void> {
    if (!this.capture) {
      this.capture = new CaptureWindow(
        this.distDir,
        (s) => this.onCaptureStatus(s),
        () => {
          // A (re)loaded capture page: give it a fresh audio channel and resume listening if wanted.
          if (this.worker) this.connectAudio();
          if (this.wantListening) this.capture?.send({ type: 'start' });
        },
        this.opts.log,
      );
    }
    return this.capture.ensure();
  }

  /** A new MessageChannel: one end to the utility process, the other to the capture page. */
  private connectAudio(): void {
    if (!this.worker || !this.capture) return;
    const { port1, port2 } = new MessageChannelMain();
    this.worker.postMessage({ type: 'audioPort' } satisfies ToWorker, [port1]);
    this.capture.sendPort(port2);
  }

  private onCaptureStatus(s: FromCapture): void {
    const log = this.opts.log;
    switch (s.type) {
      case 'opened':
        log?.info(`voice: microphone open: ${s.label} (device ${s.sampleRate} Hz -> ${s.contextRate} Hz)`);
        this.lastCaptureError = '';
        if (this.wantListening) this._listening = true;
        this.openWaiter?.resolve();
        this.openWaiter = null;
        break;
      case 'closed':
        this.closeWaiter?.();
        this.closeWaiter = null;
        break;
      case 'error': {
        log?.warn(`voice: microphone error ${s.name}: ${s.message}`);
        const msg = micErrorMessage(s.name, s.message);
        if (this.openWaiter) {
          this.openWaiter.reject(new Error(msg));
          this.openWaiter = null;
        } else if (msg !== this.lastCaptureError) {
          this.emit({ event: 'error', message: msg });
        }
        this.lastCaptureError = msg;
        break;
      }
      case 'lost':
        log?.warn(`voice: microphone lost (${s.reason}); reopening`);
        this.worker?.postMessage({ type: 'start' } satisfies ToWorker); // drops the half utterance (emits discard)
        break;
      case 'log':
        log?.debug(`voice-capture: ${s.msg}`);
        break;
    }
  }

  /**
   * Words the user is likely to say now (their vocabulary, app and window names, on-screen labels).
   * They bias recognition (sherpa-onnx hotwords) and drive a conservative sounds-alike correction.
   * Cheap; the latest list replaces the previous one and survives recogniser restarts.
   */
  setHints(phrases: string[]): void {
    this.hints = Array.isArray(phrases) ? phrases.filter((p) => typeof p === 'string').slice(0, 300) : [];
    this.worker?.postMessage({ type: 'hints', phrases: this.hints } satisfies ToWorker);
  }

  /* ------------------------------------------------------------- listening */

  /**
   * Opens the microphone. Never rejects for device/permission problems: those are reported as an
   * 'error' event and `listening` stays false (the capture window keeps retrying while listening
   * is wanted, e.g. until a microphone is plugged in).
   */
  async startListening(): Promise<void> {
    if (this.disposed) throw new Error('voice engine disposed');
    this.wantListening = true;
    if (this._listening) return;
    try {
      await this.prepare();
    } catch {
      this.wantListening = false;
      return; // prepare() already emitted the error
    }
    if (!this.wantListening || this._listening) return; // stopped meanwhile, or opened by a concurrent call
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const access = systemPreferences.getMediaAccessStatus('microphone');
      if (access === 'denied' || access === 'restricted') {
        this.wantListening = false;
        this.emit({ event: 'error', message: micErrorMessage('NotAllowedError', 'blocked by the operating system') });
        return;
      }
    }
    this.worker?.postMessage({ type: 'start' } satisfies ToWorker);
    const opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.openWaiter?.resolve === done) {
          this.openWaiter = null;
          reject(new Error('The microphone did not open in time.'));
        }
      }, OPEN_TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.openWaiter = {
        resolve: done,
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
    });
    this.capture?.send({ type: 'start' });
    try {
      await opened;
    } catch (e) {
      if ((e as Error).message !== 'stopped') this.emit({ event: 'error', message: (e as Error).message });
    }
  }

  async stopListening(): Promise<void> {
    this.wantListening = false;
    const was = this._listening;
    this._listening = false;
    this.openWaiter?.reject(new Error('stopped'));
    this.openWaiter = null;
    this.worker?.postMessage({ type: 'stop' } satisfies ToWorker);
    if (!this.capture) return;
    const closed = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      this.closeWaiter = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.capture.send({ type: 'stop' });
    if (was) await closed;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    await this.stopListening().catch(() => undefined);
    this.disposed = true;
    this.capture?.dispose();
    this.capture = null;
    const w = this.worker;
    this.worker = null;
    this.workerReady = null;
    w?.kill();
    this.listeners.clear();
  }
}

function micErrorMessage(name: string, message: string): string {
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
    case 'PermissionDeniedError':
      return 'Microphone access is blocked. In Windows Settings > Privacy & security > Microphone, turn on "Let desktop apps access your microphone".';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return 'No microphone found. Plug one in and Groot will start listening automatically.';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'The microphone could not be opened (it may be in use by another app or disabled in Windows).';
    default:
      return `Microphone error: ${message || name}`;
  }
}

export const createVoiceEngine: CreateVoiceEngine = (opts) => new LocalVoiceEngine(opts);
