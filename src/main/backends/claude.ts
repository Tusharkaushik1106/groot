// ModelBackend over the Claude Code CLI, driven as one persistent child process in
// stream-json mode (one JSON user message per stdin line, streamed events on stdout).
//
// Verified against claude 2.1.334 on this machine:
//   - `{"type":"control_request","request_id":..,"request":{"subtype":"initialize"}}` answers in
//     ~0.6 s with no model call (models catalogue + account) -> our "process is ready" signal.
//   - `{"subtype":"interrupt"}` control request ends the running turn in ~20 ms with a
//     `result` of subtype error_during_execution; the conversation (including the partial
//     reply) stays usable. Harmless when idle.
//   - `{"subtype":"rewind_conversation","target_message_uuid":<first user uuid>,
//     "last_seen_user_message_uuid":<last user uuid>}` empties the conversation in ~5 ms in the
//     same process -> reset() needs no respawn. User messages carry our own `uuid`.
//   - Image content blocks (base64) are seen by the model; ~1.4 k input tokens per 1280x800 JPEG.
import { randomUUID, createHash } from 'node:crypto';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BackendAvailability,
  BackendOpenOptions,
  Logger,
  ModelBackend,
  ModelChoice,
  SpeedTier,
  TurnInput,
  TurnResult,
} from '../../shared/types';
import {
  backendDir,
  deferred,
  delay,
  isAlive,
  isFile,
  noopLogger,
  nodeLaunch,
  runQuick,
  spawnChild,
  stopChild,
  subdirsWithPrefix,
  whichOnPath,
  wireJsonLines,
  writeJson,
  type Deferred,
  type Launch,
  type SpawnedChild,
} from './common';

const TIER_ALIAS: Record<SpeedTier, string> = { fastest: 'haiku', balanced: 'sonnet', smartest: 'opus' };
const TIER_LABEL: Record<SpeedTier, string> = { fastest: 'Haiku', balanced: 'Sonnet', smartest: 'Opus' };
const READY_TIMEOUT_MS = 20000;
const INTERRUPT_GRACE_MS = 2500;

/* ------------------------------------------------------------------------- */
/* Locating the CLI                                                            */
/* ------------------------------------------------------------------------- */

let cachedLaunch: Launch | null | undefined;

export function locateClaude(): Launch | null {
  if (cachedLaunch !== undefined) return cachedLaunch;
  cachedLaunch = findClaude();
  return cachedLaunch;
}

function findClaude(): Launch | null {
  const exe = whichOnPath('claude.exe');
  if (exe) return { command: exe, prefixArgs: [] };
  const local = process.env.LOCALAPPDATA;
  if (local) {
    for (const dir of subdirsWithPrefix(join(local, 'Microsoft', 'WinGet', 'Packages'), 'Anthropic.ClaudeCode_')) {
      const p = join(dir, 'claude.exe');
      if (isFile(p)) return { command: p, prefixArgs: [] };
    }
    const link = join(local, 'Microsoft', 'WinGet', 'Links', 'claude.exe');
    if (isFile(link)) return { command: link, prefixArgs: [] };
  }
  const home = process.env.USERPROFILE;
  if (home) {
    const p = join(home, '.local', 'bin', 'claude.exe');
    if (isFile(p)) return { command: p, prefixArgs: [] };
  }
  // npm global install: %APPDATA%\npm\claude.cmd is a shim; run what it points at directly.
  const appData = process.env.APPDATA;
  if (appData) {
    const pkg = join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code');
    for (const rel of [['bin', 'claude.exe'], ['claude.exe']]) {
      const p = join(pkg, ...rel);
      if (isFile(p)) return { command: p, prefixArgs: [] };
    }
    for (const entry of ['cli.js', 'cli.mjs']) {
      const p = join(pkg, entry);
      if (isFile(p)) return nodeLaunch(p);
    }
  }
  return null;
}

