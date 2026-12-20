/**
 * The task state machine. See docs/ARCHITECTURE.md "How a request flows".
 *
 * submit -> [text fast path] -> [recipe] -> [element fast path] -> model rounds
 * Each model round streams; every completed line executes immediately, in order.
 */
import type {
  AgentController,
  AgentEvent,
  AppEntry,
  BarState,
  BackendId,
  CreateBackend,
  HelperClient,
  HelperEvent,
  Logger,
  ModelBackend,
  OverlayCmd,
  Settings,
  Snapshot,
  SpeedTier,
  TurnInput,
  TurnResult,
  UiElement,
  WindowInfo,
} from '../../shared/types';
import { join } from 'node:path';
import { LineStream, STATE_OPS, TERMINAL_OPS, isRejectedAction, parseLine, peekVerb, quote, type Line, type Target } from './language';
import { ElementRefs, viewFor, type View } from './refs';
import {
  approxTokens,
  buildSystemPrompt,
  formatResults,
  formatState,
  isSparse,
  isVisualRequest,
  selectElements,
  shouldSendDelta,
  type ResultRecord,
} from './prompt';
import { planAction, runPlanned, WAIT_QUIET_MS, type ExecEnv, type OpenPath, type Planned } from './executor';
import { matchFastPath, notInstalledReply, spokenPunctuation } from './fastpath';
import { matchElementCommand } from './elementfast';
import { isNoUtterance, isStopUtterance, isYesUtterance } from './safety';
import { asksForContent, cleanUtterance, isAckOnly, isContinuation, isCorrection, isShowRequest, isWakeOnly, isWriteRequest, mergeUtterances, promisesMore, smallTalkReply, startsWithCommand } from './utterance';
import { buildVocab, cleanName, correctTargets, type Correction } from './correct';
import { confirmAnswer, isContentClause, isContentFree, recognizedCommand, splitClauses, isDangling, isPreamble, matchDispatched, normWords, opensWithRetraction, readyClauses, stableWordCount, startsWithCommandWord, stripLeadingConnective, textFromClause } from './eager';
import { LiveScreen, TREE_OPTS } from './screen';
import { RecipeStore, fillRound, normRequest, resolveSlots, startProc, toRound, type Recipe, type RecipeRound } from './recipes';

/* ----------------------------- constants ------------------------------------ */

export const MAX_ROUNDS = 25;
export const MAX_TASK_MS = 180_000;
export const TURN_TIMEOUT_MS = 60_000;
export const FIRST_TOKEN_TIMEOUT_MS = 30_000;
/** A reset re-pays the first-turn cost (~1 s on Haiku), so only after a long hidden period. */
export const RESET_HIDDEN_MS = 10 * 60_000;
export const CLOSE_HIDDEN_MS = 15 * 60_000;
export const MAX_CONV_TOKENS = 60_000;
/**
 * Conversation tokens (excluding the cached system prompt) after which the next request starts a
 * fresh conversation with a compact memory. Time to first token grows with context (measured
 * ~0.95 s at 19k -> 2.9 s at 72k) while a reset re-pays first-turn thinking; set from agent-sim.
 */
export const CONTEXT_BUDGET = 8_000;
/** Within one task, rounds after which the conversation is reset with a "done so far" summary. */
export const ROUND_RESET = 4;
/** A fragment arriving this soon after the previous request ended (with nothing done) continues it. */
export const MERGE_WINDOW_MS = 4000;
/** How long a dangling fragment ("and I", "open") waits for the rest of the sentence. */
export const PREFIX_MS = 6000;
/** Longest wait at the safety gate for the end of an utterance. */
const UTT_WAIT_MAX_MS = 20000;
/** After an open/focus, the next request's first turn waits up to this long for a usable window. */
export const USABLE_WAIT_MS = 3000;
/** A window with at least this many elements is usable (else: element count stable for USABLE_STABLE_MS). */
const USABLE_ELEMENTS = 12;
const USABLE_STABLE_MS = 300;
/** An answer to Groot's question is accepted this long after it was asked. */
export const ASK_WINDOW_MS = 90_000;
/** A held task resumes on its own if speech never produces a final transcript. */
export const HOLD_MAX_MS = 20_000;
/** Drawings clear themselves after this. */
export const ANNOTATION_TTL_MS = 8000;
/** After dictated text was typed, plain speech this soon after is more text. */
export const DICTATION_WINDOW_MS = 8000;
/** Small talk this soon after the previous request is treated as part of it, not as chat. */
export const SMALLTALK_GAP_MS = 2500;
/** Mid-task conversation reset only past this many tokens (between tasks: CONTEXT_BUDGET). */
export const TASK_CONTEXT_CAP = 40_000;
export const HINTS_CAP = 300;
/** Requests remembered (as one line each) across conversation resets. */
export const MEMORY_ITEMS = 5;
/** Recently named things carried in the memory ("open it", "the other one"). */
export const MENTION_ITEMS = 3;
export const HINTS_DEBOUNCE_MS = 400;
export const WARM_IDLE_MS = 60_000;
export const IDLE_TICK_MS = 3000;
export const SETTLE_TIMEOUT_MS = 1500;
export const SETTLE_WINDOW_TIMEOUT_MS = 4000;
export const QUIET_MIN_MS = 80;
export const QUIET_MAX_MS = 300;
const TIERS: SpeedTier[] = ['fastest', 'balanced', 'smartest'];
/**
 * Attach a screenshot to the first turn of every task on the fastest tier (measured: +~0.1 s on
 * Haiku / Codex luna). Bigger models pay more per image (~+0.6 s on Sonnet): there, only when needed.
 */
export const FIRST_TURN_IMAGE: Record<BackendId, Record<SpeedTier, boolean>> = {
  claude: { fastest: true, balanced: false, smartest: false },
  codex: { fastest: true, balanced: false, smartest: false },
};

const ELEVATED_REPLY = "That window runs as administrator, so I can't control it.";

type CancelReason = 'stop' | 'redirect' | 'pause' | 'barge' | 'discard' | 'dispose' | 'helper' | 'deactivate';
type Source = 'fast' | 'element' | 'recipe' | 'model';
/** '' normal; resume after a pause; answer to Groot's question (no local paths: the text is content, not a command). */
type TaskMode = '' | 'resume' | 'answer';

interface RoundRec {
  line: Line;
  els: Map<number, UiElement>;
}

class Task {
  readonly ac = new AbortController();
  cancelled: CancelReason | null = null;
  done!: Promise<void>;
  // speculation
  speculative: boolean;
  gate: Promise<void> | null = null;
  openGate: (() => void) | null = null;
  gateOpenAt = 0;
  // model
  backend: ModelBackend | null = null;
  tier: SpeedTier;
  escalated = false;
  sending = false;
  disregardNote = false;
  // progress
  rounds = 0;
  step = 0;
  actions = 0;
  executed: string[] = [];
  hadFailure = false;
  secret = false;
  usedCoords = false;
  source: Source = 'model';
  startProc = '';
  // recipe capture
  recipeRounds: RecipeRound[] | null = [];
  curRound: RoundRec[] = [];
  nextWait: string | undefined;
  lastRoundHadAction = false;
  // confirm
  confirm: { id: string; resolve: (ok: boolean) => void } | null = null;
  modelConfirm: string | null = null;
  approvedTurn = false;
  armed = false;
  finished = false;
  // timings
  firstFeedbackAt = 0;
  firstActionAt = 0;
  replyAt = 0;
  firstTokenMs = -1;
  snapMs = 0;
  actMs = 0;
  waitMs = 0;
  inTok = 0;
  outTok = 0;
  images = 0;
  turns = 0;
  specSavedMs = 0;
  /** Each `open` of an app and how it ended (focused-existing / launched / unconfirmed). */
  opens: Array<{ name: string; path: OpenPath }> = [];
  reply = '';
  /** The model's last `ask` question, if the task ended asking. */
  asked = '';
  /** Utterances merged into this request (1 = a single utterance). */
  merged = 1;
  /** Misheard-name corrections applied to the request ("notebad→Notepad"). */
  corrected: string[] = [];
  /** The model conversation was reset for this task (context budget / long task). */
  reset = false;
  /** The transcript before correction, when corrected. */
  heard = '';
  /** This task typed dictated text (following utterances may continue the dictation). */
  dictation = false;
  /** The request was spoken (not typed). */
  voice = false;
  /** Held while the user speaks: nothing executes until released (speech may be an ack) or cancelled. */
  hold: Promise<void> | null = null;
  releaseHold: (() => void) | null = null;
  /**
   * What started it: recognition (a complete fast-path command seen in a partial), clause (a leading
   * clause of a longer partial), tentative (speech probably ended), final; revised = kept after a revision.
   */
  eager: '' | 'recognition' | 'clause' | 'tentative' | 'final' | 'revised' = '';
  /** Time spent waiting for opened apps' windows (ms). */
  openWait = 0;
  /** Waiting at the safety gate for the user to finish speaking. */
  riskWait = false;

  constructor(
    readonly id: number,
    public request: string,
    public t0: number,
    tier: SpeedTier,
    speculative: boolean,
  ) {
    this.tier = tier;
    this.speculative = speculative;
    if (speculative) {
      this.gate = new Promise<void>((res) => {
        this.openGate = () => {
          this.gateOpenAt = Date.now();
          this.openGate = null;
          res();
        };
      });
    }
  }
  userTexts: string[] = [];
}

interface TurnOut {
  records: ResultRecord[];
  skipped: string[];
  bad: string[];
  end: Line | null;
  failed: { src: string; note: string; code: string } | null;
  denied: string | null;
  elevated: boolean;
  actions: number;
  stateChanged: boolean;
  result?: TurnResult;
  timedOut?: boolean;
}

