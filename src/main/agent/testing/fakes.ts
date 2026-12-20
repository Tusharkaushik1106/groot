/**
 * Fakes for developing and testing the agent without the native helper or a model CLI.
 * FakeHelper simulates a tiny desktop (windows + element trees); ScriptedBackend streams
 * canned replies with realistic timing and honours interrupt().
 */
import type {
  AppEntry,
  BackendAvailability,
  BackendId,
  BackendOpenOptions,
  CreateBackend,
  HelperClient,
  HelperEvent,
  InputStep,
  ModelBackend,
  ModelChoice,
  Snapshot,
  SnapshotRequest,
  StepResult,
  TurnInput,
  TurnResult,
  UiElement,
  WaitStableRequest,
  WaitStableResult,
  WindowInfo,
} from '../../../shared/types';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/* ----------------------------- helper --------------------------------------- */

export interface FakeEl {
  role: string;
  name: string;
  value?: string;
  flags?: string;
  rect?: { x: number; y: number; w: number; h: number };
}

export interface FakeWindow {
  hwnd: number;
  title: string;
  process: string;
  pid?: number;
  elevated?: boolean;
  minimized?: boolean;
  els: FakeEl[];
}

export interface FakeTimings {
  snapshotMs: number;
  treeMs: number;
  actMs: number;
  waitMs: number;
}

export type StepHook = (step: InputStep, h: FakeHelper) => Partial<StepResult> | void;

export class FakeHelper implements HelperClient {
  windows: FakeWindow[] = [];
  fg = 0;
  frame = 'f0';
  gen = 0;
  /** gen -> elements as returned (ids) */
  private gens = new Map<number, UiElement[]>();
  steps: InputStep[] = [];
  snapshots: SnapshotRequest[] = [];
  waits: WaitStableRequest[] = [];
  armed = false;
  armHistory: boolean[] = [];
  started = 0;
  apps: AppEntry[] = [
    { name: 'Notepad', target: 'notepad' },
    { name: 'Google Chrome', target: 'chrome' },
    { name: 'Word', target: 'winword' },
    { name: 'WordPad', target: 'wordpad' },
    { name: 'Calculator', target: 'calc' },
  ];
  hooks: StepHook[] = [];
  /** window: launching an app by name opens a window in front. pending: the launch "succeeds" but nothing appears. */
  launchMode: 'window' | 'pending' = 'window';
  /** Simulate the foreground lock: focusWindow succeeds but nothing comes forward. */
  focusBlocked = false;
  private listeners = new Set<(e: HelperEvent) => void>();
  private hwndSeq = 1000;

  constructor(public t: FakeTimings = { snapshotMs: 5, treeMs: 0, actMs: 2, waitMs: 5 }) {}

  addWindow(w: Omit<FakeWindow, 'hwnd'> & { hwnd?: number }, front = true): FakeWindow {
    const win: FakeWindow = { hwnd: w.hwnd ?? ++this.hwndSeq, ...w };
    this.windows.unshift(win);
    if (front) this.setFg(win.hwnd);
    return win;
  }

  setFg(hwnd: number): void {
    this.fg = hwnd;
    const i = this.windows.findIndex((w) => w.hwnd === hwnd);
    if (i > 0) this.windows.unshift(...this.windows.splice(i, 1));
    this.frame = `f${Math.random().toString(36).slice(2, 8)}`;
    this.emit({ event: 'foreground', window: this.info(this.windows[0]) });
  }

  fgWindow(): FakeWindow | undefined {
    return this.windows.find((w) => w.hwnd === this.fg);
  }

  /** Mutates the screen (new frame hash). */
  change(fn?: () => void): void {
    fn?.();
    this.frame = `f${Math.random().toString(36).slice(2, 8)}`;
  }