/** The child environment: no variables from an enclosing Claude Code session (they break nesting). */
export function claudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^CLAUDECODE/i.test(k) || /^CLAUDE_CODE/i.test(k) || /^CLAUDE_(EFFORT|PID)$/i.test(k)) delete env[k];
  }
  return env;
}

/* ------------------------------------------------------------------------- */
/* Models catalogue (from the initialize control response; no model call)    */
/* ------------------------------------------------------------------------- */

interface CatalogueEntry {
  value: string;
  resolvedModel?: string;
  displayName?: string;
}
let catalogue: CatalogueEntry[] | null = null;

function choicesFrom(cat: CatalogueEntry[] | null): ModelChoice[] {
  return (Object.keys(TIER_ALIAS) as SpeedTier[]).map((tier) => {
    const alias = TIER_ALIAS[tier];
    const e = cat?.find((m) => m.value === alias);
    const id = e?.resolvedModel ?? alias;
    const label = e?.displayName ?? TIER_LABEL[tier];
    return { id, label, tier };
  });
}

/* ------------------------------------------------------------------------- */
/* Backend                                                                     */
/* ------------------------------------------------------------------------- */

interface Turn {
  t0: number;
  firstAt: number;
  text: string;
  onDelta: (t: string) => void;
  done: Deferred<TurnResult>;
  interruptRequested: boolean;
  usage?: TurnResult['usage'];
  assistantError?: string;
  assistantText?: string;
  rateLimit?: string;
}

interface Proc {
  child: SpawnedChild;
  ready: Promise<void>;
  /** Bumped per spawn so late events from a dead process are ignored. */
  gen: number;
}

export class ClaudeBackend implements ModelBackend {
  readonly id = 'claude' as const;
  private log: Logger;
  private opts: BackendOpenOptions | null = null;
  private systemFile = '';
  private proc: Proc | null = null;
  private spawning: Promise<void> | null = null;
  private gen = 0;
  private turn: Turn | null = null;
  private controls = new Map<string, Deferred<any>>();
  /** First and last user message uuids of the current conversation (for rewind). */
  private firstUuid: string | null = null;
  private lastUuid: string | null = null;
  /** Last user message uuid the CLI itself reported (e.g. its "[Request interrupted by user]" entry). */
  private lastSeenUuid: string | null = null;
  /** Model id reported by the CLI's init event, e.g. "claude-haiku-5-5". */
  resolvedModel: string | undefined;
  private closed = false;

  constructor(opts?: { log?: Logger }) {
    this.log = opts?.log ?? noopLogger;
  }

  /* ------------------------------ availability ------------------------------ */

  async available(): Promise<BackendAvailability> {
    try {
      const launch = locateClaude();
      if (!launch) {
        return {
          ok: false,
          reason: 'Claude Code is not installed. Install it (winget install Anthropic.ClaudeCode) and run `claude` once to sign in.',
        };
      }
      const env = claudeEnv();
      const [ver, auth] = await Promise.all([
        runQuick(launch, ['--version'], { env, timeoutMs: 8000 }),
        runQuick(launch, ['auth', 'status'], { env, timeoutMs: 10000 }),
      ]);
      const version = /(\d+\.\d+\.\d+)/.exec(ver.stdout)?.[1];
      if (ver.code !== 0 && !version) {
        return { ok: false, reason: 'Claude Code was found but did not start. Reinstall it and try again.', version };
      }
      let status: any = null;
      try {
        status = JSON.parse(auth.stdout.slice(auth.stdout.indexOf('{')));
      } catch {
        /* not JSON */
      }
      if (!status) {
        return { ok: true, version, auth: 'unknown' };
      }
      if (!status.loggedIn) {
        return { ok: false, version, reason: 'Claude Code is not signed in. Run `claude` once in a terminal and sign in.' };
      }
      const method = String(status.authMethod ?? '').toLowerCase();
      const authKind: BackendAvailability['auth'] =
        method === 'claude.ai' || status.subscriptionType ? 'subscription' : /key|console/.test(method) ? 'apiKey' : 'unknown';
      return { ok: true, version, auth: authKind };
    } catch (err) {
      return { ok: false, reason: `Could not check Claude Code: ${String(err)}` };
    }
  }

