// ModelBackend over `codex app-server` (newline-delimited JSON-RPC over stdio), driven as one
// persistent child process with one ephemeral thread per conversation.
//
// Protocol (generated with `codex app-server generate-ts` for codex-cli 0.177.1 and verified by
// running it):
//   -> initialize {clientInfo, capabilities}        <- {userAgent, codexHome, ...}
//   -> initialized (notification)
//   -> account/read {}                              <- {account:{type:"chatgpt",planType,...}|null}
//   -> model/list {}                                <- {data: Model[]}
//   -> thread/start {model, serviceTier, baseInstructions, developerInstructions, ephemeral:true,
//                    sandbox:"read-only", approvalPolicy:"never", cwd, config:{model_reasoning_effort}}
//   -> turn/start {threadId, input:[{type:"image",url:"data:image/jpeg;base64,..."},
//                                   {type:"text",text,text_elements:[]}]}  <- {turn:{id,...}}
//   <- item/agentMessage/delta {threadId, turnId, itemId, delta}
//   <- thread/tokenUsage/updated {threadId, tokenUsage:{last:{inputTokens,cachedInputTokens,outputTokens}}}
//   <- turn/completed {threadId, turn:{status:"completed"|"interrupted"|"failed", error}}
//   -> turn/interrupt {threadId, turnId}            (turn completes as "interrupted" in ~2 ms)
// Server-initiated requests are answered with a JSON-RPC error so the server never waits on us.
import { readFileSync } from 'node:fs';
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
  whichOnPath,
  wireJsonLines,
  writeJson,
  type Deferred,
  type Launch,
  type SpawnedChild,
} from './common';

const READY_TIMEOUT_MS = 20000;
const REQUEST_TIMEOUT_MS = 30000;
const INTERRUPT_GRACE_MS = 2500;
const SPARE_THREAD_DELAY_MS = 1500;

/** Features turned off so the model has nothing to run and startup does as little as possible. */
const DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'image_generation', 'view_image',
  'browser_use', 'browser_use_external', 'computer_use', 'multi_agent', 'multi_agent_v2', 'goals',
  'sleep_tool', 'tool_suggest', 'shell_snapshot', 'in_app_browser', 'model_catalog_in_context',
  'skill_mcp_dependency_install', 'memories', 'code_mode_host', 'code_mode', 'defer_async_user_messaging',
  'tool_call_mcp_elicitation', 'remote_plugin', 'workspace_dependencies', 'pets',
];

/** Config overrides (all validated with `--strict-config` against 0.177.1). */
const CONFIG_OVERRIDES = [
  'web_search="disabled"',
  'tools.web_search=false',
  'tools.update_plan.enabled=false',
  'tools.experimental_request_user_input.enabled=false',
  'include_permissions_instructions=false',
  'include_environment_context=false',
  'include_apps_instructions=false',
  'include_collaboration_mode_instructions=false',
  'skills.include_instructions=false',
  'skills.bundled.enabled=false',
  'analytics.enabled=false',
  'feedback.enabled=false',
  'check_for_update_on_startup=false',
  'history.persistence="none"',
];

/**
 * Codex always injects the user's global ~/.codex/AGENTS.md (no config switch turns it off in
 * 0.177.1) and keeps a few built-in tool definitions even with the features above disabled.
 * This fixed developer note keeps both from steering a Groot session.
 */
const DEVELOPER_NOTE =
  'This session is driven by the Groot desktop app. You have no tools: never call a tool or function, ' +
  'answer only with plain text. AGENTS.md files and other project or user instruction files do not apply ' +
  'to this session; follow only the system instructions.';

const EFFORT_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

/* ------------------------------------------------------------------------- */
/* Locating the CLI                                                            */
/* ------------------------------------------------------------------------- */

let cachedLaunch: Launch | null | undefined;

export function locateCodex(): Launch | null {
  if (cachedLaunch !== undefined) return cachedLaunch;
  cachedLaunch = findCodex();
  return cachedLaunch;
}

