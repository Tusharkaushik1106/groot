// Typed client for the native helper (build/groot-helper.exe): JSON lines over stdio.
//
// Wire protocol (one JSON object per line, UTF-8):
//   request  {"id":1,"op":"snapshot","image":{...},"tree":{...}}
//   reply    {"id":1,"ok":true,"result":...} | {"id":1,"ok":false,"error":"...","code":"..."}
//   event    {"event":"userInput","kind":"mouse","at":...} (HelperEvent, minus 'exit' which the client emits)
// Ops: ping, snapshot, act {steps}, cancel, waitStable, listApps, windows, speak {text,rate},
//      stopSpeaking, watch {armed}, quit (+ diagnostics: debugTree, benchCapture).
import { spawn, type ChildProcess } from 'node:child_process';
import type {
  AppEntry,
  CreateHelperClient,
  HelperClient,
  HelperEvent,
  InputStep,
  Logger,
  Snapshot,
  SnapshotRequest,
  StepResult,
  WaitStableRequest,
  WaitStableResult,
} from '../../shared/types';

type StepCode = NonNullable<StepResult['code']>;

export class HelperError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'HelperError';
  }
}

interface Pending {
  op: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const RESTART_DELAYS_MS = [200, 500, 1000, 2000, 5000, 10000];
const HEALTHY_UPTIME_MS = 30000;
const STEP_CODES = new Set<string>(['stale_element', 'not_found', 'elevated', 'blocked', 'timeout', 'invalid', 'failed']);

/** Client-side timeout per op, slightly longer than the helper's own watchdog. */
function timeoutFor(op: string, params: Record<string, unknown>): number {
  switch (op) {
    case 'ping':
      return 5000;
    case 'snapshot': {
      const tree = params.tree as { timeoutMs?: number } | false | undefined;
      return 9000 + (tree ? tree.timeoutMs ?? 1500 : 0);
    }
    case 'waitStable':
      return ((params.timeoutMs as number) ?? 3000) + 4000;
    case 'act': {
      let total = 4000;
      for (const s of (params.steps as InputStep[]) ?? []) {
        if (s.t === 'type') total += s.text.length * ((s.perCharMs ?? 0) + 1) + 5000;
        else if (s.t === 'wait') total += s.ms + 1000;
        else if (s.t === 'drag') total += (s.ms ?? 300) + 3000;
        else if (s.t === 'launch') total += 10000;
        else total += 7000;
      }
      return total;
    }
    case 'listApps':
      return 35000;
    default:
      return 10000;
  }
}

class Client implements HelperClient {
  private proc: ChildProcess | null = null;
  private ready = false;
  private starting: Promise<void> | null = null;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(e: HelperEvent) => void>();
  private nextId = 1;
  private buf = '';
  private disposed = false;
  private armed = false;
  private restartAttempt = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private spawnedAt = 0;
  private healthCheck: Promise<void> | null = null;

  constructor(
    private readonly exePath: string,
    private readonly log?: Logger,
  ) {}

  // ------------------------------------------------------------------ lifecycle