  private info(w: FakeWindow | undefined): WindowInfo {
    if (!w) return null as unknown as WindowInfo;
    return { hwnd: w.hwnd, title: w.title, process: w.process, pid: w.pid ?? 4242, rect: { x: 0, y: 0, w: 1920, h: 1040 }, minimized: !!w.minimized, foreground: w.hwnd === this.fg, elevated: !!w.elevated };
  }

  emit(e: HelperEvent): void {
    for (const l of this.listeners) l(e);
  }

  async start(): Promise<void> {
    this.started++;
  }

  async snapshot(req: SnapshotRequest): Promise<Snapshot> {
    this.snapshots.push(req);
    const gen = ++this.gen;
    const at = Date.now();
    await sleep(this.t.snapshotMs + (req.tree ? this.t.treeMs : 0));
    const fgw = this.fgWindow();
    const elements: UiElement[] = [];
    if (req.tree && fgw) {
      let id = 1;
      fgw.els.forEach((e, i) => {
        elements.push({
          id: id++,
          role: e.role,
          name: e.name,
          value: e.value,
          rect: e.rect ?? { x: 100 + (i % 10) * 90, y: 100 + Math.floor(i / 10) * 40, w: 80, h: 30 },
          flags: e.flags ?? 'ki',
          hwnd: fgw.hwnd,
        });
      });
    }
    this.gens.set(gen, elements);
    for (const g of [...this.gens.keys()]) if (g < gen - 2) this.gens.delete(g);
    const s: Snapshot = {
      gen,
      at,
      screen: { rect: { x: 0, y: 0, w: 1920, h: 1080 }, scale: 1.25 },
      cursor: { x: 5, y: 5 },
      foreground: fgw ? this.info(fgw) : null,
      windows: this.windows.map((w) => this.info(w)),
      elements,
      treeComplete: true,
      frameHash: this.frame,
      timings: { captureMs: 1, encodeMs: 1, treeMs: 1, totalMs: this.t.snapshotMs },
    };
    if (req.image) {
      const k = req.image.maxEdge / 1920;
      s.image = { base64: 'AAAA', mime: 'image/jpeg', width: Math.round(1920 * k), height: Math.round(1080 * k), region: { x: 0, y: 0, w: 1920, h: 1080 } };
    }
    return s;
  }

  async act(steps: InputStep[], opts?: { signal?: AbortSignal }): Promise<StepResult[]> {
    const out: StepResult[] = [];
    for (const step of steps) {
      if (opts?.signal?.aborted) break;
      await sleep(this.t.actMs);
      if (opts?.signal?.aborted) break;
      this.steps.push(step);
      let r: StepResult = { ok: true, ms: this.t.actMs, detail: step.t };
      if (step.t === 'clickEl' || step.t === 'setValue' || step.t === 'focusEl') {
        const els = this.gens.get(step.gen);
        const el = els?.find((e) => e.id === step.id);
        if (!el) r = { ok: false, code: 'stale_element', error: 'element gone', ms: 1 };
        else r.at = { x: el.rect.x + el.rect.w / 2, y: el.rect.y + el.rect.h / 2 };
      }
      if (step.t === 'focusWindow') {
        const w = this.windows.find((x) => (step.hwnd !== undefined ? x.hwnd === step.hwnd : !!step.match && (x.title.toLowerCase().includes(step.match.toLowerCase()) || x.process.includes(step.match.toLowerCase()))));
        if (!w) r = { ok: false, code: 'not_found', error: 'no such window', ms: 1 };
        else if (!this.focusBlocked) {
          w.minimized = false;
          this.setFg(w.hwnd);
        }
      } else if (step.t === 'windowOp') {
        const w = this.windows.find((x) => x.hwnd === (step.hwnd ?? this.fg));
        if (!w) r = { ok: false, code: 'not_found', error: 'no such window', ms: 1 };
        else if (step.op === 'restore') w.minimized = false;
        else if (step.op === 'minimize') w.minimized = true;
        else if (step.op === 'close') this.windows = this.windows.filter((x) => x !== w);
      } else if (step.t === 'launch') {
        r.detail = `launching ${step.target}`;
        const isApp = !/[:\\/]/.test(step.target);
        if (isApp && this.launchMode === 'window') {
          const base = step.target.replace(/\.exe$/i, '');
          this.addWindow({ title: `Untitled - ${base[0].toUpperCase()}${base.slice(1)}`, process: `${base.toLowerCase()}.exe`, els: [] });
        }
      }
      for (const h of this.hooks) {
        const x = h(step, this);
        if (x) r = { ...r, ...x };
      }
      if (r.ok && step.t !== 'wait') this.change();
      out.push(r);
      if (!r.ok) break;
    }
    return out;
  }