  async models(): Promise<ModelChoice[]> {
    if (!catalogue) {
      try {
        if (this.proc && isAlive(this.proc.child)) await this.proc.ready;
        else await this.probeCatalogue();
      } catch (err) {
        this.log.debug('claude: model catalogue unavailable', err);
      }
    }
    return choicesFrom(catalogue);
  }

  /** Short-lived process: initialize only (no model call), read the catalogue, exit. */
  private async probeCatalogue(): Promise<void> {
    const launch = locateClaude();
    if (!launch) return;
    const cwd = backendDir('claude', 'work');
    const child = spawnChild(launch, this.baseArgs('haiku', null), { cwd, env: claudeEnv() });
    const got = deferred<void>();
    wireJsonLines(child, 'claude(probe)', this.log, (m) => {
      if (m?.type === 'control_response' && m.response?.request_id === 'probe') {
        const models = m.response?.response?.models;
        if (Array.isArray(models)) catalogue = models;
        got.resolve();
      }
    });
    child.exited.then(() => got.resolve());
    writeJson(child, { type: 'control_request', request_id: 'probe', request: { subtype: 'initialize' } });
    await Promise.race([got.promise, delay(15000)]);
    await stopChild(child, 300);
  }

  /* -------------------------------- lifecycle ------------------------------- */

  async open(opts: BackendOpenOptions): Promise<void> {
    this.closed = false;
    const same =
      this.opts && this.opts.system === opts.system && this.opts.tier === opts.tier && this.opts.model === opts.model;
    this.opts = { ...opts };
    this.systemFile = this.writeSystemFile(opts.system);
    if (this.turn) await this.interrupt();
    if (same && this.proc && isAlive(this.proc.child)) {
      await this.reset();
      await this.proc?.ready;
      return;
    }
    await this.killProc();
    await this.ensureProc();
  }

  async warm(): Promise<void> {
    if (!this.opts || this.closed) return;
    try {
      await this.ensureProc();
    } catch (err) {
      this.log.warn('claude: warm failed', err);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.turn) this.turn.interruptRequested = true;
    await this.killProc();
    this.opts = null;
  }

  /* ---------------------------------- turns --------------------------------- */

  async send(input: TurnInput, onDelta: (text: string) => void): Promise<TurnResult> {
    if (!this.opts) throw new Error('claude backend: open() must be called before send()');
    if (this.turn) throw new Error('claude backend: a send() is already in flight');
    const turn: Turn = {
      t0: Date.now(),
      firstAt: 0,
      text: '',
      onDelta,
      done: deferred<TurnResult>(),
      interruptRequested: false,
    };
    this.turn = turn;
    // Lazily (re)spawn after a crash. We do not wait for `ready`: stdin is buffered and the
    // CLI handles the message as soon as it is up.
    if (!this.proc || !isAlive(this.proc.child)) {
      this.ensureProc().catch((err) => this.finishTurn(turn, { code: 'process', message: String(err?.message ?? err) }));
    }
    const content: any[] = [];
    if (input.image) {
      content.push({ type: 'image', source: { type: 'base64', media_type: input.image.mime, data: input.image.base64 } });
    }
    content.push({ type: 'text', text: input.text });
    const uuid = randomUUID();
    const ok = writeJson(this.proc?.child ?? null, { type: 'user', uuid, message: { role: 'user', content } });
    if (!ok) {
      this.finishTurn(turn, { code: 'process', message: 'Claude Code process is not running' });
    } else {
      this.firstUuid ??= uuid;
      this.lastUuid = uuid;
    }
    return turn.done.promise;
  }

