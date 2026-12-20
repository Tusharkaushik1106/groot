// Shared plumbing for the CLI-backed model backends: locating executables,
// spawning without a shell, line-delimited JSON over stdio, and making sure no
// child process outlives Groot.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Logger } from '../../shared/types';

export const noopLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** A spawnable program: never a .cmd/.ps1 shim, so no cmd.exe is ever involved. */
export interface Launch {
  command: string;
  /** Arguments that go before the caller's own (e.g. the script path when running a JS entry with node). */
  prefixArgs: string[];
  /** Extra environment for this launch (e.g. ELECTRON_RUN_AS_NODE). */
  env?: Record<string, string>;
}

export function isFile(p: string | undefined | null): p is string {
  if (!p) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Finds `name` (e.g. "claude.exe") on PATH. */
export function whichOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir.replace(/^"|"$/g, ''), name);
    if (isFile(p)) return p;
  }
  return null;
}

/** Lists sub-directories of `dir` whose names start with `prefix` (no glob library needed). */
export function subdirsWithPrefix(dir: string, prefix: string): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => n.toLowerCase().startsWith(prefix.toLowerCase()))
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/**
 * How to run a JavaScript CLI entry without a shell: a real node.exe from PATH if there is
 * one, otherwise this process's own executable (Electron) in node mode.
 */
export function nodeLaunch(script: string): Launch {
  const node = whichOnPath('node.exe');
  if (node) return { command: node, prefixArgs: [script] };
  return { command: process.execPath, prefixArgs: [script], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

/** An empty directory dedicated to one backend, under the OS temp dir. */
export function backendDir(...parts: string[]): string {
  const dir = join(tmpdir(), 'groot-backends', ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/* ------------------------------------------------------------------------- */
/* Child process lifetime                                                      */
/* ------------------------------------------------------------------------- */

const live = new Set<ChildProcessWithoutNullStreams>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Synchronous: 'exit' handlers cannot await. taskkill /T also takes grandchildren.
  process.once('exit', () => {
    for (const p of live) killTreeSync(p);
  });
}

function killTreeSync(p: ChildProcessWithoutNullStreams): void {
  if (p.exitCode !== null || p.signalCode !== null || !p.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
    } catch {
      /* ignore */
    }
  }
  try {
    p.kill();
  } catch {
    /* ignore */
  }
}

export interface SpawnedChild {
  proc: ChildProcessWithoutNullStreams;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** Spawns a long-lived stdio child (no shell, hidden window) and tracks it so it dies with us. */
export function spawnChild(launch: Launch, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): SpawnedChild {
  installExitHook();
  const proc = spawn(launch.command, [...launch.prefixArgs, ...args], {
    cwd: opts.cwd,
    env: { ...opts.env, ...(launch.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  live.add(proc);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    let done = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done) return;
      done = true;
      live.delete(proc);
      resolve({ code, signal });
    };
    proc.once('exit', finish);
    proc.once('error', () => finish(null, null));
  });
  // Writes to a dead child raise EPIPE asynchronously; the exit handler reports the failure.
  proc.stdin.on('error', () => {});
  return { proc, exited };
}

/**
 * Ends a child: closes stdin (both CLIs exit on EOF), then kills the whole tree if it is
 * still alive after `graceMs`. Resolves once the process is gone.
 */
export async function stopChild(child: SpawnedChild, graceMs = 400): Promise<void> {
  const { proc } = child;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.stdin.end();
  } catch {
    /* ignore */
  }
  const timedOut = await Promise.race([
    child.exited.then(() => false),
    new Promise<boolean>((r) => setTimeout(() => r(true), graceMs)),
  ]);
  if (!timedOut) return;
  if (process.platform === 'win32' && proc.pid) {
    await new Promise<void>((resolve) => {
      const k = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      k.once('exit', () => resolve());
      k.once('error', () => resolve());
    });
  }
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  await Promise.race([child.exited, new Promise((r) => setTimeout(r, 2000))]);
}

/** Calls `onMessage` for every JSON line on stdout; stderr lines go to the logger at debug level. */
export function wireJsonLines(
  child: SpawnedChild,
  tag: string,
  log: Logger,
  onMessage: (msg: any) => void,
): void {
  const out = createInterface({ input: child.proc.stdout, crlfDelay: Infinity });
  out.on('line', (line) => {
    if (!line.trim()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      log.debug(`${tag} stdout (non-JSON): ${line.slice(0, 500)}`);
      return;
    }
    try {
      onMessage(msg);
    } catch (err) {
      log.error(`${tag} message handler threw`, err);
    }
  });
  const errLines = createInterface({ input: child.proc.stderr, crlfDelay: Infinity });
  errLines.on('line', (line) => {
    if (line.trim()) log.debug(`${tag} stderr: ${line.slice(0, 1000)}`);
  });
}

/** Writes one JSON line to the child's stdin. Returns false when the child is gone. */
export function writeJson(child: SpawnedChild | null, msg: unknown): boolean {
  if (!child) return false;
  const { proc } = child;
  if (proc.exitCode !== null || proc.signalCode !== null || proc.stdin.destroyed || !proc.stdin.writable) return false;
  proc.stdin.write(JSON.stringify(msg) + '\n');
  return true;
}

export function isAlive(child: SpawnedChild | null): child is SpawnedChild {
  return !!child && child.proc.exitCode === null && child.proc.signalCode === null;
}

/** Runs a short-lived command and returns its stdout (no shell). Never throws. */
export function runQuick(
  launch: Launch,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r: { code: number | null; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, stdout, stderr });
    };
    let p: ReturnType<typeof spawn>;
    try {
      p = spawn(launch.command, [...launch.prefixArgs, ...args], {
        cwd: opts.cwd ?? dirname(launch.command),
        env: { ...(opts.env ?? process.env), ...(launch.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (err) {
      resolve({ code: null, stdout, stderr, error: String(err) });
      return;
    }
    const timer = setTimeout(() => {
      try {
        p.kill();
      } catch {
        /* ignore */
      }
      finish({ code: null, error: 'timeout' });
    }, opts.timeoutMs ?? 8000);
    p.stdout?.on('data', (d) => (stdout += d));
    p.stderr?.on('data', (d) => (stderr += d));
    p.once('error', (err) => finish({ code: null, error: String(err) }));
    p.once('exit', (code) => finish({ code }));
  });
}

export function existsDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A promise plus its resolver, for request/response bookkeeping. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
export function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