  async waitStable(req: WaitStableRequest): Promise<WaitStableResult> {
    this.waits.push(req);
    await sleep(this.t.waitMs);
    return { stable: true, ms: this.t.waitMs, frameHash: this.frame };
  }

  async listApps(): Promise<AppEntry[]> {
    return this.apps;
  }
  async speak(): Promise<void> {}
  async stopSpeaking(): Promise<void> {}
  async setUserInputWatch(armed: boolean): Promise<void> {
    this.armed = armed;
    this.armHistory.push(armed);
  }
  on(listener: (e: HelperEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async dispose(): Promise<void> {}

  /** Convenience: the default launch behaviour (opening an app adds its window in front). */
  static launchOpens(titles: Record<string, FakeEl[] & { title?: string }>): StepHook {
    return (step, h) => {
      if (step.t === 'launch') {
        const key = Object.keys(titles).find((k) => step.target.toLowerCase().includes(k.toLowerCase()));
        if (key) {
          const els = titles[key];
          h.addWindow({ title: els.title ?? `Untitled - ${key}`, process: `${key.toLowerCase()}.exe`, els });
        }
      }
    };
  }
}

/* ----------------------------- backend -------------------------------------- */

export type Reply = string | ((input: TurnInput, n: number) => string) | { error: NonNullable<TurnResult['error']>; text?: string };

export interface BackendTimings {
  firstTokenMs: number;
  tokensPerSec: number;
  /** Characters per token when chunking the reply. */
  charsPerToken: number;
  /** Extra time to first token per 1k tokens of conversation (latency model; default 0). */
  perKTokMs?: number;
  /** Extra time to first token on the first turn of a conversation (hidden thinking; default 0). */
  firstTurnMs?: number;
}

export class ScriptedBackend implements ModelBackend {
  readonly id: BackendId = 'claude';
  inputs: TurnInput[] = [];
  opened: BackendOpenOptions[] = [];
  warmed = 0;
  resets = 0;
  closed = 0;
  interrupts = 0;
  sendStarts: number[] = [];
  /** Reply cursor; may be shared between backends that read the same script. */
  cursor = { n: 0 };
  /** Conversation size (tokens) for the latency model; reset() clears it. */
  ctxTokens = 0;
  freshConversation = true;
  /** Simulated time to first token of every send. */
  firstTokenLog: number[] = [];
  private inflight: { interrupted: boolean; wake: () => void } | null = null;
  availability: BackendAvailability = { ok: true, version: 'fake', auth: 'subscription' };
  failOpen: string | null = null;

  constructor(
    public replies: Reply[],
    public t: BackendTimings = { firstTokenMs: 20, tokensPerSec: 2000, charsPerToken: 4 },
  ) {}

  async available(): Promise<BackendAvailability> {
    return this.availability;
  }
  async models(): Promise<ModelChoice[]> {
    return [
      { id: 'fake-fast', label: 'Fast', tier: 'fastest' },
      { id: 'fake-mid', label: 'Mid', tier: 'balanced' },
      { id: 'fake-big', label: 'Big', tier: 'smartest' },
    ];
  }
  async open(opts: BackendOpenOptions): Promise<void> {
    if (this.failOpen) throw new Error(this.failOpen);
    this.opened.push(opts);
  }
  async warm(): Promise<void> {
    this.warmed++;
  }
  private wait(ms: number): Promise<void> {
    return new Promise((res) => {
      const t = setTimeout(res, ms);
      if (this.inflight) {
        const f = this.inflight;
        f.wake = () => {
          clearTimeout(t);
          res();
        };
      }
    });
  }
  async send(input: TurnInput, onDelta: (text: string) => void): Promise<TurnResult> {
    if (this.inflight) throw new Error('send already in flight');
    const t0 = Date.now();
    this.sendStarts.push(t0);
    this.inputs.push(input);
    const idx = this.cursor.n++;
    const spec = this.replies[Math.min(idx, this.replies.length - 1)] ?? 'done (no script)';
    const flight = { interrupted: false, wake: () => {} };
    this.inflight = flight;
    try {
      if (typeof spec === 'object') {
        await this.wait(this.t.firstTokenMs);
        if (spec.text) onDelta(spec.text);
        return { text: spec.text ?? '', interrupted: false, firstTokenMs: this.t.firstTokenMs, totalMs: Date.now() - t0, error: spec.error };
      }
      const text = typeof spec === 'function' ? spec(input, idx) : spec;
      // Context model: time to first token grows with the conversation; a fresh one pays first-turn thinking.
      this.ctxTokens += Math.ceil(input.text.length / 4) + (input.image ? 1300 : 0);
      const ft = this.t.firstTokenMs + ((this.t.perKTokMs ?? 0) * this.ctxTokens) / 1000 + (this.freshConversation ? this.t.firstTurnMs ?? 0 : 0);
      this.freshConversation = false;
      this.firstTokenLog.push(Math.round(ft));
      await this.wait(ft);
      let sent = '';
      let first = -1;
      const per = 1000 / this.t.tokensPerSec;
      for (let i = 0; i < text.length && !flight.interrupted; i += this.t.charsPerToken) {
        const chunk = text.slice(i, i + this.t.charsPerToken);
        if (first < 0) first = Date.now() - t0;
        onDelta(chunk);
        sent += chunk;
        if (i + this.t.charsPerToken < text.length) await this.wait(per);
      }
      this.ctxTokens += Math.ceil(sent.length / 4);
      return { text: sent, interrupted: flight.interrupted, firstTokenMs: first, totalMs: Date.now() - t0, usage: { inputTokens: Math.ceil(input.text.length / 4), outputTokens: Math.ceil(sent.length / 4) } };
    } finally {
      this.inflight = null;
    }
  }
  async interrupt(): Promise<void> {
    if (this.inflight) {
      this.interrupts++;
      this.inflight.interrupted = true;
      this.inflight.wake();
    }
  }
  async reset(): Promise<void> {
    this.resets++;
    this.ctxTokens = 0;
    this.freshConversation = true;
  }
  async close(): Promise<void> {
    this.closed++;
  }
}

/** Factory returning one ScriptedBackend per tier (created lazily) so escalation can be tested. */
export function scriptedFactory(byTier: Partial<Record<'fastest' | 'balanced' | 'smartest', Reply[]>>, t?: BackendTimings) {
  const created: ScriptedBackend[] = [];
  let pending: ScriptedBackend | null = null;
  // One reply cursor per script: a tier without its own script continues the fastest script
  // (so an escalation in a test keeps reading the next scripted reply instead of starting over).
  const cursors = new Map<Reply[], { n: number }>();
  const factory: CreateBackend = () => {
    // The tier is only known at open(); wrap to pick the script then.
    const b = new ScriptedBackend([], t);
    const origOpen = b.open.bind(b);
    b.open = async (opts) => {
      b.replies = byTier[opts.tier] ?? byTier.fastest ?? [];
      if (!cursors.has(b.replies)) cursors.set(b.replies, { n: 0 });
      b.cursor = cursors.get(b.replies)!;
      return origOpen(opts);
    };
    created.push(b);
    pending = b;
    return b;
  };
  return { factory, created, get last() { return pending; } };
}