  async interrupt(): Promise<void> {
    const turn = this.turn;
    if (!turn) return;
    turn.interruptRequested = true;
    const sent = writeJson(this.proc?.child ?? null, {
      type: 'control_request',
      request_id: `int-${randomUUID()}`,
      request: { subtype: 'interrupt' },
    });
    const settled = sent
      ? await Promise.race([turn.done.promise.then(() => true), delay(INTERRUPT_GRACE_MS).then(() => false)])
      : false;
    if (settled) return;
    // Fallback: the in-band interrupt did not end the turn. Kill and respawn; the conversation
    // is lost (no session persistence), which the next turn's prompt must tolerate.
    this.log.warn('claude: in-band interrupt timed out; restarting the process');
    await this.killProc();
    if (this.turn === turn) this.finishTurn(turn, null);
    if (this.opts && !this.closed) this.ensureProc().catch(() => {});
  }

  async reset(): Promise<void> {
    if (this.turn) await this.interrupt();
    if (!this.opts || this.closed) return;
    if (!this.firstUuid) return; // already empty
    const proc = this.proc;
    if (proc && isAlive(proc.child)) {
      for (const lastSeen of [this.lastUuid, this.lastSeenUuid]) {
        if (!lastSeen) continue;
        const r = await this.control(
          { subtype: 'rewind_conversation', target_message_uuid: this.firstUuid, last_seen_user_message_uuid: lastSeen },
          3000,
        ).catch((err) => ({ error: String(err) }));
        if (r?.rewound) {
          this.firstUuid = this.lastUuid = this.lastSeenUuid = null;
          return;
        }
        this.log.debug('claude: rewind refused', r);
      }
    }
    // Fallback: a fresh process is an empty conversation.
    this.log.info('claude: reset via respawn');
    await this.killProc();
    await this.ensureProc();
  }

  /* -------------------------------- internals ------------------------------- */

  private modelArg(): string {
    const o = this.opts!;
    return o.model || TIER_ALIAS[o.tier] || 'haiku';
  }

