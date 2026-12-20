/**
 * Read-only detection of the `claude` and `codex` command-line tools for onboarding.
 *
 * Per CLI: locate the executable (`where`, against a PATH refreshed from the registry so a CLI installed after
 * Groot started is still found), read `--version`, then ask the CLI's own read-only status command:
 *   claude auth status --json   -> JSON; only the boolean `loggedIn` is read
 *   codex login status          -> exit 0 + "Logged in ..." / non-zero or "Not logged in"
 * Nothing here logs in, logs out, writes files, reads credential files or calls a model. Output of the status
 * commands is reduced to one of three states on the spot; account details (email, org) are never kept or logged.
 *
 * Dev override: GROOT_ONB_FAKE=claude:missing,codex:signedout (states: missing | signedout | ready).
 */
import { spawn } from 'node:child_process';
import { basename, dirname } from 'node:path';
import type { BackendId, Logger } from '../../shared/types';
import type { CliState, CliStatus, CliStatusMap } from '../../renderer/onboarding/channels';

export const CLI_TIMEOUT_MS = 5000;

export interface RunResult {
  /** Exit code; null when the process could not start or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** 'notfound' when the executable does not exist, 'timeout' when it was killed after the timeout. */
  error?: 'notfound' | 'timeout' | 'failed';
}