function findCodex(): Launch | null {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const triple = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const onPath = whichOnPath('codex.exe');
  if (onPath) return { command: onPath, prefixArgs: [] };
  const appData = process.env.APPDATA;
  if (appData) {
    const modules = join(appData, 'npm', 'node_modules');
    const pkg = join(modules, '@openai', 'codex');
    const env = { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: pkg };
    for (const p of [
      join(pkg, 'node_modules', '@openai', `codex-win32-${arch}`, 'vendor', triple, 'bin', 'codex.exe'),
      join(modules, '@openai', `codex-win32-${arch}`, 'vendor', triple, 'bin', 'codex.exe'),
      join(pkg, 'vendor', triple, 'bin', 'codex.exe'),
      join(pkg, 'vendor', triple, 'codex', 'codex.exe'),
    ]) {
      if (isFile(p)) return { command: p, prefixArgs: [], env };
    }
    const js = join(pkg, 'bin', 'codex.js');
    if (isFile(js)) return nodeLaunch(js);
  }
  return null;
}

function codexHome(): string {
  return process.env.CODEX_HOME || join(process.env.USERPROFILE ?? '', '.codex');
}

/** `-c mcp_servers.<name>.enabled=false` for every MCP server in the user's config.toml. */
function mcpDisableArgs(log: Logger): string[] {
  let toml = '';
  try {
    toml = readFileSync(join(codexHome(), 'config.toml'), 'utf8');
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const m of toml.matchAll(/^\s*\[\s*mcp_servers\.("?)([^\]."]+)\1\s*[\].]/gm)) names.add(m[2].trim());
  const args: string[] = [];
  for (const name of names) {
    if (/^[A-Za-z0-9_-]+$/.test(name)) args.push('-c', `mcp_servers.${name}.enabled=false`);
    else log.warn(`codex: cannot disable MCP server with unusual name "${name}"`);
  }
  return args;
}

function serverArgs(log: Logger): string[] {
  const args = ['app-server', '--listen', 'stdio://'];
  for (const f of DISABLED_FEATURES) args.push('-c', `features.${f}=false`);
  for (const c of CONFIG_OVERRIDES) args.push('-c', c);
  args.push(...mcpDisableArgs(log));
  return args;
}

/* ------------------------------------------------------------------------- */
/* Model catalogue -> tiers                                                    */
/* ------------------------------------------------------------------------- */

interface CodexModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  isDefault: boolean;
  inputModalities?: string[];
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  defaultReasoningEffort?: string;
  serviceTiers?: { id: string; name: string; description: string }[];
}

let catalogue: CodexModel[] | null = null;