  private baseArgs(model: string, systemFile: string | null): string[] {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--model', model,
      '--effort', 'low',
      '--tools', '',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--setting-sources', '',
      '--safe-mode',
      '--permission-prompts', 'none',
    ];
    if (systemFile) args.push('--system-prompt-file', systemFile);
    return args;
  }

  private writeSystemFile(system: string): string {
    // Content-addressed, so the bytes the CLI sends never change for the same prompt.
    const hash = createHash('sha256').update(system).digest('hex').slice(0, 16);
    const file = join(backendDir('claude'), `system-${hash}.txt`);
    if (!existsSync(file)) writeFileSync(file, system, 'utf8');
    return file;
  }

  private ensureProc(): Promise<void> {
    if (this.proc && isAlive(this.proc.child)) return this.proc.ready;
    if (this.spawning) return this.spawning;
    const p = this.spawnProc().finally(() => {
      if (this.spawning === p) this.spawning = null;
    });
    this.spawning = p;
    return p;
  }

  private spawnProc(): Promise<void> {
    const launch = locateClaude();
    if (!launch) return Promise.reject(new Error('Claude Code is not installed'));
    // Re-create the prompt file if a temp-dir cleanup removed it since open().
    this.systemFile = this.writeSystemFile(this.opts!.system);
    const gen = ++this.gen;
    const cwd = backendDir('claude', 'work');
    const t0 = Date.now();
    const child = spawnChild(launch, this.baseArgs(this.modelArg(), this.systemFile), { cwd, env: claudeEnv() });
    this.firstUuid = this.lastUuid = this.lastSeenUuid = null;
    const ready = deferred<void>();
    const proc: Proc = { child, ready: ready.promise, gen };
    this.proc = proc;
    wireJsonLines(child, 'claude', this.log, (m) => this.onMessage(proc, m));
    child.exited.then(({ code, signal }) => this.onExit(proc, code, signal));
    const initId = `init-${gen}`;
    const ctl = deferred<any>();
    this.controls.set(initId, ctl);
    writeJson(child, { type: 'control_request', request_id: initId, request: { subtype: 'initialize' } });
    const timer = setTimeout(() => ctl.reject(new Error('Claude Code did not start in time')), READY_TIMEOUT_MS);
    ctl.promise.then(
      (resp) => {
        clearTimeout(timer);
        if (Array.isArray(resp?.models)) catalogue = resp.models;
        this.log.debug(`claude: process ready in ${Date.now() - t0} ms (pid ${child.proc.pid})`);
        ready.resolve();
      },
      (err) => {
        clearTimeout(timer);
        ready.reject(err);
      },
    );
    // Avoid unhandled-rejection noise when nobody awaits `ready`.
    ready.promise.catch(() => {});
    return ready.promise;
  }

  private async killProc(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.spawning = null;
    if (!proc) return;
    proc.gen = -1; // ignore whatever it still prints
    await stopChild(proc.child, 300);
    // onExit is skipped for stale procs, so settle a turn that was riding on this one.
    const turn = this.turn;
    if (turn) this.finishTurn(turn, turn.interruptRequested ? null : { code: 'process', message: 'Claude Code process was stopped' });
    for (const [, d] of this.controls) d.reject(new Error('process stopped'));
    this.controls.clear();
  }

  private control(request: Record<string, unknown>, timeoutMs: number): Promise<any> {
    const id = `ctl-${randomUUID()}`;
    const d = deferred<any>();
    this.controls.set(id, d);
    if (!writeJson(this.proc?.child ?? null, { type: 'control_request', request_id: id, request })) {
      this.controls.delete(id);
      return Promise.reject(new Error('process not running'));
    }
    const timer = setTimeout(() => {
      this.controls.delete(id);
      d.reject(new Error(`control ${String(request.subtype)} timed out`));
    }, timeoutMs);
    return d.promise.finally(() => clearTimeout(timer));
  }

  private onExit(proc: Proc, code: number | null, signal: string | null): void {
    if (proc.gen !== this.gen || this.proc !== proc) return;
    this.log.warn(`claude: process exited (code ${code}, signal ${signal})`);
    this.proc = null;
    this.firstUuid = this.lastUuid = this.lastSeenUuid = null;
    for (const [, d] of this.controls) d.reject(new Error('Claude Code process exited'));
    this.controls.clear();
    const turn = this.turn;
    if (turn) {
      this.finishTurn(
        turn,
        turn.interruptRequested ? null : { code: 'process', message: `Claude Code exited unexpectedly (code ${code})` },
      );
    }
  }

  private onMessage(proc: Proc, m: any): void {
    if (proc.gen !== this.gen || !m || typeof m !== 'object') return;
    switch (m.type) {
      case 'stream_event': {
        const ev = m.event;
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
          const turn = this.turn;
          if (!turn || !ev.delta.text) return;
          if (!turn.firstAt) turn.firstAt = Date.now();
          turn.text += ev.delta.text;
          try {
            turn.onDelta(ev.delta.text);
          } catch (err) {
            this.log.error('claude: onDelta threw', err);
          }
        }
        return;
      }
      case 'system':
        if (m.subtype === 'init' && typeof m.model === 'string') this.resolvedModel = m.model;
        return;
      case 'assistant': {
        const turn = this.turn;
        if (turn && m.error) {
          turn.assistantError = String(m.error);
          const t = (m.message?.content ?? []).map((c: any) => (c?.type === 'text' ? c.text : '')).join('');
          if (t) turn.assistantText = t;
        }
        return;
      }
      case 'user':
        if (typeof m.uuid === 'string') this.lastSeenUuid = m.uuid;
        return;
      case 'rate_limit_event': {
        const info = m.rate_limit_info;
        if (this.turn && info && info.status && info.status !== 'allowed' && info.status !== 'allowed_warning') {
          this.turn.rateLimit = `${info.rateLimitType ?? 'usage'} limit reached${info.resetsAt ? ` (resets ${new Date(info.resetsAt * 1000).toLocaleTimeString()})` : ''}`;
        }
        return;
      }
      case 'control_response': {
        const r = m.response;
        const d = r && this.controls.get(r.request_id);
        if (!d) return;
        this.controls.delete(r.request_id);
        if (r.subtype === 'error') d.reject(new Error(String(r.error ?? 'control request failed')));
        else d.resolve(r.response ?? {});
        return;
      }
      case 'control_request':
        // The CLI asking us something (permission prompt, hook callback, ...). We support none of
        // it; answer so it never waits on us.
        writeJson(proc.child, {
          type: 'control_response',
          response: { subtype: 'error', request_id: m.request_id, error: 'Not supported by Groot' },
        });
        return;
      case 'result':
        this.onResult(m);
        return;
      default:
        return;
    }
  }

  private onResult(m: any): void {
    const turn = this.turn;
    if (!turn) return;
    const u = m.usage ?? {};
    const cacheRead = Number(u.cache_read_input_tokens ?? 0);
    const input = Number(u.input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0) + cacheRead;
    const output = Number(u.output_tokens ?? 0);
    // An interrupted turn's result carries all-zero usage; report nothing rather than zeros.
    if (input || output) turn.usage = { inputTokens: input, outputTokens: output, cachedInputTokens: cacheRead };
    if (turn.interruptRequested) {
      this.finishTurn(turn, null);
      return;
    }
    const failed = m.is_error === true || (typeof m.subtype === 'string' && m.subtype !== 'success');
    if (!failed) {
      this.finishTurn(turn, m.stop_reason === 'refusal' ? { code: 'refused', message: 'The model declined to answer.' } : null);
      return;
    }
    const candidates = [
      turn.rateLimit,
      turn.assistantText,
      typeof m.result === 'string' ? m.result : undefined,
      Array.isArray(m.errors) ? m.errors.join('; ') : undefined,
      typeof m.subtype === 'string' ? m.subtype : undefined,
    ];
    const message = (candidates.find((c) => typeof c === 'string' && c.trim()) ?? 'Claude Code reported an error').slice(0, 500);
    this.finishTurn(turn, { code: classifyClaudeError(m, turn), message });
  }

  private finishTurn(turn: Turn, error: TurnResult['error'] | null): void {
    if (this.turn !== turn) return;
    this.turn = null;
    const now = Date.now();
    const result: TurnResult = {
      text: turn.text,
      interrupted: turn.interruptRequested,
      firstTokenMs: (turn.firstAt || now) - turn.t0,
      totalMs: now - turn.t0,
    };
    if (turn.usage) result.usage = turn.usage;
    if (error && !turn.interruptRequested) result.error = error;
    turn.done.resolve(result);
  }
}

function classifyClaudeError(m: any, turn: Turn): NonNullable<TurnResult['error']>['code'] {
  const ae = String(turn.assistantError ?? '').toLowerCase();
  const status = Number(m.api_error_status ?? 0);
  const type = String(m.api_error_type ?? '').toLowerCase();
  const text = `${turn.assistantText ?? ''} ${typeof m.result === 'string' ? m.result : ''}`.toLowerCase();
  if (turn.rateLimit || ae.includes('rate_limit') || status === 429 || type.includes('rate_limit') || /usage limit|rate limit/.test(text)) {
    return 'rate_limit';
  }
  if (ae.includes('auth') || ae.includes('billing') || status === 401 || status === 403 || type.includes('authentication') || type.includes('permission') || /\/login|log in|sign in|oauth|api key/.test(text)) {
    return 'auth';
  }
  if (m.stop_reason === 'refusal' || ae.includes('refusal')) return 'refused';
  if (ae.includes('server') || status >= 500 || type.includes('overloaded') || type.includes('api_error') || /connect|network|timed out|econn|enotfound|fetch failed/.test(text)) {
    return 'network';
  }
  return 'unknown';
}