export type CommandRunner = (cmd: string, args: string[], opts: { timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<RunResult>;

export interface CliProbe {
  /** Runs a command. Injected in tests; defaults to a real child process with a timeout. */
  run?: CommandRunner;
  /** PATH to search. Defaults to the refreshed PATH (process + registry + common install folders). */
  path?: () => Promise<string>;
  log?: Logger;
  /** Per-CLI forced states (dev override). Defaults to GROOT_ONB_FAKE. */
  fake?: Partial<Record<BackendId, CliState>>;
}

const IS_WIN = process.platform === 'win32';

/* ------------------------------------------------------------------ process runner */

function quoteWin(a: string): string {
  return /[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a;
}

/** Kill a process and its children (a .cmd shim starts node under cmd.exe). */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (IS_WIN) {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined);
    } catch {
      /* already gone */
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Real runner: hidden window, no stdin, captured output (capped), hard timeout that kills the process tree. */
export const defaultRunner: CommandRunner = (cmd, args, opts) =>
  new Promise((resolve) => {
    const ext = cmd.toLowerCase().slice(-4);
    const viaCmd = IS_WIN && (ext === '.cmd' || ext === '.bat');
    let child: ReturnType<typeof spawn>;
    try {
      child = viaCmd
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${[cmd, ...args].map(quoteWin).join(' ')}"`], {
            env: opts.env,
            windowsHide: true,
            windowsVerbatimArguments: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(cmd, args, { env: opts.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve({ code: null, stdout: '', stderr: '', error: 'notfound' });
      return;
    }
    let out = '';
    let err = '';
    let done = false;
    const cap = 64 * 1024;
    child.stdout?.on('data', (d: Buffer) => {
      if (out.length < cap) out += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (err.length < cap) err += d.toString('utf8');
    });
    const finish = (r: RunResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish({ code: null, stdout: out, stderr: err, error: 'timeout' });
    }, opts.timeoutMs);
    child.on('error', (e: NodeJS.ErrnoException) => finish({ code: null, stdout: out, stderr: err, error: e.code === 'ENOENT' ? 'notfound' : 'failed' }));
    child.on('close', (code) => finish({ code, stdout: out, stderr: err }));
  });

/* ------------------------------------------------------------------ PATH */

function expandVars(s: string): string {
  return s.replace(/%([^%]+)%/g, (m, name: string) => process.env[name] ?? m);
}

async function regPath(run: CommandRunner, key: string): Promise<string[]> {
  const r = await run('reg', ['query', key, '/v', 'Path'], { timeoutMs: CLI_TIMEOUT_MS, env: process.env });
  if (r.code !== 0) return [];
  const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(r.stdout);
  return m ? expandVars(m[1].trim()).split(';') : [];
}

/**
 * The PATH a fresh terminal would get, merged with ours and with the folders the official installers use.
 * Electron keeps the PATH it was started with, so without this a CLI installed during onboarding stays
 * "Not installed" until Groot restarts.
 */
export async function refreshedPath(run: CommandRunner = defaultRunner): Promise<string> {
  const parts = [...(process.env.PATH ?? '').split(IS_WIN ? ';' : ':')];
  if (IS_WIN) {
    const [sys, user] = await Promise.all([
      regPath(run, 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
      regPath(run, 'HKCU\\Environment'),
    ]);
    parts.push(...sys, ...user);
    const home = process.env.USERPROFILE;
    const appData = process.env.APPDATA;
    const local = process.env.LOCALAPPDATA;
    if (home) parts.push(`${home}\\.local\\bin`);
    if (appData) parts.push(`${appData}\\npm`);
    if (local) parts.push(`${local}\\Microsoft\\WinGet\\Links`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts.map((x) => x.trim()).filter(Boolean)) {
    const k = IS_WIN ? p.toLowerCase().replace(/\\+$/, '') : p;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out.join(IS_WIN ? ';' : ':');
}

/** Environment for running the CLIs: refreshed PATH, and none of the variables a parent Claude Code session sets. */
export function cliEnv(path: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE)/i.test(k)) continue;
    if (/^path$/i.test(k)) continue;
    env[k] = v;
  }
  env.PATH = path;
  return env;
}

/** First runnable match from `where` (Windows prefers .exe, then .cmd/.bat; extensionless sh shims are skipped). */
export async function findExecutable(run: CommandRunner, name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const r = await run(IS_WIN ? 'where' : 'which', [name], { timeoutMs: CLI_TIMEOUT_MS, env });
  if (r.code !== 0 || r.error) return null;
  const lines = r.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!IS_WIN) return lines[0] ?? null;
  const rank = (p: string) => {
    const e = p.toLowerCase();
    if (e.endsWith('.exe')) return 0;
    if (e.endsWith('.cmd') || e.endsWith('.bat')) return 1;
    return 9;
  };
  const best = lines.filter((l) => rank(l) < 9).sort((a, b) => rank(a) - rank(b))[0];
  return best ?? null;
}

function parseVersion(text: string): string | undefined {
  return /\d+\.\d+\.\d+[\w.+-]*/.exec(text)?.[0];
}

/* ------------------------------------------------------------------ per-CLI sign-in */

const STATUS_ARGS: Record<BackendId, string[]> = {
  claude: ['auth', 'status', '--json'],
  codex: ['login', 'status'],
};

/** The CLI's own interactive login command (only ever run in a visible terminal the user drives). */
export const LOGIN_ARGS: Record<BackendId, string[]> = {
  claude: ['auth', 'login'],
  codex: ['login'],
};

/** Reduces status output to signed in / not. Reads nothing but the sign-in flag; the rest is discarded here. */
export function interpretStatus(id: BackendId, r: RunResult): { signedIn: boolean; note?: string } {
  if (r.error === 'timeout') return { signedIn: false, note: 'The sign-in check took too long.' };
  if (r.error) return { signedIn: false, note: 'The sign-in check could not run.' };
  if (id === 'claude') {
    const text = r.stdout.trim();
    const start = text.indexOf('{');
    if (start >= 0) {
      try {
        const j = JSON.parse(text.slice(start)) as { loggedIn?: unknown };
        if (typeof j.loggedIn === 'boolean') return { signedIn: j.loggedIn };
      } catch {
        /* fall through */
      }
    }
    return { signedIn: false, note: 'This version cannot report sign-in. Update Claude Code, then check again.' };
  }
  const text = `${r.stdout}\n${r.stderr}`;
  if (/not\s+logged\s+in|not\s+signed\s+in|logged\s+out/i.test(text)) return { signedIn: false };
  if (r.code === 0) return { signedIn: true };
  return { signedIn: false };
}

function fakeFromEnv(): Partial<Record<BackendId, CliState>> {
  const out: Partial<Record<BackendId, CliState>> = {};
  for (const part of (process.env.GROOT_ONB_FAKE ?? '').split(',')) {
    const [id, state] = part.split(':').map((x) => x?.trim().toLowerCase());
    if ((id === 'claude' || id === 'codex') && (state === 'missing' || state === 'signedout' || state === 'ready')) out[id] = state;
  }
  return out;
}

/** Locations found by the last check, for opening the sign-in terminal. */
const lastFound: Partial<Record<BackendId, string>> = {};

export async function checkCli(id: BackendId, probe: CliProbe = {}, pathStr?: string): Promise<CliStatus> {
  const fake = (probe.fake ?? fakeFromEnv())[id];
  if (fake) return { id, state: fake };
  const run = probe.run ?? defaultRunner;
  const t0 = Date.now();
  const path = pathStr ?? (await (probe.path ?? (() => refreshedPath(run)))());
  const env = cliEnv(path);
  const exe = await findExecutable(run, id, env);
  if (!exe) {
    delete lastFound[id];
    probe.log?.info(`onboarding: ${id} not installed (${Date.now() - t0} ms)`);
    return { id, state: 'missing' };
  }
  lastFound[id] = exe;
  const [ver, status] = await Promise.all([
    run(exe, ['--version'], { timeoutMs: CLI_TIMEOUT_MS, env }),
    run(exe, STATUS_ARGS[id], { timeoutMs: CLI_TIMEOUT_MS, env }),
  ]);
  if (ver.error === 'notfound' && status.error === 'notfound') {
    delete lastFound[id];
    return { id, state: 'missing' };
  }
  const version = parseVersion(`${ver.stdout} ${ver.stderr}`);
  const { signedIn, note } = interpretStatus(id, status);
  const state: CliState = signedIn ? 'ready' : 'signedout';
  probe.log?.info(`onboarding: ${id} ${state} v${version ?? '?'} (${Date.now() - t0} ms)${note ? ` - ${note}` : ''}`);
  return { id, state, version, note };
}

/** Both CLIs, in parallel, sharing one PATH lookup. */
export async function checkAll(probe: CliProbe = {}): Promise<CliStatusMap> {
  const run = probe.run ?? defaultRunner;
  const fake = probe.fake ?? fakeFromEnv();
  const needPath = !fake.claude || !fake.codex;
  const path = needPath ? await (probe.path ?? (() => refreshedPath(run)))() : '';
  const [claude, codex] = await Promise.all([checkCli('claude', { ...probe, fake }, path), checkCli('codex', { ...probe, fake }, path)]);
  if (needPath) adoptPath();
  return { claude, codex };
}

/**
 * When a CLI was found only through the refreshed PATH (installed after Groot started), add its folder to
 * this process's PATH so the backend, which starts the CLI by name, finds it too.
 */
function adoptPath(): void {
  const cur = process.env.PATH ?? '';
  const have = new Set(cur.split(IS_WIN ? ';' : ':').map((p) => p.trim().toLowerCase().replace(/\\+$/, '')));
  const add: string[] = [];
  for (const exe of Object.values(lastFound)) {
    if (!exe) continue;
    const dir = dirname(exe);
    if (!have.has(dir.toLowerCase().replace(/\\+$/, ''))) add.push(dir);
  }
  if (add.length) process.env.PATH = [cur, ...add].filter(Boolean).join(IS_WIN ? ';' : ':');
}

/**
 * Opens a new, visible terminal window that runs the CLI's own login command, so the user signs in there.
 * Groot never sees the credentials; it only re-checks the status afterwards.
 */
export async function openSignInTerminal(id: BackendId, log?: Logger): Promise<{ ok: boolean; reason?: string }> {
  const path = await refreshedPath();
  const env = cliEnv(path);
  const exe = lastFound[id] ?? (await findExecutable(defaultRunner, id, env));
  if (!exe) return { ok: false, reason: 'Install it first, then check again.' };
  if (!IS_WIN) return { ok: false, reason: `Open a terminal and run: ${basename(exe)} ${LOGIN_ARGS[id].join(' ')}` };
  const title = id === 'claude' ? 'Sign in to Claude' : 'Sign in to Codex';
  const inner = [exe, ...LOGIN_ARGS[id]].map(quoteWin).join(' ');
  // start "<title>" cmd.exe /k ""<exe>" <args>"   -> a new console window that stays open after login
  const line = `/d /c start "${title}" cmd.exe /k "${inner}"`;
  return new Promise((resolve) => {
    try {
      const child = spawn(process.env.ComSpec || 'cmd.exe', [line], {
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
        cwd: process.env.USERPROFILE || undefined,
      });
      child.on('error', () => resolve({ ok: false, reason: 'Could not open a terminal window.' }));
      child.on('spawn', () => {
        child.unref();
        log?.info(`onboarding: opened sign-in terminal for ${id}`);
        resolve({ ok: true });
      });
    } catch {
      resolve({ ok: false, reason: 'Could not open a terminal window.' });
    }
  });
}