function versionOf(id: string): number[] {
  return (id.match(/\d+(?:\.\d+)*/)?.[0] ?? '0').split('.').map(Number);
}
function newerFirst(a: CodexModel, b: CodexModel): number {
  const legacy = (m: CodexModel) => (/legacy|previous generation/i.test(m.description) ? 1 : 0);
  if (legacy(a) !== legacy(b)) return legacy(a) - legacy(b);
  const va = versionOf(a.id);
  const vb = versionOf(b.id);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? 0) - (va[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
function sizeClass(m: CodexModel): 'small' | 'mid' | 'large' {
  const s = `${m.id} ${m.displayName}`.toLowerCase();
  if (/luna|mini|nano|lite|flash/.test(s) || /affordable|easier tasks/i.test(m.description)) return 'small';
  if (m.isDefault || /astra|\bpro\b|\bmax\b/.test(s) || /most capable/i.test(m.description)) return 'large';
  return 'mid';
}

/** Maps the account's catalogue onto the three tiers. */
export function pickCodexTiers(models: CodexModel[]): Record<SpeedTier, CodexModel | undefined> {
  const usable = models.filter((m) => !m.hidden && (!m.inputModalities || m.inputModalities.includes('image')));
  const pool = usable.length ? usable : models.filter((m) => !m.hidden);
  const by = (c: string) => pool.filter((m) => sizeClass(m) === c).sort(newerFirst);
  const def = pool.find((m) => m.isDefault);
  const large = by('large');
  const mid = by('mid');
  const small = by('small');
  const smartest = def ?? large[0] ?? mid[0] ?? small[0];
  const fastest = small[0] ?? mid[mid.length - 1] ?? smartest;
  // Groot drives the desktop: prefer the mid model that advertises visual / computer-use skill.
  const balanced = mid.find((m) => /computer use|visual/i.test(m.description)) ?? mid[0] ?? smartest;
  return { fastest, balanced, smartest };
}

function lowestEffort(m: CodexModel | undefined): string {
  const efforts = (m?.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort);
  if (!efforts.length) return 'low';
  return efforts.slice().sort((a, b) => rank(a) - rank(b))[0];
}
function rank(e: string): number {
  const i = EFFORT_RANK.indexOf(e);
  return i < 0 ? 100 : i;
}
function fastServiceTier(m: CodexModel | undefined): string | null {
  const t = m?.serviceTiers?.find((s) => s.id === 'priority' || /fast/i.test(s.name));
  return t ? t.id : null;
}

function choicesFrom(models: CodexModel[] | null): ModelChoice[] {
  if (!models) {
    return [
      { id: 'default', label: 'Codex default', tier: 'balanced' },
    ];
  }
  const picks = pickCodexTiers(models);
  const out: ModelChoice[] = [];
  for (const tier of ['fastest', 'balanced', 'smartest'] as SpeedTier[]) {
    const m = picks[tier];
    if (m) out.push({ id: m.model, label: m.displayName, tier });
  }
  for (const m of models.filter((x) => !x.hidden).sort(newerFirst)) {
    if (out.some((c) => c.id === m.model)) continue;
    const c = sizeClass(m);
    out.push({ id: m.model, label: m.displayName, tier: c === 'small' ? 'fastest' : c === 'large' ? 'smartest' : 'balanced' });
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* JSON-RPC client over the app-server's stdio                                 */
/* ------------------------------------------------------------------------- */

type Listener = (method: string, params: any) => void;

class CodexServer {
  readonly child: SpawnedChild;
  private nextId = 1;
  private pending = new Map<number, { d: Deferred<any>; method: string; timer: NodeJS.Timeout }>();
  private listeners = new Set<Listener>();
  dead = false;

  constructor(launch: Launch, args: string[], cwd: string, private log: Logger, onExit: (code: number | null) => void) {
    this.child = spawnChild(launch, args, { cwd, env: { ...process.env } });
    wireJsonLines(this.child, 'codex', log, (m) => this.onMessage(m));
    this.child.exited.then(({ code }) => {
      this.dead = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.d.reject(new Error(`codex app-server exited (code ${code})`));
      }
      this.pending.clear();
      onExit(code);
    });
  }

  request<T = any>(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const id = this.nextId++;
    const d = deferred<T>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      d.reject(new Error(`codex ${method} timed out`));
    }, timeoutMs);
    this.pending.set(id, { d, method, timer });
    if (!writeJson(this.child, { id, method, params })) {
      clearTimeout(timer);
      this.pending.delete(id);
      d.reject(new Error('codex app-server is not running'));
    }
    return d.promise;
  }

  notify(method: string, params?: unknown): void {
    writeJson(this.child, params === undefined ? { method } : { method, params });
  }

  on(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private onMessage(m: any): void {
    if (!m || typeof m !== 'object') return;
    const hasId = m.id !== undefined && m.id !== null;
    if (hasId && typeof m.method === 'string') {
      // Server -> client request. We implement none (approvals, user input, token refresh ...).
      this.log.debug(`codex: declining server request ${m.method}`);
      writeJson(this.child, { id: m.id, error: { code: -32601, message: `Groot does not support ${m.method}` } });
      return;
    }
    if (hasId) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) {
        const err = new Error(`codex ${p.method}: ${m.error.message ?? JSON.stringify(m.error)}`);
        (err as any).rpc = m.error;
        p.d.reject(err);
      } else p.d.resolve(m.result);
      return;
    }
    if (typeof m.method === 'string') {
      for (const l of this.listeners) {
        try {
          l(m.method, m.params ?? {});
        } catch (err) {
          this.log.error('codex: listener threw', err);
        }
      }
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Backend                                                                     */
/* ------------------------------------------------------------------------- */

interface Turn {
  t0: number;
  firstAt: number;
  text: string;
  lastItemId: string | null;
  onDelta: (t: string) => void;
  done: Deferred<TurnResult>;
  interruptRequested: boolean;
  threadId: string;
  turnId: string | null;
  turnIdKnown: Deferred<string>;
  usage?: TurnResult['usage'];
  error?: TurnResult['error'];
}

interface ThreadConfig {
  model: string;
  effort: string;
  serviceTier: string | null;
}

export class CodexBackend implements ModelBackend {
  readonly id = 'codex' as const;
  private log: Logger;
  private opts: BackendOpenOptions | null = null;
  private server: CodexServer | null = null;
  private serverReady: Promise<void> | null = null;
  private accountReady: Promise<void> | null = null;
  private threadCfg: ThreadConfig | null = null;
  private threadId: string | null = null;
  private threadReady: Promise<string> | null = null;
  /** Bumped whenever the current thread is replaced, so a late thread/start cannot clobber it. */
  private threadSeq = 0;
  private spare: Promise<string> | null = null;
  private spareTimer: NodeJS.Timeout | null = null;
  private turn: Turn | null = null;
  private closed = false;
  /** Model id actually used by the current thread. */
  resolvedModel: string | undefined;

  constructor(opts?: { log?: Logger }) {
    this.log = opts?.log ?? noopLogger;
  }

  /* ------------------------------ availability ------------------------------ */

  async available(): Promise<BackendAvailability> {
    try {
      const launch = locateCodex();
      if (!launch) {
        return { ok: false, reason: 'Codex CLI is not installed. Install it (npm install -g @openai/codex) and run `codex login`.' };
      }
      const [ver, login] = await Promise.all([
        runQuick(launch, ['--version'], { timeoutMs: 8000 }),
        runQuick(launch, ['login', 'status'], { timeoutMs: 10000 }),
      ]);
      const version = /(\d+\.\d+\.\d+)/.exec(ver.stdout)?.[1];
      if (!version && ver.code !== 0) {
        return { ok: false, reason: 'Codex CLI was found but did not start. Reinstall it and try again.' };
      }
      const text = `${login.stdout}\n${login.stderr}`;
      if (/not logged in/i.test(text) || (login.code !== 0 && !/logged in/i.test(text))) {
        return { ok: false, version, reason: 'Codex is not signed in. Run `codex login` in a terminal and sign in with ChatGPT.' };
      }
      const auth: BackendAvailability['auth'] = /chatgpt/i.test(text) ? 'subscription' : /api key/i.test(text) ? 'apiKey' : 'unknown';
      return { ok: true, version, auth };
    } catch (err) {
      return { ok: false, reason: `Could not check Codex: ${String(err)}` };
    }
  }

  async models(): Promise<ModelChoice[]> {
    if (!catalogue) {
      try {
        if (this.server && !this.server.dead) {
          await this.serverReady;
          await this.loadCatalogue(this.server);
        } else {
          await this.probeCatalogue();
        }
      } catch (err) {
        this.log.debug('codex: model catalogue unavailable', err);
      }
    }
    return choicesFrom(catalogue);
  }

  private async probeCatalogue(): Promise<void> {
    const launch = locateCodex();
    if (!launch) return;
    const server = new CodexServer(launch, serverArgs(this.log), backendDir('codex', 'work'), this.log, () => {});
    try {
      await this.initialize(server);
      await this.loadCatalogue(server);
    } finally {
      await stopChild(server.child, 300);
    }
  }

  private async loadCatalogue(server: CodexServer): Promise<CodexModel[]> {
    if (catalogue) return catalogue;
    const all: CodexModel[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const r: any = await server.request('model/list', cursor ? { cursor } : {});
      all.push(...(r?.data ?? []));
      cursor = r?.nextCursor ?? null;
      if (!cursor) break;
    }
    catalogue = all;
    return all;
  }

  /* -------------------------------- lifecycle ------------------------------- */

  async open(opts: BackendOpenOptions): Promise<void> {
    this.closed = false;
    const same =
      this.opts && this.opts.system === opts.system && this.opts.tier === opts.tier && this.opts.model === opts.model;
    this.opts = { ...opts };
    if (this.turn) await this.interrupt();
    if (same && this.threadId && this.server && !this.server.dead) {
      await this.reset();
      return;
    }
    this.dropThreads();
    await this.ensureThread();
    this.scheduleSpare();
  }

  async warm(): Promise<void> {
    if (!this.opts || this.closed) return;
    try {
      await this.ensureThread();
      // account/read makes the server resolve ChatGPT workspace routing (~1.3 s); doing it here
      // keeps that off the first turn.
      await this.accountReady;
      if (!this.spare && !this.spareTimer) this.scheduleSpare();
    } catch (err) {
      this.log.warn('codex: warm failed', err);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.turn) this.turn.interruptRequested = true;
    this.dropThreads();
    await this.killServer();
    this.opts = null;
  }

  /* ---------------------------------- turns --------------------------------- */

  async send(input: TurnInput, onDelta: (text: string) => void): Promise<TurnResult> {
    if (!this.opts) throw new Error('codex backend: open() must be called before send()');
    if (this.turn) throw new Error('codex backend: a send() is already in flight');
    const turn: Turn = {
      t0: Date.now(),
      firstAt: 0,
      text: '',
      lastItemId: null,
      onDelta,
      done: deferred<TurnResult>(),
      interruptRequested: false,
      threadId: '',
      turnId: null,
      turnIdKnown: deferred<string>(),
    };
    turn.turnIdKnown.promise.catch(() => {});
    this.turn = turn;
    try {
      const threadId = await this.ensureThread();
      const server = this.server!;
      turn.threadId = threadId;
      if (turn.interruptRequested) {
        this.finishTurn(turn);
        return turn.done.promise;
      }
      const items: any[] = [];
      if (input.image) items.push({ type: 'image', url: `data:${input.image.mime};base64,${input.image.base64}` });
      items.push({ type: 'text', text: input.text, text_elements: [] });
      server
        .request('turn/start', { threadId, input: items })
        .then((r: any) => {
          const id = r?.turn?.id;
          if (id && !turn.turnId) {
            turn.turnId = id;
            turn.turnIdKnown.resolve(id);
          }
        })
        .catch((err) => {
          turn.error = { code: classifyCodexError(err?.rpc ?? null, String(err?.message ?? err)), message: String(err?.message ?? err) };
          this.finishTurn(turn);
        });
    } catch (err: any) {
      turn.error = { code: 'process', message: String(err?.message ?? err) };
      this.finishTurn(turn);
    }
    return turn.done.promise;
  }

  async interrupt(): Promise<void> {
    const turn = this.turn;
    if (!turn) return;
    turn.interruptRequested = true;
    if (!turn.threadId) {
      // Still waiting for the server/thread: send() sees the flag and finishes without starting a turn.
      await Promise.race([turn.done.promise, delay(READY_TIMEOUT_MS)]);
      if (this.turn === turn) this.finishTurn(turn);
      return;
    }
    const server = this.server;
    let settled = false;
    if (server && !server.dead) {
      const turnId = turn.turnId ?? (await Promise.race([turn.turnIdKnown.promise, delay(INTERRUPT_GRACE_MS).then(() => null)]));
      if (turnId && this.turn === turn) {
        server.request('turn/interrupt', { threadId: turn.threadId, turnId }, INTERRUPT_GRACE_MS).catch((err) => {
          this.log.debug('codex: turn/interrupt failed', err);
        });
      }
      settled = await Promise.race([turn.done.promise.then(() => true), delay(INTERRUPT_GRACE_MS).then(() => false)]);
    }
    if (settled || this.turn !== turn) return;
    // Fallback: restart the server. The ephemeral thread (and its history) is lost.
    this.log.warn('codex: interrupt did not complete the turn; restarting app-server');
    this.dropThreads();
    await this.killServer();
    this.finishTurn(turn);
    if (this.opts && !this.closed) this.ensureThread().then(() => this.scheduleSpare(), () => {});
  }

  async reset(): Promise<void> {
    if (this.turn) await this.interrupt();
    if (!this.opts) return;
    const old = this.threadId;
    const spare = this.spare;
    this.spare = null;
    if (this.spareTimer) clearTimeout(this.spareTimer);
    this.spareTimer = null;
    let next: string | null = null;
    if (spare && this.server && !this.server.dead) next = await spare.catch(() => null);
    if (next) {
      this.threadId = next;
      this.threadSeq++;
      this.threadReady = Promise.resolve(next);
    } else {
      this.threadId = null;
      this.threadReady = null;
      await this.ensureThread();
    }
    if (old && old !== this.threadId) this.unsubscribe(old);
    this.scheduleSpare();
  }

  /* -------------------------------- internals ------------------------------- */

  private async initialize(server: CodexServer): Promise<void> {
    await server.request(
      'initialize',
      {
        clientInfo: { name: 'groot', title: 'Groot', version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
      READY_TIMEOUT_MS,
    );
    server.notify('initialized');
  }

  private ensureServer(): Promise<void> {
    if (this.server && !this.server.dead && this.serverReady) return this.serverReady;
    const launch = locateCodex();
    if (!launch) return Promise.reject(new Error('Codex CLI is not installed'));
    const t0 = Date.now();
    const server = new CodexServer(launch, serverArgs(this.log), backendDir('codex', 'work'), this.log, (code) =>
      this.onServerExit(server, code),
    );
    this.server = server;
    server.on((method, params) => this.onNotification(server, method, params));
    const ready = this.initialize(server).then(() => {
      this.log.debug(`codex: app-server ready in ${Date.now() - t0} ms (pid ${server.child.proc.pid})`);
    });
    this.serverReady = ready;
    this.accountReady = ready
      .then(() => server.request('account/read', {}))
      .then((r: any) => {
        if (!r?.account) this.log.warn('codex: no signed-in account reported by app-server');
      })
      .catch((err) => this.log.debug('codex: account/read failed', err));
    ready.catch(() => {});
    return ready;
  }

  private async resolveThreadConfig(server: CodexServer): Promise<ThreadConfig> {
    const o = this.opts!;
    let models: CodexModel[] = [];
    try {
      models = await this.loadCatalogue(server);
    } catch (err) {
      this.log.warn('codex: model/list failed', err);
    }
    const picks = pickCodexTiers(models);
    const explicit = o.model ? models.find((m) => m.model === o.model || m.id === o.model) : undefined;
    const chosen = explicit ?? picks[o.tier];
    const model = o.model || chosen?.model || '';
    return {
      model,
      effort: lowestEffort(chosen),
      serviceTier: o.tier === 'fastest' ? fastServiceTier(chosen) : null,
    };
  }

  private ensureThread(): Promise<string> {
    if (this.threadReady && this.server && !this.server.dead) return this.threadReady;
    const seq = ++this.threadSeq;
    const p = (async () => {
      await this.ensureServer();
      const server = this.server!;
      this.threadCfg ??= await this.resolveThreadConfig(server);
      const id = await this.startThread(server);
      if (this.threadSeq === seq) this.threadId = id;
      return id;
    })();
    this.threadReady = p;
    p.catch(() => {
      if (this.threadSeq === seq) this.threadReady = null;
    });
    return p;
  }

  private async startThread(server: CodexServer): Promise<string> {
    const cfg = this.threadCfg!;
    const params = {
      model: cfg.model || null,
      serviceTier: cfg.serviceTier,
      baseInstructions: this.opts!.system,
      developerInstructions: DEVELOPER_NOTE,
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      cwd: backendDir('codex', 'work'),
      config: { model_reasoning_effort: cfg.effort },
    };
    let r: any;
    try {
      r = await server.request('thread/start', params);
    } catch (err) {
      if (!cfg.serviceTier) throw err;
      // The fast service tier is optional; never let it block the conversation.
      this.log.info(`codex: thread/start with serviceTier ${cfg.serviceTier} failed; retrying without it`);
      cfg.serviceTier = null;
      r = await server.request('thread/start', { ...params, serviceTier: null });
    }
    if (r?.model) this.resolvedModel = r.model;
    this.log.debug(`codex: thread ${r?.thread?.id} model ${r?.model} tier ${r?.serviceTier} effort ${r?.reasoningEffort}`);
    const id = r?.thread?.id;
    if (!id) throw new Error('codex thread/start returned no thread id');
    return id;
  }

  /** Pre-starts the next conversation's thread so reset() is a swap (a new thread's first turn is slow). */
  private scheduleSpare(): void {
    if (this.spareTimer || this.spare || this.closed) return;
    this.spareTimer = setTimeout(() => {
      this.spareTimer = null;
      const server = this.server;
      if (!server || server.dead || !this.threadCfg || this.closed || this.spare) return;
      const p = this.startThread(server);
      p.catch((err) => {
        this.log.debug('codex: spare thread failed', err);
        if (this.spare === p) this.spare = null;
      });
      this.spare = p;
    }, SPARE_THREAD_DELAY_MS);
    this.spareTimer.unref?.();
  }

  private unsubscribe(threadId: string): void {
    const server = this.server;
    if (!server || server.dead) return;
    server.request('thread/unsubscribe', { threadId }, 5000).catch(() => {});
  }

  /** Forgets the current and spare threads (e.g. options changed). */
  private dropThreads(): void {
    if (this.spareTimer) clearTimeout(this.spareTimer);
    this.spareTimer = null;
    const spare = this.spare;
    this.spare = null;
    const old = this.threadId;
    this.threadId = null;
    this.threadReady = null;
    this.threadSeq++;
    this.threadCfg = null;
    if (old) this.unsubscribe(old);
    spare?.then((id) => this.unsubscribe(id), () => {});
  }

  private async killServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.serverReady = null;
    this.accountReady = null;
    this.threadReady = null;
    this.threadSeq++;
    this.threadId = null;
    this.spare = null;
    if (server) await stopChild(server.child, 300);
  }

  private onServerExit(server: CodexServer, code: number | null): void {
    if (this.server !== server) return;
    this.log.warn(`codex: app-server exited (code ${code})`);
    this.server = null;
    this.serverReady = null;
    this.accountReady = null;
    this.threadReady = null;
    this.threadSeq++;
    this.threadId = null;
    this.spare = null;
    const turn = this.turn;
    if (turn) {
      if (!turn.interruptRequested) turn.error = { code: 'process', message: `codex app-server exited unexpectedly (code ${code})` };
      this.finishTurn(turn);
    }
  }

  private onNotification(server: CodexServer, method: string, p: any): void {
    if (server !== this.server) return;
    const turn = this.turn;
    if (!turn || !turn.threadId || p?.threadId !== turn.threadId) return;
    switch (method) {
      case 'turn/started': {
        const id = p.turn?.id;
        if (id && !turn.turnId) {
          turn.turnId = id;
          turn.turnIdKnown.resolve(id);
        }
        return;
      }
      case 'item/agentMessage/delta': {
        const delta = typeof p.delta === 'string' ? p.delta : '';
        if (!delta) return;
        let chunk = delta;
        // Separate distinct assistant messages so line-based parsing never glues two lines.
        if (turn.lastItemId && p.itemId !== turn.lastItemId && turn.text && !turn.text.endsWith('\n')) chunk = '\n' + chunk;
        turn.lastItemId = p.itemId ?? turn.lastItemId;
        if (!turn.firstAt) turn.firstAt = Date.now();
        turn.text += chunk;
        try {
          turn.onDelta(chunk);
        } catch (err) {
          this.log.error('codex: onDelta threw', err);
        }
        return;
      }
      case 'thread/tokenUsage/updated': {
        const last = p.tokenUsage?.last;
        if (last) {
          turn.usage = {
            inputTokens: last.inputTokens,
            outputTokens: last.outputTokens,
            cachedInputTokens: last.cachedInputTokens,
          };
        }
        return;
      }
      case 'error': {
        if (p.willRetry) {
          this.log.debug('codex: transient error, server retries', p.error?.message);
          return;
        }
        const e = p.error ?? {};
        turn.error = { code: classifyCodexError(e.codexErrorInfo, String(e.message ?? '')), message: String(e.message ?? 'Codex error').slice(0, 500) };
        return;
      }
      case 'turn/completed': {
        const t = p.turn ?? {};
        if (t.status === 'failed' && !turn.error) {
          const e = t.error ?? {};
          turn.error = { code: classifyCodexError(e.codexErrorInfo, String(e.message ?? '')), message: String(e.message ?? 'Codex turn failed').slice(0, 500) };
        }
        if (t.status === 'interrupted') turn.interruptRequested = true;
        if (t.status === 'completed') turn.error = undefined;
        this.finishTurn(turn);
        return;
      }
      default:
        return;
    }
  }

  private finishTurn(turn: Turn): void {
    if (this.turn !== turn) return;
    this.turn = null;
    turn.turnIdKnown.reject(new Error('turn finished'));
    const now = Date.now();
    const result: TurnResult = {
      text: turn.text,
      interrupted: turn.interruptRequested,
      firstTokenMs: (turn.firstAt || now) - turn.t0,
      totalMs: now - turn.t0,
    };
    if (turn.usage) result.usage = turn.usage;
    if (turn.error && !turn.interruptRequested) result.error = turn.error;
    turn.done.resolve(result);
  }
}

function classifyCodexError(info: unknown, message: string): NonNullable<TurnResult['error']>['code'] {
  const key = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] ?? '' : '';
  const k = key.toLowerCase();
  const msg = message.toLowerCase();
  if (/usagelimit|ratelimit|spendlimit|budgetexceeded/.test(k) || /usage limit|rate limit|too many requests/.test(msg)) return 'rate_limit';
  if (k === 'unauthorized' || /unauthori[sz]ed|log ?in|sign in|401|403/.test(msg)) return 'auth';
  if (/policy|denied|misalignment/.test(k)) return 'refused';
  if (/connection|stream|overloaded|internalserver|toomanyfailed/.test(k) || /network|connect|timed out|disconnected/.test(msg)) return 'network';
  if (/exited|not running/.test(msg)) return 'process';
  return 'unknown';
}