function newOut(): TurnOut {
  return { records: [], skipped: [], bad: [], end: null, failed: null, denied: null, elevated: false, actions: 0, stateChanged: false };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function normUtter(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function nextTier(t: SpeedTier): SpeedTier | null {
  const i = TIERS.indexOf(t);
  return i >= 0 && i < TIERS.length - 1 ? TIERS[i + 1] : null;
}

function targetsOf(l: Line): Target[] {
  switch (l.op) {
    case 'click':
      return [l.target];
    case 'type':
    case 'scroll':
      return l.target ? [l.target] : [];
    case 'set':
      return [{ kind: 'el', ref: l.ref }];
    case 'drag':
      return [l.from, l.to];
    case 'mark':
      return l.to ? [l.target, l.to] : [l.target];
    default:
      return [];
  }
}

/** "Opened Discord." becomes "Brought Discord to the front." when Discord was already running. */
export function truthfulOpenReply(reply: string, opens: Array<{ name: string; path: OpenPath }>): string {
  let r = reply;
  for (const o of opens) {
    if (o.path !== 'focused-existing' || !o.name) continue;
    const esc = o.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    r = r.replace(new RegExp(`\\bOpened ${esc}\\b`, 'i'), `Brought ${o.name} to the front`);
  }
  return r;
}

/** Steps that only prepare (fill, scroll, focus, wait, draw) and cannot commit anything by themselves. */
function isPrepAction(l: Line, plan: Planned): boolean {
  if (plan.risk) return false;
  switch (l.op) {
    case 'set':
    case 'type':
      return l.then !== 'enter';
    case 'scroll':
    case 'focus':
    case 'wait':
    case 'mark':
      return true;
    default:
      return false;
  }
}

/**
 * What a turn looks like in the debug log. Screen text is not written to disk unless
 * GROOT_DEBUG_TURNS=1: by default only the request line and counts.
 */
export function turnLogText(text: string, hasImage: boolean): string {
  if (process.env.GROOT_DEBUG_TURNS === '1') return text.slice(0, 8000);
  const lines = text.split('\n');
  const req = lines.find((l) => /^(Request:|Still working on:)/.test(l)) ?? '';
  const elements = lines.filter((l) => /^\d+ \w+/.test(l)).length;
  const results = lines.filter((l) => /^(ok|FAILED) /.test(l)).length;
  return `${clip(req, 160)} [elements=${elements} results=${results} image=${hasImage ? 'yes' : 'no'}]`;
}

const VERB_STATUS: Record<string, string> = {
  click: 'Clicking…', dclick: 'Clicking…', rclick: 'Clicking…', type: 'Typing…', set: 'Filling in…', key: 'Pressing keys…',
  scroll: 'Scrolling…', drag: 'Dragging…', open: 'Opening…', focus: 'Switching…', window: 'Arranging windows…', wait: 'Waiting…',
  box: 'Pointing it out…', circle: 'Pointing it out…', arrow: 'Pointing it out…', label: 'Pointing it out…', confirm: 'Checking with you…',
};

const noopLog: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export interface AgentDeps {
  helper: HelperClient;
  createBackend: CreateBackend;
  settings: Settings;
  log?: Logger;
  userDataDir?: string;
  /** Process id that owns Groot's own windows (default: this process). */
  ownPid?: number;
  /** Conversation token budget before a reset between tasks (default CONTEXT_BUDGET; simulator sweeps it). */
  contextBudget?: number;
  /** How long a launched app may take to show its window (default OPEN_VERIFY_MS; tests shorten it). */
  openVerifyMs?: number;
  /** Cap on waiting for a just-opened window to become usable before a queued request's first turn. */
  usableWaitMs?: number;
}

/** A clause dispatched before the end of the utterance. */
interface EagerRef {
  task: Task | null;
  cancelled: boolean;
}

/** The utterance in progress. */
interface Utt {
  startedAt: number;
  prev: string;
  /** Normalised words of each dispatched (or silently consumed) clause, in order. */
  dispatched: string[][];
  refs: Array<EagerRef | null>;
  /** No more eager dispatch for this utterance (revised, retraction, content clause …). */
  stopped: boolean;
  firstReadyAt: number;
  ended: boolean;
  done: Promise<void>;
  end: () => void;
}

/** What the previous request did, for continuation merging and answers to questions. */
interface LastTask {
  /** It typed dictated text: following plain speech continues the dictation. */
  dictating: boolean;
  request: string;
  endedAt: number;
  executed: string[];
  actions: number;
  asked: string;
  cancelled: CancelReason | null;
  merged: number;
  reply: string;
}

export interface AgentStats {
  requests: number;
  fast: number;
  element: number;
  recipe: number;
  model: number;
  specStarted: number;
  specUsed: number;
  specDiscarded: number;
  specSavedMs: number;
  escalations: number;
  lastLog: string;
}

/* ----------------------------- the agent ------------------------------------ */

export class Agent implements AgentController {
  private settings: Settings;
  private readonly helper: HelperClient;
  private readonly createBackend: CreateBackend;
  private readonly log: Logger;
  private readonly ownPid: number;
  private listeners = new Set<(e: AgentEvent) => void>();
  private bar: BarState;

  private backend: ModelBackend | null = null;
  private backendKey = '';
  private opening: Promise<void> | null = null;
  private lastBackendUse = 0;
  private refs = new ElementRefs();
  private lastFgSent: number | null = null;
  private lastCoordsSent = false;
  private view: View | null = null;
  private convTokens = 0;
  private notes: string[] = [];
  private disregardPending = false;

  readonly screen: LiveScreen;
  private apps: AppEntry[] = [];
  private appsLoading: Promise<void> | null = null;
  readonly recipes: RecipeStore;
  private ownHwnds = new Set<number>();
  private fgNow: WindowInfo | null = null;
  private lastExternalFg: WindowInfo | null = null;
  private quietByProc = new Map<string, number>();

  private task: Task | null = null;
  private paused: { request: string; userTexts: string[] } | null = null;
  private taskSeq = 0;
  private confirmSeq = 0;
  private spec: { text: string; task: Task; startedAt: number } | null = null;
  private bargeNote = '';
  private lastTask: LastTask | null = null;
  /** The last few things named or acted on (files, apps, elements). */
  private mentions: string[] = [];
  /** Bumped by a spoken "stop": queued commands waiting behind a task are dropped. */
  private epoch = 0;
  /** Commands waiting behind the running task. */
  private queued = 0;
  /** When the previous utterance was submitted (small talk seconds after it is a continuation). */
  private lastUtteranceAt = 0;
  /** The utterance in progress (speechStarted .. submit / discard), for eager clauses and risky waits. */
  private utt: Utt | null = null;
  /** A dangling fragment ("and I", "open") kept as the start of the next utterance. */
  private prefix: { text: string; at: number } | null = null;
  /** Compact plain-text memory carried across conversation resets. */
  private memory: string[] = [];
  private readonly contextBudget: number;
  private readonly openVerifyMs: number | undefined;
  private readonly usableWaitMs: number;
  /** A window was just opened / focused: the next request's first turn waits until it is usable. */
  private justOpened: { at: number; proc: string; task: number } | null = null;
  private annotTimer: ReturnType<typeof setTimeout> | null = null;
  private hintsTimer: ReturnType<typeof setTimeout> | null = null;
  private lastHints = '';
  private chain: Promise<void> = Promise.resolve();
  private active = false;
  private helperStarted: Promise<void> | null = null;
  private helperDead = false;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private hiddenTimers: Array<ReturnType<typeof setTimeout>> = [];
  private unsub: (() => void) | null = null;
  private disposed = false;
  readonly stats: AgentStats = { requests: 0, fast: 0, element: 0, recipe: 0, model: 0, specStarted: 0, specUsed: 0, specDiscarded: 0, specSavedMs: 0, escalations: 0, lastLog: '' };

  constructor(deps: AgentDeps) {
    this.settings = { ...deps.settings };
    this.helper = deps.helper;
    this.createBackend = deps.createBackend;
    this.log = deps.log ?? noopLog;
    this.ownPid = deps.ownPid ?? process.pid;
    this.contextBudget = deps.contextBudget ?? CONTEXT_BUDGET;
    this.openVerifyMs = deps.openVerifyMs;
    this.usableWaitMs = deps.usableWaitMs ?? USABLE_WAIT_MS;
    this.bar = { phase: 'idle', backend: this.settings.backend, tier: this.settings.tier, micOn: false };
    this.screen = new LiveScreen(this.helper, this.log, (s) => this.onSnapshot(s));
    const dir = deps.userDataDir ?? (process.env.APPDATA ? join(process.env.APPDATA, 'Groot') : null);
    this.recipes = new RecipeStore(dir ? join(dir, 'recipes.json') : null, this.log);
    try {
      this.unsub = this.helper.on((e) => this.onHelperEvent(e));
    } catch (err) {
      this.log.warn('agent: helper.on failed', String(err));
    }
  }

  /* ----------------------------- events / state ----------------------------- */

  on(listener: (e: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: AgentEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        this.log.warn('agent: listener threw', String(err));
      }
    }
  }

  getState(): BarState {
    return { ...this.bar };
  }

  private set(patch: Partial<BarState>): void {
    this.bar = { ...this.bar, ...patch };
    for (const k of Object.keys(patch) as Array<keyof BarState>) if (patch[k] === undefined) delete this.bar[k];
    this.emit({ event: 'state', state: { ...this.bar } });
  }

  private overlay(cmd: OverlayCmd): void {
    // Action markers (pointer, ripple, highlight) only when the user turned them on.
    if (!this.settings.showActions && (cmd.t === 'pointer' || cmd.t === 'click' || cmd.t === 'highlight' || cmd.t === 'pointerVisible')) return;
    if (cmd.t === 'annotate') {
      // Every drawing clears itself.
      if (this.annotTimer) clearTimeout(this.annotTimer);
      this.annotTimer = setTimeout(() => this.clearAnnotations(), ANNOTATION_TTL_MS);
      (this.annotTimer as { unref?: () => void }).unref?.();
    }
    this.emit({ event: 'overlay', cmd });
  }

  /** Removes drawings: next request, stop, deactivate, or after ANNOTATION_TTL_MS. */
  private clearAnnotations(): void {
    if (this.annotTimer) clearTimeout(this.annotTimer);
    this.annotTimer = null;
    this.emit({ event: 'overlay', cmd: { t: 'clear', what: 'annotations' } });
  }

  /* ----------------------------- vocabulary / hints ---------------------------- */

  /** Names the user is likely to say: apps, windows, on-screen elements. */
  private vocabulary(): { apps: string[]; windows: Array<{ title: string; process: string }>; elements: string[] } {
    const snap = this.screen.current;
    const windows = (snap?.windows ?? []).filter((w) => !this.isOwnHwnd(w.hwnd)).map((w) => ({ title: w.title, process: w.process }));
    const elements: string[] = [];
    for (const e of snap?.elements ?? []) {
      const n = (e.name || '').replace(/\s+/g, ' ').trim();
      if (n && n.length <= 40 && n.split(' ').length <= 5 && !/p/.test(e.flags) && !this.isOwnHwnd(e.hwnd)) elements.push(n);
    }
    return { apps: this.apps.map((a) => a.name), windows, elements };
  }

  private correctRequest(text: string): { text: string; corrections: Correction[] } {
    const v = this.vocabulary();
    // Only target spans (what follows open / go to / switch to / click …) are ever corrected.
    return correctTargets(text, buildVocab(v.apps, v.windows, v.elements));
  }

  /** Debounced `hints` event for the voice engine, only when the phrase list changed. */
  private scheduleHints(): void {
    if (this.hintsTimer || this.disposed) return;
    this.hintsTimer = setTimeout(() => {
      this.hintsTimer = null;
      const v = this.vocabulary();
      const out: string[] = ['Groot'];
      const seen = new Set<string>(['groot']);
      const add = (p: string) => {
        const t = cleanName(p);
        const k = t.toLowerCase();
        if (!t || t.length > 40 || seen.has(k) || out.length >= HINTS_CAP) return;
        seen.add(k);
        out.push(t);
      };
      for (const w of v.windows) {
        add(w.process.replace(/\.exe$/i, ''));
        for (const part of w.title.split(/\s+[-|—–]\s+|\s*\|\s*/)) if (part.split(' ').length <= 4) add(part);
      }
      for (const e of v.elements) add(e);
      for (const a of [...v.apps].sort((x, y) => x.length - y.length).slice(0, 120)) add(a);
      const key = out.join('\n');
      if (key === this.lastHints) return;
      this.lastHints = key;
      this.emit({ event: 'hints', phrases: out });
    }, HINTS_DEBOUNCE_MS);
    (this.hintsTimer as { unref?: () => void }).unref?.();
  }

  private speak(text: string): void {
    if (this.settings.speakReplies && text) this.emit({ event: 'speak', text });
  }

  private feedback(task: Task): void {
    if (!task.firstFeedbackAt && !this.isHeld(task)) task.firstFeedbackAt = Date.now();
  }

  private isHeld(task: Task): boolean {
    return !!task.openGate;
  }

  /* ----------------------------- helper events ------------------------------ */

  private onSnapshot(s: Snapshot): void {
    for (const w of s.windows) if (w.pid === this.ownPid) this.ownHwnds.add(w.hwnd);
    if (s.foreground) this.noteForeground(s.foreground);
    if (s.elements.length) this.scheduleHints();
  }

  private noteForeground(w: WindowInfo | null): void {
    this.fgNow = w;
    if (w && w.pid === this.ownPid) this.ownHwnds.add(w.hwnd);
    if (w && !this.isOwnHwnd(w.hwnd)) this.lastExternalFg = w;
  }

  private isOwnHwnd = (hwnd: number): boolean => this.ownHwnds.has(hwnd);

  private onHelperEvent(e: HelperEvent): void {
    if (e.event === 'foreground') {
      this.noteForeground(e.window);
      if (this.active && !this.task) this.screen.refreshSoon(60);
    } else if (e.event === 'userInput') {
      const t = this.task;
      if (!t || !t.armed || t.cancelled || t.finished || !this.settings.pauseOnUserInput) return;
      if (this.bar.phase !== 'acting' && this.bar.phase !== 'thinking') return;
      this.log.info(`agent: user input (${e.kind}) - pausing`);
      this.paused = { request: t.request, userTexts: t.userTexts };
      void this.cancelTask(t, 'pause');
      this.set({ phase: 'paused', status: 'Paused - you took over. Resume when ready.' });
    } else if (e.event === 'exit') {
      this.helperDead = true;
      this.helperStarted = null;
      this.screen.invalidate();
      const t = this.task;
      if (t && !t.finished) {
        void this.cancelTask(t, 'helper');
        this.set({ phase: 'error', error: 'The screen helper stopped. It will restart on your next request.', status: undefined });
      }
    }
  }

  private ensureHelper(): Promise<void> {
    if (!this.helperStarted) {
      const p = this.helper.start().then(() => {
        this.helperDead = false;
      });
      this.helperStarted = p;
      p.catch(() => {
        if (this.helperStarted === p) this.helperStarted = null;
      });
    }
    return this.helperStarted;
  }

  private loadApps(): void {
    if (this.appsLoading || this.apps.length) return;
    this.appsLoading = this.ensureHelper()
      .then(() => this.helper.listApps())
      .then((a) => {
        this.apps = a;
        this.scheduleHints();
      })
      .catch((e) => this.log.debug('agent: listApps failed', String(e)))
      .finally(() => {
        this.appsLoading = null;
      });
  }

  /* ----------------------------- backend ------------------------------------ */

  private keyFor(s: Settings): string {
    return `${s.backend}|${s.tier}|${s.models[s.backend] ?? ''}|${s.review === 'never' ? 'pre' : ''}|${s.customInstructions}`;
  }

  /** A new conversation: element refs restart; notes about recent local actions are kept unless `forget`. */
  private resetConversationState(forget = false): void {
    this.refs.reset();
    this.lastFgSent = null;
    this.lastCoordsSent = false;
    this.view = null;
    this.convTokens = 0;
    this.disregardPending = false;
    if (forget) this.notes = [];
  }

  /** Opens (or reuses) the backend for the current settings. Rejects with an actionable message. */
  private async ensureBackend(): Promise<ModelBackend> {
    const key = this.keyFor(this.settings);
    if (!this.backend || this.backendKey !== key) {
      const old = this.backend;
      if (old) void old.close().catch(() => {});
      const b = this.createBackend(this.settings.backend, { log: this.log });
      this.backend = b;
      this.backendKey = key;
      this.resetConversationState();
      const p = b.open({ system: buildSystemPrompt(this.settings.customInstructions, { preapproved: this.settings.review === 'never' }), tier: this.settings.tier, model: this.settings.models[this.settings.backend] });
      this.opening = p;
      p.then(
        () => {
          if (this.backend === b) {
            void b.warm().catch(() => {});
            if (b.resolvedModel) this.set({ model: b.resolvedModel });
            else void b.models().then((ms) => {
              const id = this.settings.models[this.settings.backend];
              const m = ms.find((x) => (id ? x.id === id : x.tier === this.settings.tier));
              if (m && this.backend === b) this.set({ model: m.id });
            }).catch(() => {});
          }
        },
        () => {},
      );
    }
    const b = this.backend;
    try {
      await this.opening;
    } catch (err) {
      if (this.backend === b) {
        this.backend = null;
        this.backendKey = '';
      }
      let reason = '';
      try {
        const av = await b.available();
        if (!av.ok) reason = av.reason ?? '';
      } catch {
        /* never throws by contract */
      }
      throw new Error(reason || `Could not start ${this.settings.backend === 'claude' ? 'Claude' : 'Codex'}: ${(err as Error)?.message ?? err}`);
    }
    return b;
  }

  private warmIfIdle(): void {
    const b = this.backend;
    if (!b || this.task) return;
    if (Date.now() - this.lastBackendUse > WARM_IDLE_MS) {
      this.lastBackendUse = Date.now();
      void b.warm().catch(() => {});
    }
  }

  /* ----------------------------- controller API ----------------------------- */

  activate(): void {
    if (this.disposed) return;
    this.active = true;
    for (const t of this.hiddenTimers) clearTimeout(t);
    this.hiddenTimers = [];
    void this.ensureHelper()
      .then(() => {
        this.loadApps();
        this.screen.refreshSoon(0);
      })
      .catch((e) => this.log.warn('agent: helper start failed', String(e)));
    if (!this.backend || this.backendKey !== this.keyFor(this.settings)) {
      this.ensureBackend().catch((e) => this.log.warn('agent: backend open failed', String(e)));
    } else if (!this.task) {
      this.lastBackendUse = Date.now();
      void this.backend.warm().catch(() => {});
    }
    if (!this.idleTimer) {
      this.idleTimer = setInterval(() => {
        if (this.active && !this.task && !this.helperDead && this.helperStarted) this.screen.refreshSoon(0);
      }, IDLE_TICK_MS);
      (this.idleTimer as { unref?: () => void }).unref?.();
    }
  }

  deactivate(): void {
    this.active = false;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
    this.screen.cancelSoon();
    this.discardSpec('deactivate');
    if (this.task && !this.task.finished) {
      void this.cancelTask(this.task, 'deactivate');
      this.set({ phase: 'idle', status: undefined });
    }
    this.overlay({ t: 'clear', what: 'transient' });
    this.clearAnnotations();
    this.hiddenTimers.push(
      setTimeout(() => {
        if (this.active || this.task) return;
        if (this.backend) void this.backend.reset().catch(() => {});
        this.resetConversationState(true);
      }, RESET_HIDDEN_MS),
      setTimeout(() => {
        if (this.active || this.task) return;
        const b = this.backend;
        this.backend = null;
        this.backendKey = '';
        if (b) void b.close().catch(() => {});
      }, CLOSE_HIDDEN_MS),
    );
    for (const t of this.hiddenTimers) (t as { unref?: () => void }).unref?.();
  }

  speechStarted(): void {
    if (this.disposed) return;
    if (this.spec) this.discardSpec('barge');
    this.beginUtterance();
    const t = this.task;
    // Speech no longer pauses a running task: most of it is the next command, which queues.
    // Only a stop / retraction opener holds it (see speechPartial); a confirm waits anyway.
    if (t && !t.finished && t.replyAt) void this.cancelTask(t, 'barge');
    if (this.bar.phase !== 'confirm') this.set({ phase: 'listening', partial: undefined, status: undefined, error: undefined });
    if (this.active && this.helperStarted) this.screen.refreshSoon(0);
    this.warmIfIdle();
  }

  private beginUtterance(): Utt {
    this.utt?.end();
    let end = () => {};
    const done = new Promise<void>((res) => {
      end = res;
    });
    const u: Utt = { startedAt: Date.now(), prev: '', dispatched: [], refs: [], stopped: false, firstReadyAt: 0, ended: false, done, end: () => {} };
    u.end = () => {
      if (u.ended) return;
      u.ended = true;
      if (this.utt === u) this.utt = null;
      end();
    };
    this.utt = u;
    return u;
  }

  private holdTask(t: Task): void {
    if (t.hold) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    t.hold = new Promise<void>((res) => {
      t.releaseHold = () => {
        if (timer) clearTimeout(timer);
        t.hold = null;
        t.releaseHold = null;
        res();
      };
    });
    timer = setTimeout(() => t.releaseHold?.(), HOLD_MAX_MS);
    (timer as { unref?: () => void }).unref?.();
  }

  /** Speech turned out to be nothing (filler, wake word, discard): the held task carries on. */
  private releaseHeld(): boolean {
    const t = this.task;
    if (t && !t.finished && t.releaseHold) {
      t.releaseHold();
      this.set({ phase: t.actions ? 'acting' : 'thinking', partial: undefined });
      return true;
    }
    return false;
  }

  speechPartial(text: string, stableChars?: number): void {
    if (this.disposed) return;
    if (this.spec && normUtter(text) !== normUtter(this.spec.text)) this.discardSpec('barge');
    if (this.bar.phase === 'listening' || this.bar.phase === 'idle' || this.bar.phase === 'done') this.set({ phase: 'listening', partial: text });
    const u = this.utt ?? this.beginUtterance();
    const stable = stableWordCount(u.prev, text, stableChars);
    u.prev = text;
    const cur = this.task;
    const lead = cleanUtterance(text);
    // "No…", "wait…", "stop…": hold the running task until the utterance is understood.
    if (cur && !cur.finished && !cur.confirm && stable >= 1 && opensWithRetraction(lead) && !cur.hold) {
      this.log.info('agent: hold (retraction)');
      this.holdTask(cur);
    }
    if (this.settings.eager) this.eagerClauses(u, text, stable);
  }

  /** Dispatches complete leading clauses of the live transcript while the user is still speaking. */
  private eagerClauses(u: Utt, text: string, stable: number): void {
    if (u.stopped) return;
    const cur = this.task;
    const lead = cleanUtterance(text);
    if (!u.dispatched.length) {
      // Not for answers, dictation, approvals, corrections or a write request still waiting for its text.
      if (
        this.pendingAsk() ||
        (cur && !cur.finished && (cur.confirm || (isWriteRequest(cur.request) && !cur.executed.some((e) => /^(type|set)\b/.test(e))))) ||
        this.dictationContext(text) ||
        opensWithRetraction(lead) ||
        isCorrection(lead)
      ) {
        return;
      }
    }
    const prefix = this.prefix && Date.now() - this.prefix.at < PREFIX_MS ? this.prefix.text : '';
    for (const c of readyClauses(text, stable, u.dispatched.length)) {
      const k = u.dispatched.length;
      let req = k === 0 ? cleanUtterance(c.text) : stripLeadingConnective(c.text);
      req = req.replace(/[,;.!?]+$/, '').trim();
      if (k === 0 && (!req || isAckOnly(c.text) || isWakeOnly(c.text) || isPreamble(req))) {
        // A lead-in ("You know what?"): consumed, never run.
        u.dispatched.push(normWords(c.text));
        u.refs.push(null);
        continue;
      }
      // The first real clause takes a kept fragment in front ("open" … "slack and go to general").
      const first = u.refs.every((r) => r === null);
      if (first && prefix && !isContentFree(prefix)) req = `${prefix} ${req}`;
      if (!startsWithCommandWord(req)) {
        u.stopped = true;
        return;
      }
      if (first && prefix) this.prefix = null;
      this.dispatchEager(u, c.text, req, 'clause');
    }
    if (u.stopped) return;
    // Recognition: the trailing clause is a complete command by itself ("groot open discord", "scroll
    // down"): start it now, without waiting for a following word, the tentative or the final.
    const clauses = splitClauses(text);
    const k = u.dispatched.length;
    if (k !== clauses.length - 1) return;
    const c = clauses[k];
    let req = (k === 0 ? cleanUtterance(c.text) : stripLeadingConnective(c.text)).replace(/[,;.!?]+$/, '').trim();
    const first = u.refs.every((r) => r === null);
    if (first && prefix && !isContentFree(prefix)) req = `${prefix} ${req}`;
    if (!req || !recognizedCommand(req, this.knownNames()) || !matchFastPath(req, this.fastCtx(true))) return;
    if (first && prefix) this.prefix = null;
    this.dispatchEager(u, c.text, req, 'recognition');
  }

  /** Starts one clause of the live transcript through the normal submit path (queue, fast paths, model). */
  private dispatchEager(u: Utt, clauseText: string, req: string, kind: 'clause' | 'recognition' | 'tentative'): void {
    const ref: EagerRef = { task: null, cancelled: false };
    const k = u.dispatched.length;
    u.dispatched.push(normWords(clauseText));
    u.refs.push(ref);
    const at = Date.now();
    if (!u.firstReadyAt) u.firstReadyAt = at;
    this.log.info(`agent: eager ${kind} ${k + 1} "${clip(req, 40)}" (${at - u.startedAt}ms into speech)`);
    this.chain = this.chain.then(() => this.handleSubmit(req, 'voice', at, { eager: ref, eagerKind: kind })).catch((e) => this.log.error('agent: eager submit failed', String(e)));
  }

  /** Installed app names and running window processes, for recognising complete "open X" commands. */
  private knownNames(): string[] {
    const out = this.apps.map((a) => a.name);
    for (const w of this.screen.current?.windows ?? []) if (!this.isOwnHwnd(w.hwnd)) out.push(w.process.replace(/.exe$/i, ''));
    return out;
  }

  speechTentative(text: string): void {
    if (this.disposed || !this.settings.speculate || !text.trim()) return;
    if (this.task && !this.task.finished) return;
    if (this.utt?.dispatched.length) return; // eager clauses already running: the rest queues behind them
    if (this.spec) {
      if (normUtter(this.spec.text) === normUtter(text)) return;
      this.discardSpec('barge');
    }
    if (isStopUtterance(text) || isYesUtterance(text) || isNoUtterance(text)) return;
    // Fillers, wake words, small talk, answers and fragments are resolved at submit, never speculated.
    if (isAckOnly(text) || isWakeOnly(text) || smallTalkReply(text) || this.pendingAsk() || this.mergeable(text) || this.dictationContext(text)) return;
    const req = cleanUtterance(text);
    if (!req || isDangling(req) || (this.prefix && Date.now() - this.prefix.at < PREFIX_MS)) return;
    // Local commands: run them now (eager), never speculate a model call for them.
    if (matchFastPath(req, this.fastCtx(true))) {
      const u = this.utt;
      if (this.settings.eager && u && !u.stopped && splitClauses(text).length === 1 && !isContentClause(req) && !opensWithRetraction(req) && !isCorrection(req)) this.dispatchEager(u, text, req, 'tentative');
      return;
    }
    const task = this.newTask(req, true);
    this.spec = { text, task, startedAt: Date.now() };
    this.stats.specStarted++;
    this.task = task;
    this.set({ status: 'Thinking…' });
    this.clearAnnotations();
    task.done = this.runTask(task, '', this.paused ? this.pausedNote() : '');
  }

  speechDiscarded(): void {
    this.discardSpec('barge');
    this.utt?.end();
    this.releaseHeld();
    if (this.bar.phase === 'listening') this.set({ phase: this.task ? this.bar.phase : 'idle', partial: undefined });
  }

  /** Groot's last output was a question asked recently and still unanswered. */
  private pendingAsk(): LastTask | null {
    const l = this.lastTask;
    return l && l.asked && Date.now() - l.endedAt < ASK_WINDOW_MS && !(this.task && !this.task.finished) ? l : null;
  }

  /**
   * The previous request this utterance would extend: only when that request was itself a
   * dangling fragment and nothing has run for it yet. Everything else queues.
   */
  private mergeable(text: string): { request: string; executed: string[]; merged: number } | null {
    const cur = this.task;
    if (cur && !cur.finished && !cur.speculative && !cur.replyAt) {
      return isDangling(cur.request) && cur.actions === 0 && isContinuation(cur.request, text) ? { request: cur.request, executed: cur.executed, merged: cur.merged } : null;
    }
    const l = this.lastTask;
    if (!l || l.asked || l.actions > 0 || Date.now() - l.endedAt > MERGE_WINDOW_MS) return null;
    return isDangling(l.request) && isContinuation(l.request, text) ? { request: l.request, executed: l.executed, merged: l.merged } : null;
  }

  submit(text: string, source: 'voice' | 'typed'): void {
    if (this.disposed) return;
    let t = text.trim();
    const u = source === 'voice' ? this.utt : null;
    if (!t) {
      u?.end();
      return;
    }
    const at = Date.now();
    const cur = this.task;
    const said = cleanUtterance(t) || t;
    // Answers to an approval are handled here, synchronously, so they never queue behind anything.
    if (cur?.confirm) {
      const a = isYesUtterance(t) ? true : isNoUtterance(t) ? false : confirmAnswer(said);
      if (a !== null) {
        u?.end();
        return this.resolveConfirm(cur.confirm.id, a);
      }
    }
    // A risky step waiting for the end of this utterance: "don't" / "no" cancels it here.
    if (cur && !cur.finished && cur.riskWait && confirmAnswer(said) === false) {
      this.log.info('agent: risky step cancelled by voice');
      void this.cancelTask(cur, 'stop');
      this.set({ phase: 'idle', status: 'Cancelled.', partial: undefined });
      u?.end();
      return;
    }
    if (isStopUtterance(t) || isStopUtterance(said)) {
      // A spoken "stop" never waits in the queue: cancel now, drop queued commands.
      this.epoch++;
      for (const r of u?.refs ?? []) if (r) r.cancelled = true;
      if (cur && !cur.finished) void this.cancelTask(cur, 'stop');
    }
    let note = '';
    if (u?.dispatched.length) {
      // Clauses already dispatched while the user spoke: submit only the rest, never a clause twice.
      const full = t;
      const { clauses, matched } = matchDispatched(full, u.dispatched);
      let from = matched;
      for (let k = matched; k < u.dispatched.length; k++) {
        const r = u.refs[k];
        if (!r) {
          if (k === from) from = k + 1; // a consumed lead-in
          continue;
        }
        const tk = r.task;
        if (!tk || (!tk.finished && tk.actions === 0)) {
          r.cancelled = true;
          if (tk) void this.cancelTask(tk, 'redirect');
          this.log.info(`agent: eager clause ${k + 1} revised before it acted: cancelled`);
        } else {
          tk.eager = 'revised';
          this.log.info(`agent: eager clause ${k + 1} revised after it acted: eager=revised`);
          if (k === from) from = k + 1;
        }
      }
      t = textFromClause(full, clauses, from);
      u.end();
      if (!t) {
        this.releaseHeld();
        return;
      }
      t = stripLeadingConnective(t);
      note = `(This is the rest of a longer spoken request: "${clip(full, 200)}". The earlier part is already being done; do not repeat it.)`;
    } else u?.end();
    // Speculation hit: release the held actions right now.
    const sp = this.spec;
    if (!note && sp && source === 'voice' && normUtter(t) === normUtter(sp.text) && !sp.task.cancelled) {
      this.spec = null;
      const task = sp.task;
      task.speculative = false;
      task.t0 = at;
      const saved = at - sp.startedAt;
      task.specSavedMs = saved;
      task.eager = 'tentative';
      this.stats.specUsed++;
      this.stats.specSavedMs += saved;
      this.stats.requests++;
      this.paused = null;
      this.set({ phase: 'thinking', request: task.request, partial: undefined, status: this.bar.status ?? 'Thinking…', reply: undefined, error: undefined, step: 0 });
      this.clearAnnotations();
      task.openGate?.();
      return;
    }
    const final = t;
    this.chain = this.chain.then(() => this.handleSubmit(final, source, at, note ? { note } : {})).catch((e) => this.log.error('agent: submit failed', String(e)));
  }

  private async handleSubmit(text: string, source: 'voice' | 'typed', at: number, opts: { eager?: EagerRef; eagerKind?: 'clause' | 'recognition' | 'tentative'; note?: string; noPrefix?: boolean } = {}): Promise<void> {
    if (opts.eager?.cancelled) return;
    if (this.spec) this.discardSpec('discard');
    let note = '';
    const cur = this.task;
    if (isStopUtterance(text) || isStopUtterance(cleanUtterance(text))) {
      if (cur && !cur.finished) await this.cancelTask(cur, 'stop');
      this.paused = null;
      this.overlay({ t: 'clear', what: 'all' });
      this.clearAnnotations();
      this.set({ phase: 'idle', status: 'Stopped.', request: undefined, confirm: undefined, partial: undefined });
      return;
    }
    const ask = this.pendingAsk();
    // The wake phrase alone, or "yeah" / "hmm" with nothing pending: keep going, no model call, no cancel.
    if (isWakeOnly(text) || (isAckOnly(text) && !ask)) {
      this.log.info(`agent: ignored filler "${clip(text, 30)}"`);
      if (!this.releaseHeld()) this.set({ phase: this.bar.phase === 'listening' ? 'idle' : this.bar.phase, partial: undefined });
      return;
    }
    let said = cleanUtterance(text) || text.trim();
    if (!opts.eager && !opts.noPrefix) {
      // A kept fragment goes in front, unless it carries nothing and this is a full command.
      const pre = this.prefix && at - this.prefix.at < PREFIX_MS ? this.prefix.text : '';
      this.prefix = null;
      if (pre && !(isContentFree(pre) && startsWithCommandWord(said))) {
        said = mergeUtterances(pre, said);
        text = said;
      }
      // A dangling fragment ("and I", "open", "go to") never reaches the model: keep it for the next utterance.
      const writing = (cur && !cur.finished && isWriteRequest(cur.request)) || this.dictationContext(text);
      if (source === 'voice' && !ask && !cur?.confirm && !writing && isDangling(said)) {
        this.prefix = { text: said, at };
        this.log.info(`agent: kept fragment "${clip(said, 30)}" for the next utterance`);
        if (!this.releaseHeld()) this.set({ phase: this.bar.phase === 'listening' ? (cur && !cur.finished ? 'thinking' : 'idle') : this.bar.phase, partial: undefined });
        return;
      }
    }
    const small = smallTalkReply(said);
    // An independent command waits for the running task instead of cancelling it ("open notepad",
    // "type hello" 0.7 s later). Only corrections redirect; continuations merge (below).
    if (cur && !cur.finished && !cur.speculative) {
      // Eager clauses and the rest of an eagerly started utterance are later steps, never corrections.
      const correction = !opts.eager && !opts.note && (isCorrection(text) || isCorrection(said));
      // "Write a message to Purov" … "Hi Burdov": plain speech while a write request has not typed
      // anything yet IS the content. Type it as said rather than letting the model invent a text.
      const typedYet = cur.executed.some((e) => /^(type|set)\b/.test(e));
      if (!correction && isWriteRequest(cur.request) && !typedYet && !cur.dictation && !startsWithCommand(said) && !isAckOnly(text) && this.editorFocused()) {
        await this.cancelTask(cur, 'redirect');
        const task = this.newTask(cur.request, false);
        task.t0 = at;
        task.voice = source === 'voice';
        task.userTexts.push(said);
        this.stats.requests++;
        this.task = task;
        this.set({ phase: 'acting', request: said, partial: undefined, status: undefined, reply: undefined, error: undefined, confirm: undefined, step: 0 });
        task.done = this.runDictation(task, said);
        return;
      }
      const merges = !cur.dictation && !cur.replyAt && !!this.mergeable(text);
      if (!correction && !merges) {
        const epoch = this.epoch;
        if (this.bar.phase === 'listening') this.set({ phase: cur.actions ? 'acting' : 'thinking', partial: undefined });
        this.log.info(`agent: queued "${clip(said, 40)}" behind #${cur.id}`);
        // While queued, the running task must not stay held by later speech (whose decision is
        // queued behind this one): keep releasing it until it finishes.
        this.queued++;
        try {
          while (!cur.finished) {
            cur.releaseHold?.();
            await Promise.race([cur.done?.catch(() => {}), sleep(50)]);
          }
        } finally {
          this.queued--;
        }
        if (epoch !== this.epoch || opts.eager?.cancelled) return; // stopped or revised while waiting
        return this.handleSubmit(text, source, at, { ...opts, noPrefix: true });
      }
    }
    // Still dictating: right after typing dictated text, plain speech (not a command) is more text.
    const lt = this.lastTask;
    const prevUtteranceAt = this.lastUtteranceAt;
    this.lastUtteranceAt = at;
    if (!ask && this.dictationContext(text) && !(cur && !cur.finished)) {
      const task = this.newTask(lt?.request ?? said, false);
      task.t0 = at;
      task.userTexts.push(said);
      task.voice = source === 'voice';
      this.stats.requests++;
      this.task = task;
      this.set({ phase: 'acting', request: said, partial: undefined, status: undefined, reply: undefined, error: undefined, confirm: undefined, step: 0 });
      task.done = this.runDictation(task, ' ' + said);
      return;
    }
    // Small talk counts only when nothing is pending and the previous utterance is not seconds ago
    // (then it is more likely the rest of what the user was saying).
    const recent = (lt && Date.now() - lt.endedAt < SMALLTALK_GAP_MS) || at - prevUtteranceAt < SMALLTALK_GAP_MS;
    const busy = !!(cur && !cur.finished);
    const smallTalk = small && !ask && !recent && !busy ? small : null;
    let request = said;
    let merged = 1;
    let mode: '' | 'answer' = '';
    const m = !ask && !smallTalk ? this.mergeable(text) : null;
    if (ask) {
      // Groot asked something: this utterance is the answer and belongs to that task.
      request = ask.request;
      note = `(You asked: "${clip(ask.asked, 160)}". The user answered: "${said}". Act on it now.)`;
      mode = 'answer';
      merged = ask.merged + 1;
      this.lastTask = null;
    } else if (m) {
      // One request spoken with pauses: extend it instead of replacing it.
      request = mergeUtterances(m.request, text);
      merged = m.merged + 1;
      if (m.executed.length) note = `(Already done for this request: ${m.executed.slice(-8).join('; ')}. Continue from the current screen; do not repeat those steps.)`;
      if (cur && !cur.finished) await this.cancelTask(cur, 'redirect');
      this.lastTask = null;
    } else if (cur && !cur.finished) {
      const wasReplied = !!cur.replyAt;
      const done = cur.executed.slice(-8);
      await this.cancelTask(cur, 'redirect');
      if (!wasReplied) note = `(The user interrupted the previous task${done.length ? ` after: ${done.join('; ')}` : ' before any action'}. Treat this as a correction or a new request.)`;
    } else if (this.bargeNote) {
      note = this.bargeNote;
    } else if (this.paused) {
      note = this.pausedNote();
    }
    this.bargeNote = '';
    this.paused = null;
    if (this.disregardPending) {
      note = `Disregard my previous unfinished message and your reply to it.${note ? ' ' + note : ''}`;
      this.disregardPending = false;
    }
    if (opts.note) note = note ? `${opts.note} ${note}` : opts.note;
    const task = this.newTask(request, false);
    task.t0 = at;
    task.merged = merged;
    if (opts.eager) {
      opts.eager.task = task;
      task.eager = opts.eagerKind ?? 'clause';
    }
    task.voice = source === 'voice';
    if (mode === 'answer') task.userTexts.push(said);
    this.stats.requests++;
    this.task = task;
    void source;
    this.set({ phase: 'thinking', request, partial: undefined, status: undefined, reply: undefined, error: undefined, confirm: undefined, step: 0 });
    this.clearAnnotations();
    if (mode === 'answer' && ask && asksForContent(ask.asked) && this.editorFocused()) {
      // Dictation: Groot asked what to write and a text field has focus -> type the answer as said.
      task.done = this.runDictation(task, said);
      return;
    }
    // Small talk with nothing pending: a tiny local reply, never a chat with the model.
    if (smallTalk && !mode && merged === 1) {
      task.source = 'fast';
      task.done = (async () => {
        this.finish(task, smallTalk, 'fast');
        this.finalize(task);
      })();
      return;
    }
    task.done = this.runTask(task, mode === 'answer' ? 'answer' : '', note);
  }

  /** Right after dictated (or written) text was typed: plain speech that is not a command is more text. */
  private dictationContext(text: string): boolean {
    const lt = this.lastTask;
    if (!lt?.dictating || Date.now() - lt.endedAt > DICTATION_WINDOW_MS) return false;
    const said = cleanUtterance(text) || text.trim();
    return !isCorrection(text) && !startsWithCommand(said) && !/^(thanks|thank you|bye|goodbye)\b/i.test(said) && !isAckOnly(text) && this.editorFocused();
  }

  /** A text field or editor has keyboard focus in the latest snapshot. */
  private editorFocused(): boolean {
    const s = this.screen.current;
    return !!s?.elements.some((e) => /f/.test(e.flags) && !/p/.test(e.flags) && (e.role === 'edit' || e.role === 'document') && !this.isOwnHwnd(e.hwnd));
  }

  private async runDictation(task: Task, text: string): Promise<void> {
    try {
      await this.ensureHelper();
      task.source = 'fast';
      task.dictation = true;
      this.set({ status: 'Typing…' });
      this.feedback(task);
      const body = task.voice ? (text.startsWith(' ') ? ' ' : '') + spokenPunctuation(text) : text;
      const out = await this.runLines(task, [`type ${quote(body)}`], this.screen.current);
      if (!task.cancelled && !out.failed) this.finish(task, 'Typed it.', 'fast');
      else if (!task.cancelled) this.fail(task, `I couldn't type that: ${out.failed?.note ?? 'unknown error'}`);
    } finally {
      this.finalize(task);
    }
  }

  private pausedNote(): string {
    const p = this.paused;
    return p ? `(The user took over the mouse/keyboard during the task "${clip(p.request, 120)}". The screen may have changed.)` : '';
  }

  stop(reason?: string): void {
    this.discardSpec('discard');
    const t = this.task;
    this.paused = null;
    if (t && !t.finished) void this.cancelTask(t, 'stop');
    this.overlay({ t: 'clear', what: 'transient' });
    this.overlay({ t: 'pointerVisible', visible: false });
    this.clearAnnotations();
    this.set({ phase: 'idle', status: reason ? `Stopped: ${reason}` : 'Stopped.', confirm: undefined });
  }

  resolveConfirm(id: string, approved: boolean): void {
    const t = this.task;
    if (!t?.confirm || t.confirm.id !== id) return;
    const c = t.confirm;
    t.confirm = null;
    c.resolve(approved);
  }

  resume(): void {
    const p = this.paused;
    if (!p || (this.task && !this.task.finished)) return;
    const note = this.pausedNote() + ' Continue the original request from the current screen; some steps may already be done.';
    this.paused = null;
    const task = this.newTask(p.request, false);
    task.userTexts = [...p.userTexts];
    task.t0 = Date.now();
    this.task = task;
    this.set({ phase: 'thinking', request: p.request, status: 'Resuming…', reply: undefined, error: undefined });
    task.done = this.runTask(task, 'resume', note);
  }

  applySettings(settings: Settings): void {
    const before = this.keyFor(this.settings);
    this.settings = { ...settings };
    this.set({ backend: settings.backend, tier: settings.tier });
    if (this.keyFor(settings) !== before && this.active && !this.task) {
      this.ensureBackend().catch((e) => this.log.warn('agent: backend reopen failed', String(e)));
    }
  }

  async clearRecipes(): Promise<void> {
    await this.recipes.clear();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.deactivate();
    for (const t of this.hiddenTimers) clearTimeout(t);
    this.hiddenTimers = [];
    const t = this.task;
    if (t && !t.finished) await this.cancelTask(t, 'dispose');
    this.unsub?.();
    await this.recipes.save();
    const b = this.backend;
    this.backend = null;
    if (b) await b.close().catch(() => {});
    this.listeners.clear();
  }

  /* ----------------------------- task plumbing ------------------------------ */

  private newTask(text: string, speculative: boolean): Task {
    const t = new Task(++this.taskSeq, text, Date.now(), this.settings.tier, speculative);
    t.userTexts = [text];
    return t;
  }

  private discardSpec(reason: CancelReason): void {
    const sp = this.spec;
    if (!sp) return;
    this.spec = null;
    this.stats.specDiscarded++;
    if (sp.task.turns > 0 || sp.task.sending) this.disregardPending = true;
    if (this.task === sp.task) this.task = null;
    void this.cancelTask(sp.task, reason === 'barge' ? 'discard' : reason);
    if (this.bar.status === 'Thinking…' && (this.bar.phase === 'listening' || this.bar.phase === 'idle')) this.set({ status: undefined });
  }

  private async cancelTask(task: Task, reason: CancelReason): Promise<void> {
    if (!task.cancelled) {
      task.cancelled = reason;
      task.ac.abort();
      if (task.confirm) {
        const c = task.confirm;
        task.confirm = null;
        c.resolve(false);
      }
      task.openGate?.();
      task.releaseHold?.();
      if (task.sending && task.backend) await task.backend.interrupt().catch(() => {});
    }
    await task.done?.catch(() => {});
  }

  private disarm(task: Task): void {
    if (task.armed) {
      task.armed = false;
      void this.helper.setUserInputWatch(false).catch(() => {});
    }
  }

  private arm(task: Task): void {
    if (!task.armed && this.settings.pauseOnUserInput && !task.cancelled) {
      task.armed = true;
      void this.helper.setUserInputWatch(true).catch(() => {});
    }
  }

  private fastCtx(voice = false) {
    const snap = this.screen.current;
    const windows = (snap?.windows ?? []).filter((w) => !this.isOwnHwnd(w.hwnd));
    let fg = this.fgNow && !this.isOwnHwnd(this.fgNow.hwnd) ? this.fgNow : this.lastExternalFg;
    if (!fg && snap?.foreground && !this.isOwnHwnd(snap.foreground.hwnd)) fg = snap.foreground;
    return { apps: this.apps, windows, fgProcess: fg?.process ?? '', voice };
  }

  /** The window keyboard input should go to, when Groot's own panel is in front. */
  private refocusHwnd = (): number | null => {
    const fg = this.fgNow;
    if (fg && this.isOwnHwnd(fg.hwnd) && this.lastExternalFg) return this.lastExternalFg.hwnd;
    return null;
  };

  private makeEnv(task: Task, snap: Snapshot | null): ExecEnv {
    return {
      helper: this.helper,
      refs: this.refs,
      view: this.view ?? (snap ? viewFor(snap) : null),
      snap,
      windows: (snap ?? this.screen.current)?.windows ?? [],
      apps: this.apps,
      pace: this.settings.actionPace,
      overlay: (c) => this.overlay(c),
      signal: task.ac.signal,
      userTexts: task.userTexts,
      isOwnHwnd: this.isOwnHwnd,
      refocusHwnd: this.refocusHwnd,
      openVerifyMs: this.openVerifyMs,
    };
  }

  private fgFor(snap: Snapshot): WindowInfo | null {
    if (snap.foreground && !this.isOwnHwnd(snap.foreground.hwnd)) return snap.foreground;
    return snap.windows.find((w) => !this.isOwnHwnd(w.hwnd) && !w.minimized) ?? null;
  }

  private procOf(snap: Snapshot | null) {
    return (hwnd: number) => snap?.windows.find((w) => w.hwnd === hwnd)?.process ?? this.screen.current?.windows.find((w) => w.hwnd === hwnd)?.process ?? '';
  }

  /** Registers a snapshot's elements locally (not described to the model): the next model turn sends a full list. */
  private registerLocal(snap: Snapshot) {
    const sel = selectElements(snap, this.isOwnHwnd);
    const diff = this.refs.update(snap.gen, sel.elements);
    this.lastFgSent = null;
    this.view = viewFor(snap);
    return diff;
  }

  /* ----------------------------- the request -------------------------------- */

  private async runTask(task: Task, mode: TaskMode, note: string): Promise<void> {
    try {
      await this.runRequest(task, mode, note);
    } catch (err) {
      if (!task.cancelled) {
        const msg = (err as Error)?.message ?? String(err);
        this.log.error('agent: task failed', msg);
        this.fail(task, msg);
      }
    } finally {
      this.finalize(task);
    }
  }

  private async runRequest(task: Task, mode: TaskMode, note: string): Promise<void> {
    if (this.helperDead || !this.helperStarted) this.screen.invalidate();
    const helperReady = this.ensureHelper();

    // 0. Misheard names ("notebad", "journal chat") -> what is installed / on screen.
    if (mode === '') {
      const c = this.correctRequest(task.request);
      if (c.corrections.length) {
        task.corrected = c.corrections.map((x) => `${x.from}→${x.to}`);
        this.log.info(`agent: corrected transcript: ${task.corrected.join(', ')}`);
        task.heard = task.request;
        task.request = c.text;
        task.userTexts.push(c.text);
        if (this.bar.request) this.set({ request: c.text });
      }
    }

    // 1. Text fast path: no snapshot, no model.
    if (mode === '' && !task.speculative) {
      const plan = matchFastPath(task.request, this.fastCtx(task.voice));
      if (plan) {
        await helperReady;
        task.source = 'fast';
        this.set({ status: plan.status });
        this.feedback(task);
        const out = await this.runLines(task, plan.lines, this.screen.current);
        if (task.cancelled) return;
        if (!out.failed && !out.denied && !out.elevated) return this.finish(task, plan.reply, 'fast');
        if (out.denied) return this.finishDenied(task, out.denied);
        if (out.elevated) return this.finish(task, ELEVATED_REPLY, 'fast');
        // Opening an app never detours through the model: after the full wait, say so plainly.
        const lastOpen = task.opens[task.opens.length - 1];
        if (lastOpen?.path === 'unconfirmed' && plan.lines.every((x) => /^open\s/i.test(x))) {
          return this.finish(task, `I started ${lastOpen.name}, but no ${lastOpen.name} window appeared.`, 'fast');
        }
        note =`${note} (Tried locally: ${plan.lines.join('; ')} -> failed: ${out.failed?.note}.)`.trim();
        task.hadFailure = false;
      }
    }
    await helperReady;
    if (task.cancelled) return;

    // A window was just opened for the previous request (a splash screen at first): wait until it is
    // usable so this request's first turn is not spent on "check".
    await this.waitUsable(task);
    if (task.cancelled) return;

    // 2. Snapshot (reused from the live cache when the screen has not changed).
    const wantImage = this.firstImage(task);
    const sub = await this.screen.forSubmit(wantImage);
    task.snapMs += sub.ms;
    let snap = sub.snap;
    task.startProc = startProc(snap, this.isOwnHwnd);
    if (task.cancelled) return;

    // 3. Recipe replay, 4. element-grounded fast path.
    if (mode === '') {
      const local = await this.tryLocal(task, snap);
      if (task.cancelled || local === 'done') return;
      if (local) {
        note = `${note} ${local}`.trim();
        const again = await this.screen.forSubmit(wantImage);
        snap = again.snap;
      }
    }

    // "open photoshop" with no such app, window or site: say so locally.
    if (mode === '' && !note) {
      const ni = notInstalledReply(task.request, this.fastCtx(task.voice));
      if (ni) {
        if (!(await this.passGate(task))) return;
        task.source = 'fast';
        this.finish(task, ni, 'fast');
        return;
      }
    }

    // 5. Model.
    task.source = 'model';
    this.stats.model++;
    await this.runModel(task, snap, note);
  }

  /** After an open/focus by an earlier task: until the front window lists enough elements (or stops changing). */
  private async waitUsable(task: Task): Promise<void> {
    const j = this.justOpened;
    if (!j || j.task === task.id || Date.now() - j.at > 5000) return;
    this.justOpened = null;
    const t0 = Date.now();
    let last = -1;
    let sameSince = t0;
    while (!task.cancelled && Date.now() - t0 < this.usableWaitMs) {
      const snap = await this.helper.snapshot({ tree: TREE_OPTS, image: false }).catch(() => null);
      if (!snap) break;
      const fg = snap.foreground;
      const n = snap.elements.filter((e) => !this.isOwnHwnd(e.hwnd) && (!fg || e.hwnd === fg.hwnd)).length;
      if (n >= USABLE_ELEMENTS) break;
      if (n !== last) {
        last = n;
        sameSince = Date.now();
      } else if (n > 0 && Date.now() - sameSince >= USABLE_STABLE_MS && Date.now() - j.at >= 1000) break; // not a 300 ms-old splash
      await sleep(100);
    }
    const waited = Date.now() - t0;
    task.openWait += waited;
    if (waited > 150) this.log.info(`agent: waited ${waited}ms for the opened window to become usable`);
    this.screen.invalidate();
  }

  /** Returns 'done' when handled locally, a note string when a local attempt failed, or null. */
  private async tryLocal(task: Task, snap: Snapshot): Promise<'done' | string | null> {
    if (this.settings.recipes) {
      await this.recipes.ready();
      const r = this.recipes.get(task.request, task.startProc);
      if (r) {
        if (!(await this.passGate(task))) return 'done';
        const res = await this.runRecipe(task, r, snap);
        if (res === 'done' || task.cancelled) return 'done';
        this.recipes.drop(r.key);
        return res;
      }
    }
    const diff = this.registerLocal(snap);
    const plan = matchElementCommand(task.request, diff.list);
    if (!plan) return null;
    if (!(await this.passGate(task))) return 'done';
    task.source = 'element';
    if (!plan.lines.length) {
      this.finish(task, plan.reply, 'element');
      return 'done';
    }
    this.set({ status: plan.status });
    this.feedback(task);
    const out = await this.runLines(task, plan.lines, snap);
    if (task.cancelled) return 'done';
    if (out.denied) {
      this.finishDenied(task, out.denied);
      return 'done';
    }
    if (out.elevated) {
      this.finish(task, ELEVATED_REPLY, 'element');
      return 'done';
    }
    if (!out.failed) {
      this.finish(task, plan.reply, 'element');
      return 'done';
    }
    task.hadFailure = false;
    return `(Tried locally: ${plan.lines.join('; ')} -> failed: ${out.failed.note}.)`;
  }

  /** Speculative tasks run local plans only after submit confirmed the words. False if cancelled. */
  private async passGate(task: Task): Promise<boolean> {
    if (task.gate) {
      await task.gate;
      task.gate = null;
    }
    return !task.cancelled;
  }

  private async runRecipe(task: Task, r: Recipe, snap0: Snapshot): Promise<'done' | string> {
    task.source = 'recipe';
    let snap = snap0;
    this.set({ status: 'Repeating what worked last time…' });
    this.feedback(task);
    for (let i = 0; i < r.rounds.length; i++) {
      const round = r.rounds[i];
      if (i > 0) {
        const tw = Date.now();
        await this.helper.waitStable({ quietMs: this.quietFor(task.startProc), timeoutMs: round.waitTitle ? SETTLE_WINDOW_TIMEOUT_MS : SETTLE_TIMEOUT_MS, untilWindow: round.waitTitle });
        task.waitMs += Date.now() - tw;
        if (task.cancelled) return 'done';
        const ts = Date.now();
        snap = await this.screen.capture(false);
        task.snapMs += Date.now() - ts;
      }
      const diff = this.registerLocal(snap);
      const refs = resolveSlots(round, diff.list, this.procOf(snap));
      if (!refs) return `(A remembered sequence for this request no longer matches the screen at step ${i + 1}.)`;
      const out = await this.runLines(task, fillRound(round, refs), snap);
      if (task.cancelled) return 'done';
      if (out.denied) {
        this.finishDenied(task, out.denied);
        return 'done';
      }
      if (out.elevated) {
        this.finish(task, ELEVATED_REPLY, 'recipe');
        return 'done';
      }
      if (out.failed) {
        task.hadFailure = false;
        return `(A remembered sequence failed at "${out.failed.src}": ${out.failed.note}.)`;
      }
    }
    this.recipes.touch(r);
    this.finish(task, r.reply, 'recipe');
    return 'done';
  }

  /** Executes action-language lines locally (fast path, recipes) through the same gate as model lines. */
  private async runLines(task: Task, lines: string[], snap: Snapshot | null): Promise<TurnOut> {
    const out = newOut();
    const env = this.makeEnv(task, snap);
    for (const raw of lines) {
      if (task.cancelled || out.failed || out.denied || out.elevated) break;
      const l = parseLine(raw);
      if (!l) continue;
      if (l.op === 'bad') {
        out.failed = { src: l.src, note: l.why, code: 'invalid' };
        break;
      }
      if (l.op === 'type' && !l.target) {
        // Typing "at the focus" locally: only when a text field in the window in front has focus,
        // otherwise the text would land anywhere and "Typed it." would be a lie.
        const s = await this.screen.capture(false).catch(() => null);
        if (task.cancelled) break;
        const fg = s ? this.fgFor(s) : null;
        const ok = !!s && s.elements.some((e) => /f/.test(e.flags) && (e.role === 'edit' || e.role === 'document' || e.role === 'combobox') && (!fg || e.hwnd === fg.hwnd));
        if (!ok) {
          out.failed = { src: l.src, note: `no text field has keyboard focus in ${fg ? `"${clip(fg.title, 40)}"` : 'the window in front'}`, code: 'not_found' };
          out.records.push({ src: l.src, ok: false, note: out.failed.note });
          break;
        }
        env.snap = s;
        this.refs.update(s!.gen, selectElements(s!, this.isOwnHwnd).elements);
        this.lastFgSent = null;
      }
      await this.execLine(task, l, out, env);
    }
    return out;
  }

  /* ----------------------------- model rounds ------------------------------- */

  private async runModel(task: Task, snap0: Snapshot, note: string): Promise<void> {
    let backend: ModelBackend;
    try {
      backend = await this.ensureBackend();
    } catch (err) {
      if (!task.cancelled) this.fail(task, (err as Error).message);
      return;
    }
    if (task.cancelled) return;
    // Small conversations are fast: past the budget, start fresh and carry a compact memory instead.
    let memoryNote = '';
    if (this.convTokens > Math.min(this.contextBudget, MAX_CONV_TOKENS)) {
      await backend.reset().catch(() => {});
      this.resetConversationState();
      task.reset = true;
      memoryNote = this.memoryNote();
    }
    task.backend = backend;
    let snap = snap0;
    const requestLine = () => `Request: ${task.request}${task.heard ? ` (heard as: "${clip(task.heard, 120)}")` : ''}`;
    let header = requestLine();
    const notes = this.notes.splice(0);
    // "open it", "the other one", "the second one": say what was named recently (when not already in the memory note).
    const referential = /\b(it|that|this|them|those|the other|other one|second|first|last|same|previous)\b/i.test(task.request);
    const mentionNote = referential && !memoryNote ? this.mentionsNote() : '';
    let prefix = [memoryNote, mentionNote, ...notes, note].filter(Boolean).join('\n');
    let forceFull = false;
    let wantImage = this.firstImage(task) || isSparse(snap0, selectElements(snap0, this.isOwnHwnd).elements, this.fgFor(snap0));
    let lastOut: TurnOut | null = null;
    const tStart = Date.now();

    for (;;) {
      while (task.hold && !task.cancelled) await task.hold;
      if (task.cancelled) return;
      task.rounds++;
      if (task.rounds > MAX_ROUNDS || Date.now() - tStart > MAX_TASK_MS) {
        this.finish(task, task.rounds > MAX_ROUNDS ? `I stopped after ${MAX_ROUNDS} steps without finishing. Tell me how to continue.` : 'I stopped because this was taking too long.', 'model');
        return;
      }
      // Describe the screen.
      const fg = this.fgFor(snap);
      if (fg?.elevated && task.rounds === 1 && this.refocusHwnd() === null) {
        // Only refuse up front when the request clearly targets the elevated window (it is in front).
        prefix = `${prefix}\n(Note: the window in front runs as administrator; Groot cannot click or type into it.)`.trim();
      }
      if (wantImage && !(snap.image && Math.max(snap.image.width, snap.image.height) >= 400)) {
        const ti = Date.now();
        snap = await this.screen.capture(true);
        task.snapMs += Date.now() - ti;
        if (task.cancelled) return;
      }
      const sel = selectElements(snap, this.isOwnHwnd);
      const diff = this.refs.update(snap.gen, sel.elements);
      const imageOk = !!snap.image && Math.max(snap.image.width, snap.image.height) >= 400;
      const attach = wantImage && imageOk;
      const view = viewFor(snap);
      this.view = view;
      const delta = !forceFull && shouldSendDelta(this.lastFgSent, fg?.hwnd ?? null, diff, attach, this.lastCoordsSent);
      const state = formatState({ snap, fg, isOwnHwnd: this.isOwnHwnd, diff, full: !delta, truncated: sel.truncated, coords: attach ? view : undefined });
      this.lastFgSent = fg?.hwnd ?? null;
      this.lastCoordsSent = attach;
      const parts: string[] = [];
      if (prefix) parts.push(prefix);
      // Follow-ups restate the request so its intent (e.g. "send it") survives later rounds.
      parts.push(header || `Still working on: ${clip(task.request, 200)}`);
      if (lastOut) {
        const res = formatResults(lastOut.records, lastOut.skipped);
        if (res) parts.push(res);
        if (lastOut.bad.length) parts.push(`Ignored ${lastOut.bad.length} non-action line${lastOut.bad.length > 1 ? 's' : ''}; use action lines only.`);
        if (!lastOut.end && !lastOut.actions && !lastOut.bad.length && !lastOut.failed) parts.push('Your reply had no action lines. Reply with action lines; end with done or check.');
      }
      parts.push(state);
      const text = parts.join('\n');
      const input: TurnInput = { text };
      if (attach && snap.image) {
        input.image = { base64: snap.image.base64, mime: snap.image.mime };
        task.images++;
      }
      prefix = '';
      header = '';
      forceFull = false;

      // Run the turn.
      const env = this.makeEnv(task, snap);
      const out = await this.modelTurn(task, task.backend ?? backend, input, env);
      lastOut = out;
      if (task.cancelled) return;
      this.closeRound(task, out);
      const r = out.result;
      if (r?.error && !r.interrupted && !out.end?.op.match(/done|ask/)) {
        this.fail(task, this.errorMessage(r.error.code, r.error.message));
        return;
      }
      if (out.timedOut) {
        this.fail(task, 'The model took too long to answer. Try again, or pick a faster tier in Settings.');
        return;
      }
      if (out.denied) return this.finishDenied(task, out.denied);
      if (out.elevated) return this.finish(task, ELEVATED_REPLY, 'model');
      let end = out.end;
      // A done that promises a further step ("I'll open Experience next") continues like check.
      if (end?.op === 'done' && promisesMore(end.text) && task.rounds < MAX_ROUNDS - 1) end = { op: 'check', src: end.src };
      if (!out.failed && end && (end.op === 'done' || end.op === 'ask')) {
        return this.finish(task, end.op === 'done' ? end.text || 'Done.' : end.text, 'model', end.op === 'ask');
      }
      // Prose instead of actions: show it as the answer rather than looping.
      if (!out.failed && !end && !out.actions && out.bad.length && out.bad.every((b) => !/^\s*(click|type|key|open|set|scroll)\b/i.test(b))) {
        const prose = (out.result?.text ?? '').trim().replace(/\s+/g, ' ');
        return this.finish(task, clip(prose || out.bad.join(' '), 600), 'model');
      }

      // Follow-up: settle, snapshot, next turn.
      const proc = this.fgFor(snap)?.process ?? '';
      const waitTitle = end?.op === 'check' ? end.title : undefined;
      if (out.failed) {
        task.hadFailure = true;
        if (out.failed.code === 'stale' || out.failed.code === 'invalid') forceFull = true;
      }
      wantImage =
        this.settings.vision === 'always' ||
        end?.op === 'look' ||
        (!!out.failed && out.failed.code !== 'stale' && out.failed.code !== 'invalid') ||
        isVisualRequest(task.request);
      this.set({ phase: 'thinking', status: waitTitle ? `Waiting for ${clip(waitTitle, 40)}` : 'Looking at the screen…' });
      const tw = Date.now();
      let stable = true;
      try {
        const ws = await this.helper.waitStable({ quietMs: this.quietFor(proc), timeoutMs: waitTitle ? SETTLE_WINDOW_TIMEOUT_MS : SETTLE_TIMEOUT_MS, untilWindow: waitTitle });
        stable = ws.stable;
      } catch {
        stable = false;
      }
      task.waitMs += Date.now() - tw;
      if (task.cancelled) return;
      // One capture with the image (encode is cheap); whether to attach it is decided below.
      const ts = Date.now();
      snap = await this.screen.capture(true);
      task.snapMs += Date.now() - ts;
      if (task.cancelled) return;
      const nfg = this.fgFor(snap);
      if (!wantImage) {
        const nsel = selectElements(snap, this.isOwnHwnd);
        // New window or a sparse tree: the image is worth it.
        if ((nfg?.hwnd ?? 0) !== (fg?.hwnd ?? 0) || isSparse(snap, nsel.elements, nfg)) wantImage = true;
      }

      // Adaptive settle: a turn that only asked to look again means we looked too early.
      if (proc) {
        const q = this.quietFor(proc);
        if (!out.actions && end?.op === 'check' && !out.failed) this.quietByProc.set(proc, Math.min(QUIET_MAX_MS, q + 40));
        else if (stable) this.quietByProc.set(proc, Math.max(QUIET_MIN_MS, q - 10));
      }

      // The fastest model wanders on multi-step tasks: from round 3, or after a reply with
      // ignored lines or a failed step, the rest of this task runs on the next tier up.
      const wandering = task.rounds + 1 >= 3 || out.bad.length > 0 || !!out.failed;
      if (wandering && !task.escalated && task.tier === 'fastest') {
        const up = nextTier(task.tier);
        if (up) {
          const ok = await this.escalate(task, up);
          if (task.cancelled) return;
          if (ok) {
            header = requestLine();
            prefix = `(A faster model got stuck on this. Actions so far: ${task.executed.slice(-10).join('; ') || 'none'}.)`;
            forceFull = true;
            wantImage = true;
            if (!snap.image || Math.max(snap.image.width, snap.image.height) < 400) snap = await this.screen.capture(true);
            continue;
          }
        }
      }
      // Long task on one conversation: old screens pile up. Only when the context is really large
      // (a mid-task reset costs a re-orientation round), start fresh with a "done so far" summary.
      if (task.rounds + 1 >= ROUND_RESET && this.convTokens > TASK_CONTEXT_CAP && !task.reset && !task.escalated && task.backend === backend) {
        await backend.reset().catch(() => {});
        this.resetConversationState();
        task.reset = true;
        header = requestLine();
        prefix = [this.memoryNote(), `(Continuing this request in a fresh conversation. Done so far: ${task.executed.slice(-10).join('; ') || 'nothing yet'}.)`].filter(Boolean).join('\n');
        lastOut = null;
        forceFull = true;
      }
    }
  }

  /** A few lines of recent history, sent after a conversation reset. */
  private memoryNote(): string {
    const parts: string[] = [];
    if (this.memory.length) parts.push(`(Recent requests, for context only: ${this.memory.map((m, i) => `${i + 1}) ${m}`).join(' ')})`);
    const mentions = this.mentionsNote();
    if (mentions) parts.push(mentions);
    return parts.join('\n');
  }

  /** The last few things named or acted on, so "open it" / "the other one" resolve. */
  private mentionsNote(): string {
    return this.mentions.length ? `(Recently mentioned: ${this.mentions.map((m) => `"${m}"`).join(', ')}.)` : '';
  }

  private mention(name: string): void {
    const n = name.replace(/\s+/g, ' ').trim();
    if (!n || n.length > 60) return;
    this.mentions = [n, ...this.mentions.filter((x) => x.toLowerCase() !== n.toLowerCase())].slice(0, MENTION_ITEMS);
  }

  private async escalate(task: Task, tier: SpeedTier): Promise<boolean> {
    this.stats.escalations++;
    this.set({ status: `Stuck - retrying with a stronger model (${tier})…` });
    this.log.info(`agent: escalating to ${tier}`);
    try {
      const b = this.createBackend(this.settings.backend, { log: this.log });
      await b.open({ system: buildSystemPrompt(this.settings.customInstructions, { preapproved: this.settings.review === 'never' }), tier });
      if (task.cancelled) {
        void b.close().catch(() => {});
        return false;
      }
      task.escalated = true;
      task.tier = tier;
      task.backend = b;
      this.lastFgSent = null;
      return true;
    } catch (err) {
      this.log.warn('agent: escalation failed', String(err));
      return false;
    }
  }

  private errorMessage(code: string, message: string): string {
    const name = this.settings.backend === 'claude' ? 'Claude' : 'Codex';
    switch (code) {
      case 'auth':
        return message || `${name} is not signed in. Run \`${this.settings.backend}\` once in a terminal to sign in, then try again.`;
      case 'rate_limit':
        return message || `Your ${name} usage limit is reached. Try again later, or switch backend in Settings.`;
      case 'network':
        return message || `Could not reach ${name}. Check your connection and try again.`;
      case 'process':
        return message || `The ${name} process stopped unexpectedly. Try again.`;
      case 'refused':
        return message || `${name} declined this request.`;
      default:
        return message || `${name} returned an error. Try again.`;
    }
  }

  /** One streamed model turn with in-order execution of each completed line. */
  private async modelTurn(task: Task, backend: ModelBackend, input: TurnInput, env: ExecEnv): Promise<TurnOut> {
    const out = newOut();
    const stream = new LineStream();
    const q: Line[] = [];
    let pumping: Promise<void> | null = null;
    let stopped = false;
    let firstLineSeen = false;
    task.approvedTurn = false;
    task.modelConfirm = null;

    const stopRest = () => {
      if (stopped) return;
      stopped = true;
      for (const l of q.splice(0)) if (STATE_OPS.has(l.op)) out.skipped.push(l.src);
      if (task.sending) void backend.interrupt().catch(() => {});
    };
    const pump = async () => {
      while (q.length && !task.cancelled && !stopped) {
        const l = q.shift()!;
        await this.execLine(task, l, out, env);
        if (out.failed || out.denied || out.elevated) stopRest();
      }
    };
    const kick = () => {
      if (!pumping) {
        pumping = pump().finally(() => {
          pumping = null;
          if (q.length && !stopped && !task.cancelled) kick();
        });
      }
    };
    const enqueue = (l: Line) => {
      if (stopped || task.cancelled) {
        if (STATE_OPS.has(l.op)) out.skipped.push(l.src);
        return;
      }
      if (out.end) return; // anything after a terminal line is ignored
      if (!firstLineSeen && l.op !== 'bad') {
        firstLineSeen = true;
        if (!this.isHeld(task) && l.op !== 'done' && l.op !== 'ask') {
          // Feedback never waits: show what is coming as soon as the first line parses.
          this.set({ phase: 'acting', status: l.op === 'say' ? l.text : this.describeLine(l) });
          this.feedback(task);
        }
      }
      if (TERMINAL_OPS.has(l.op)) out.end = l;
      q.push(l);
      kick();
    };

    const timeout = setTimeout(() => {
      out.timedOut = true;
      void backend.interrupt().catch(() => {});
    }, TURN_TIMEOUT_MS);
    let gotToken = false;
    const ftTimer = setTimeout(() => {
      if (!gotToken) {
        out.timedOut = true;
        void backend.interrupt().catch(() => {});
      }
    }, FIRST_TOKEN_TIMEOUT_MS);
    const sendAt = Date.now();
    task.turns++;
    task.sending = true;
    this.lastBackendUse = Date.now();
    if (!this.isHeld(task)) this.set({ phase: 'thinking', status: this.bar.status ?? 'Thinking…' });
    let result: TurnResult;
    try {
      result = await backend.send(input, (chunk) => {
        if (!gotToken) {
          gotToken = true;
          if (task.firstTokenMs < 0) task.firstTokenMs = Date.now() - sendAt;
        }
        for (const l of stream.push(chunk)) enqueue(l);
        // Feedback never waits: name the first action as soon as its verb has streamed.
        if (!firstLineSeen && !this.isHeld(task)) {
          const v = peekVerb(stream.pending);
          const st = v ? VERB_STATUS[v] : undefined;
          if (st && this.bar.status !== st) {
            this.set({ status: st });
            this.feedback(task);
          }
        }
      });
    } catch (err) {
      result = { text: '', interrupted: false, firstTokenMs: -1, totalMs: Date.now() - sendAt, error: { code: 'process', message: (err as Error)?.message ?? String(err) } };
    } finally {
      task.sending = false;
      clearTimeout(timeout);
      clearTimeout(ftTimer);
    }
    this.lastBackendUse = Date.now();
    for (const l of stream.end()) enqueue(l);
    while (pumping) await pumping;
    out.result = result;
    this.log.debug(`agent: turn ${task.turns}${input.image ? ' +image' : ''} -> ${result.firstTokenMs}ms/${result.totalMs}ms`, { sent: turnLogText(input.text, !!input.image), reply: result.text });
    task.inTok += result.usage?.inputTokens ?? approxTokens(input.text) + (input.image ? 1200 : 0);
    task.outTok += result.usage?.outputTokens ?? approxTokens(result.text);
    this.convTokens += approxTokens(input.text) + (input.image ? 1200 : 0) + approxTokens(result.text);
    return out;
  }

  private describeLine(l: Line): string {
    switch (l.op) {
      case 'click':
        return l.target.kind === 'el' ? `Clicking ${clip(this.refs.resolve(l.target.ref)?.el.name || 'it', 32)}` : 'Clicking';
      case 'type':
        return 'Typing…';
      case 'set':
        return 'Filling in…';
      case 'key':
        return `Pressing ${l.chords.join(', ')}`;
      case 'scroll':
        return `Scrolling ${l.dir}`;
      case 'open':
        return `Opening ${clip(l.target, 40)}`;
      case 'focus':
        return `Switching to ${clip(l.match, 40)}`;
      case 'wait':
        return 'Waiting…';
      case 'check':
      case 'look':
        return 'Looking at the screen…';
      case 'confirm':
        return l.text;
      default:
        return 'Working…';
    }
  }

  /** Executes one parsed line: control lines update state; actions go through the safety gate. */
  private async execLine(task: Task, l: Line, out: TurnOut, env: ExecEnv): Promise<void> {
    if (task.gate) {
      await task.gate;
      task.gate = null;
      if (!task.cancelled && !task.firstFeedbackAt && l.op !== 'done' && l.op !== 'ask' && l.op !== 'say' && l.op !== 'bad') {
        this.set({ phase: 'acting', status: this.bar.status && this.bar.status !== 'Thinking…' ? this.bar.status : this.describeLine(l) });
        this.feedback(task);
      }
    }
    // The user is speaking: nothing runs until we know whether it was "yeah" or a new request.
    while (task.hold && !task.cancelled) await task.hold;
    if (task.cancelled) {
      if (STATE_OPS.has(l.op)) out.skipped.push(l.src);
      return;
    }
    switch (l.op) {
      case 'bad':
        if (isRejectedAction(l)) {
          // A rejected action line: the lines after it assumed it ran, so none of them may run.
          out.failed = { src: l.src, note: `could not run this line: ${l.why}`, code: 'invalid' };
          out.records.push({ src: l.src, ok: false, note: `not understood: ${l.why}` });
        } else out.bad.push(`${l.src} (${l.why})`);
        return;
      case 'say':
        this.set({ status: clip(l.text, 120) });
        this.feedback(task);
        return;
      case 'confirm':
        task.modelConfirm = l.text;
        task.curRound.push({ line: l, els: new Map() });
        return;
      case 'done':
      case 'ask': {
        // "done … I'll click Experience next" is not finished: treated as check by runModel.
        if (l.op === 'done' && promisesMore(l.text)) return;
        // Show the result the moment the line completes; the stream may still be closing.
        if (!task.replyAt) task.replyAt = Date.now();
        const reply = l.op === 'done' ? l.text || 'Done.' : l.text;
        this.set({ phase: 'done', reply, status: undefined, confirm: undefined, lastLatencyMs: task.firstActionAt ? task.firstActionAt - task.t0 : task.replyAt - task.t0 });
        this.feedback(task);
        return;
      }
      case 'check':
      case 'look':
        return;
    }

    // Drawings only for "show me where / point to" requests; otherwise the line is a no-op.
    if (l.op === 'mark' && !isShowRequest(task.userTexts.join(' '))) {
      out.records.push({ src: l.src, ok: true, note: 'not drawn' });
      return;
    }

    // An action.
    const plan = planAction(l, env);
    if ('error' in plan) {
      out.failed = { src: l.src, note: plan.error, code: plan.code };
      out.records.push({ src: l.src, ok: false, note: plan.error });
      if (plan.code === 'elevated') out.elevated = true;
      return;
    }
    // Feedback first: highlight the target before the gate decides or the action runs.
    if (plan.point && !plan.annotate) this.overlay({ t: 'pointer', x: plan.point.x, y: plan.point.y, ms: this.settings.actionPace === 'careful' ? 400 : 120 });
    if (plan.el && !plan.annotate) this.overlay({ t: 'highlight', rect: plan.el.el.rect, ttlMs: 900 });
    if (task.step === 0 && !plan.annotate) this.overlay({ t: 'pointerVisible', visible: true });
    this.set({ phase: 'acting', status: plan.status });
    this.feedback(task);

    // Safety gate: table lookup + the model's own approval line. No I/O.
    const isState = STATE_OPS.has(l.op);
    let prompt: string | null = null;
    // The model's approval line stays pending across preparatory steps (fill a field, scroll,
    // focus) and is asked at the next action that could commit something.
    const prep = isPrepAction(l, plan);
    // While the user is still speaking, a risky step waits for the end of the utterance (in every
    // review mode): the words may be "don't".
    if (isState && (plan.risk || (task.modelConfirm && !prep)) && this.utt && !this.utt.ended) {
      task.riskWait = true;
      this.log.info('agent: risky step waits for the end of the utterance');
      const u = this.utt;
      const waitStart = Date.now();
      while (!u.ended && !task.cancelled && Date.now() - waitStart < UTT_WAIT_MAX_MS) await Promise.race([u.done, sleep(100)]);
      task.riskWait = false;
      // Later speech may have started a new utterance: let the chained submit decide first.
      await Promise.resolve();
      if (task.cancelled) {
        out.skipped.push(l.src);
        return;
      }
    }
    if (this.settings.review !== 'never' && isState) {
      if (task.modelConfirm && !prep) prompt = task.modelConfirm;
      else if (plan.risk) prompt = plan.risk;
    }
    if (prompt) {
      const ok = await this.askConfirm(task, prompt, plan);
      if (task.cancelled) {
        out.skipped.push(l.src);
        return;
      }
      if (!ok) {
        out.denied = prompt;
        return;
      }
      task.approvedTurn = true;
    }
    if (isState && !prep) task.modelConfirm = null;

    task.step++;
    this.set({ phase: 'acting', status: plan.status, step: task.step });
    if (isState) this.arm(task);
    const res = await runPlanned(plan, env);
    if (task.cancelled) {
      if (res.ok) task.executed.push(plan.secret ? `${l.op} (password)` : l.src);
      return;
    }
    if (l.op === 'wait') task.waitMs += res.ms;
    else task.actMs += res.ms;
    if (!task.firstActionAt && isState && res.ok) {
      task.firstActionAt = res.actedAt ?? Date.now();
      this.set({ lastLatencyMs: task.firstActionAt - task.t0 });
    }
    if (plan.openApp) task.openWait += res.ms;
    if (res.ok && (res.openPath || plan.openApp)) this.justOpened = { at: Date.now(), proc: plan.openApp?.procs?.[0] ?? '', task: task.id };
    if (res.openPath || plan.openApp) task.opens.push({ name: res.openName ?? plan.openApp?.name ?? '', path: res.openPath ?? (res.ok ? 'launched' : 'unconfirmed') });
    out.records.push({ src: plan.secret ? `${l.op} (password field)` : l.src, ok: res.ok, note: res.ok ? res.openPath === 'focused-existing' ? res.note : undefined : res.note });
    if (!res.ok) {
      out.failed = { src: l.src, note: res.note ?? res.code ?? 'failed', code: res.code ?? 'failed' };
      if (res.elevated) out.elevated = true;
      return;
    }
    task.executed.push(plan.secret ? `${l.op} (password)` : clip(l.src, 60));
    if (plan.secret) task.secret = true;
    if (isState) {
      out.actions++;
      out.stateChanged = true;
      task.actions++;
    }
    // Recipe capture.
    const els = new Map<number, UiElement>();
    for (const t of targetsOf(l)) {
      if (t.kind === 'pt') task.usedCoords = true;
      else {
        const e = this.refs.resolve(t.ref);
        if (e) {
          els.set(t.ref, e.el);
          if (l.op === 'click' || l.op === 'set' || l.op === 'type') this.mention(e.el.name || e.el.value || '');
        }
      }
    }
    if (l.op === 'open') this.mention(res.openName ?? l.target);
    if (l.op === 'focus') this.mention(l.match);
    task.curRound.push({ line: l, els });
  }

  private askConfirm(task: Task, prompt: string, plan: Planned): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const id = `c${++this.confirmSeq}`;
      this.disarm(task);
      task.confirm = {
        id,
        resolve: (ok) => {
          this.overlay({ t: 'clear', what: 'transient' });
          if (!task.cancelled) this.set({ phase: 'acting', confirm: undefined, status: ok ? plan.status : 'Cancelled.' });
          resolve(ok);
        },
      };
      if (plan.el) this.overlay({ t: 'highlight', rect: plan.el.el.rect, label: 'Approve?', ttlMs: 120_000 });
      this.set({ phase: 'confirm', confirm: { id, prompt: clip(prompt, 200) }, status: undefined });
      this.speak(prompt);
    });
  }

  /** Closes the recipe round for a finished turn. */
  private closeRound(task: Task, out: TurnOut): void {
    if (out.failed || out.denied) task.recipeRounds = null;
    const lines = task.curRound;
    task.curRound = [];
    task.lastRoundHadAction = lines.some((x) => STATE_OPS.has(x.line.op));
    if (!task.recipeRounds) return;
    if (lines.length) {
      const r = toRound(lines, task.nextWait, this.procOf(this.screen.current));
      if (!r) task.recipeRounds = null;
      else task.recipeRounds.push(r);
    }
    task.nextWait = out.end?.op === 'check' ? out.end.title : undefined;
  }

  /* ----------------------------- endings ------------------------------------ */

  private finish(task: Task, reply0: string, source: Source, isQuestion = false): void {
    if (task.cancelled || task.finished) return;
    const reply = truthfulOpenReply(reply0, task.opens);
    task.reply = reply;
    if (isQuestion) task.asked = reply;
    if (!task.replyAt) task.replyAt = Date.now();
    if (source === 'fast') this.stats.fast++;
    else if (source === 'element') this.stats.element++;
    else if (source === 'recipe') this.stats.recipe++;
    task.source = source;
    const lat = task.firstActionAt ? task.firstActionAt - task.t0 : task.replyAt - task.t0;
    this.set({ phase: 'done', reply, status: undefined, confirm: undefined, lastLatencyMs: lat });
    this.speak(reply);
    // Local runs leave a trace so the model has context next time ("now make it bold").
    if (source !== 'model') {
      this.notes.push(`(Earlier, handled locally: "${clip(task.request, 80)}" -> ${task.executed.join('; ') || 'nothing to do'}.)`);
      if (this.notes.length > 6) this.notes.splice(0, this.notes.length - 6);
    }
    // Store a recipe for model-driven successes whose result was predicted, not observed.
    if (
      source === 'model' &&
      !isQuestion &&
      this.settings.recipes &&
      task.recipeRounds &&
      task.recipeRounds.length &&
      task.actions > 0 &&
      task.lastRoundHadAction &&
      !task.hadFailure &&
      !task.secret &&
      !task.usedCoords &&
      task.startProc
    ) {
      this.recipes.put({ request: normRequest(task.request), proc: task.startProc, rounds: task.recipeRounds, reply });
    }
  }

  private finishDenied(task: Task, prompt: string): void {
    if (task.cancelled || task.finished) return;
    this.notes.push(`(The user declined: "${clip(prompt, 100)}". Nothing after that was done.)`);
    task.recipeRounds = null;
    task.reply = 'Cancelled.';
    this.set({ phase: 'done', reply: 'Okay, I cancelled that.', status: undefined, confirm: undefined });
  }

  private fail(task: Task, message: string): void {
    if (task.finished) return;
    task.reply = '';
    this.set({ phase: 'error', error: message, status: undefined, confirm: undefined });
    this.speak(message);
  }

  private finalize(task: Task): void {
    task.finished = true;
    this.disarm(task);
    if (task.backend && task.escalated) {
      const b = task.backend;
      void b.close().catch(() => {});
      this.notes.push(`(A stronger model handled "${clip(task.request, 80)}": ${task.executed.slice(-10).join('; ') || 'no actions'}.)`);
      this.lastFgSent = null;
    }
    if (this.task === task) this.task = null;
    if (this.spec?.task === task) this.spec = null;
    this.overlay({ t: 'pointerVisible', visible: false });
    // Never leave the UI stuck in thinking/acting.
    if (this.task === null && (this.bar.phase === 'thinking' || this.bar.phase === 'acting' || this.bar.phase === 'confirm')) {
      if (task.cancelled === 'pause') this.set({ phase: 'paused' });
      else if (task.cancelled === 'discard') {
        /* speculative: nothing was shown */
      } else this.set({ phase: task.cancelled ? 'idle' : 'done', confirm: undefined, status: task.cancelled ? 'Stopped.' : undefined });
    }
    if (this.active && !this.task) this.screen.refreshSoon(30);
    if (task.cancelled === 'discard' && !task.gateOpenAt) return; // speculative turn never used: no log line
    const now = Date.now();
    // What this request did, for merging a spoken continuation and for answers to a question.
    this.lastTask = {
      // A write/type request that typed something (locally or via the model): plain speech right after is more text.
      dictating: !task.cancelled && (task.dictation || (isWriteRequest(task.request) && task.executed.some((e) => /^(type|set)\b/.test(e)))),
      request: task.request,
      endedAt: now,
      executed: task.executed.slice(),
      actions: task.actions,
      asked: task.cancelled ? '' : task.asked,
      cancelled: task.cancelled,
      merged: task.merged,
      reply: task.reply,
    };
    // Compact memory that survives conversation resets.
    if (!task.cancelled || task.actions) {
      const outcome = task.asked ? `asked: ${clip(task.asked, 100)}` : task.reply ? clip(task.reply, 100) : task.cancelled ? `interrupted after ${task.executed.slice(-4).join('; ')}` : 'no reply';
      this.memory.push(`"${clip(task.request, 100)}" -> ${outcome}`);
      if (this.memory.length > MEMORY_ITEMS) this.memory.splice(0, this.memory.length - MEMORY_ITEMS);
    }
    const ms = (t: number) => (t ? `${t - task.t0}` : '-');
    const line =
      `[agent] #${task.id} ${task.source} "${clip(task.request, 48)}" ` +
      `${task.cancelled ? `cancelled=${task.cancelled} ` : ''}rounds=${task.rounds} turns=${task.turns} img=${task.images} ` +
      `snap=${task.snapMs} ttft=${task.firstTokenMs} feedback=${ms(task.firstFeedbackAt)} firstAction=${ms(task.firstActionAt)} reply=${ms(task.replyAt)} ` +
      `acts=${task.actions}/${task.actMs}ms waits=${task.waitMs} total=${now - task.t0} tok=${task.inTok}/${task.outTok} tier=${task.tier}` +
      (task.specSavedMs ? ` spec=+${task.specSavedMs}ms` : '') +
      (task.opens.length ? ` open=${task.opens.map((o) => `${o.name.replace(/\s+/g, '_')}:${o.path}`).join(',')}` : '') +
      ` merged=${task.merged}` +
      (task.corrected.length ? ` corrected="${task.corrected.join(',')}"` : '') +
      (task.eager ? ` eager=${task.eager}` : task.voice && !task.speculative ? ' eager=final' : '') +
      (task.opens.length ? ` openWait=${task.openWait}` : '') +
      ` reset=${task.reset ? 'yes' : 'no'}`;
    this.stats.lastLog = line;
    this.log.info(line);
  }

  private firstImage(task: Task): boolean {
    return this.settings.vision === 'always' || FIRST_TURN_IMAGE[this.settings.backend][task.tier] || isVisualRequest(task.request);
  }

  private quietFor(proc: string): number {
    return this.quietByProc.get(proc) ?? WAIT_QUIET_MS;
  }
}