  start(): Promise<void> {
    if (this.disposed) return Promise.reject(new HelperError('helper client disposed', 'failed'));
    if (this.ready && this.proc) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.spawnAndPing().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private async spawnAndPing(): Promise<void> {
    const t0 = Date.now();
    // Windows of our own (Electron main) process are Groot's UI: the helper never treats them as
    // the target window and refocuses the real target before keyboard input.
    const proc = spawn(this.exePath, ['--ignore-pid', String(process.pid)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.buf = '';
    this.spawnedAt = t0;
    const spawnFailed = new Promise<never>((_, reject) => {
      proc.once('error', (err) => reject(new HelperError(`could not start helper: ${err.message}`, 'failed')));
    });
    spawnFailed.catch(() => {}); // surfaced through the race below
    proc.on('error', (err) => this.log?.error('helper process error', { message: err.message }));
    proc.on('exit', (code, signal) => this.onExit(proc, code, signal));
    proc.stdin?.on('error', (err) => this.log?.warn('helper stdin error', { message: err.message }));
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => this.onStdout(chunk));
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => this.onStderr(chunk));

    await Promise.race([this.send('ping', {}), spawnFailed]);
    if (this.proc !== proc) throw new HelperError('helper exited during start', 'failed');
    this.ready = true;
    this.log?.info('helper ready', { ms: Date.now() - t0, pid: proc.pid });
    if (this.armed) await this.send('watch', { armed: true }).catch(() => {});
  }

  private onExit(proc: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.proc !== proc) return;
    this.proc = null;
    this.ready = false;
    const err = new HelperError(`helper exited (code ${code ?? signal})`, 'failed');
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
    this.emit({ event: 'exit', code });
    if (this.disposed) return;
    this.log?.warn('helper exited unexpectedly', { code, signal });
    if (Date.now() - this.spawnedAt > HEALTHY_UPTIME_MS) this.restartAttempt = 0;
    const delay = RESTART_DELAYS_MS[Math.min(this.restartAttempt, RESTART_DELAYS_MS.length - 1)];
    this.restartAttempt++;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.disposed || this.proc) return;
      this.start().catch((e: Error) => this.log?.error('helper restart failed', { message: e.message }));
    }, delay);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const proc = this.proc;
    if (!proc) return;
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    try {
      proc.stdin?.end(); // the helper exits when stdin closes (and releases any keys it holds)
    } catch {
      /* ignore */
    }
    const timer = setTimeout(() => proc.kill(), 2000);
    await exited;
    clearTimeout(timer);
  }

  // ------------------------------------------------------------------ transport

  private onStdout(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (line.trim()) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let msg: { id?: number; ok?: boolean; result?: unknown; error?: string; code?: string; event?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      this.log?.warn('helper wrote a non-JSON line', { line: line.slice(0, 200) });
      return;
    }
    if (msg.event) {
      this.emit(msg as HelperEvent);
      return;
    }
    if (typeof msg.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (!p) return; // late reply after a client-side timeout
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new HelperError(msg.error ?? 'helper error', msg.code ?? 'failed'));
  }

  private onStderr(chunk: string): void {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (/watchdog|abandoned|crashed|unhandled/i.test(line)) this.log?.warn(`[helper] ${line}`);
      else this.log?.debug(`[helper] ${line}`);
    }
  }

  private emit(e: HelperEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (err) {
        this.log?.error('helper event listener threw', { message: (err as Error).message });
      }
    }
  }

  /** Sends one request on the current process (no auto-start). */
  private send<T>(op: string, params: Record<string, unknown>, timeoutMs = timeoutFor(op, params)): Promise<T> {
    const proc = this.proc;
    const stdin = proc?.stdin;
    if (!proc || !stdin || stdin.destroyed) return Promise.reject(new HelperError('helper is not running', 'failed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new HelperError(`helper op '${op}' timed out after ${timeoutMs} ms`, 'timeout'));
        this.checkHealth();
      }, timeoutMs);
      this.pending.set(id, { op, resolve: resolve as (v: unknown) => void, reject, timer });
      stdin.write(JSON.stringify({ id, op, ...params }) + '\n', (err) => {
        if (!err) return;
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        reject(new HelperError(`write to helper failed: ${err.message}`, 'failed'));
      });
    });
  }

  /** Starts the helper if needed, then sends. */
  private async call<T>(op: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.start();
    return this.send<T>(op, params);
  }

  /** After a timeout: if the helper no longer answers pings, kill it (the exit handler restarts it). */
  private checkHealth(): void {
    if (this.healthCheck || !this.proc || this.disposed) return;
    const proc = this.proc;
    this.healthCheck = this.send('ping', {}, 2500)
      .then(() => undefined)
      .catch(() => {
        if (this.proc === proc) {
          this.log?.warn('helper unresponsive; restarting it');
          proc.kill();
        }
      })
      .finally(() => {
        this.healthCheck = null;
      });
  }

  // ------------------------------------------------------------------ API

  snapshot(req: SnapshotRequest): Promise<Snapshot> {
    return this.call<Snapshot>('snapshot', {
      image: req.image ? req.image : undefined,
      tree: req.tree ? req.tree : undefined,
    });
  }

  async act(steps: InputStep[], opts?: { signal?: AbortSignal }): Promise<StepResult[]> {
    const signal = opts?.signal;
    const results: StepResult[] = [];
    if (signal?.aborted) return results;
    const onAbort = () => {
      // Interrupt a long step in progress (typing stops between chunks).
      if (this.ready) this.send('cancel', {}).catch(() => {});
    };
    signal?.addEventListener('abort', onAbort);
    try {
      // One request per step: an abort takes effect before the very next step.
      for (const step of steps) {
        if (signal?.aborted) break;
        const t0 = Date.now();
        let r: StepResult;
        if (step.t === 'wait') {
          r = await abortableWait(step.ms, signal);
        } else {
          try {
            const res = await this.call<StepResult[]>('act', { steps: [step] });
            r = res[0] ?? { ok: false, code: 'failed', error: 'helper returned no result', ms: Date.now() - t0 };
          } catch (e) {
            const err = e as HelperError;
            const code = (STEP_CODES.has(err.code) ? err.code : 'failed') as StepCode;
            r = { ok: false, code, error: err.message, ms: Date.now() - t0 };
          }
        }
        results.push(r);
        if (!r.ok) break;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return results;
  }

  waitStable(req: WaitStableRequest): Promise<WaitStableResult> {
    return this.call<WaitStableResult>('waitStable', { ...req });
  }

  listApps(): Promise<AppEntry[]> {
    return this.call<AppEntry[]>('listApps');
  }

  async speak(text: string, opts?: { rate?: number }): Promise<void> {
    await this.call('speak', { text, rate: opts?.rate });
  }

  async stopSpeaking(): Promise<void> {
    if (!this.ready) return;
    await this.call('stopSpeaking');
  }

  async setUserInputWatch(armed: boolean): Promise<void> {
    this.armed = armed;
    if (!armed && !this.ready) return; // nothing to disarm; a restart re-applies the state
    await this.call('watch', { armed });
  }

  on(listener: (e: HelperEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

function abortableWait(ms: number, signal?: AbortSignal): Promise<StepResult> {
  const t0 = Date.now();
  return new Promise<StepResult>((resolve) => {
    const done = (aborted: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const spent = Date.now() - t0;
      resolve(aborted ? { ok: false, code: 'blocked', error: 'aborted', ms: spent } : { ok: true, detail: `waited ${ms} ms`, ms: spent });
    };
    const onAbort = () => done(true);
    const timer = setTimeout(() => done(false), Math.max(0, ms));
    signal?.addEventListener('abort', onAbort);
  });
}

export const createHelperClient: CreateHelperClient = ({ exePath, log }) => new Client(exePath, log);
