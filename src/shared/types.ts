/**
 * Groot shared contracts.
 *
 * Every module codes against this file. It is owned by the planner: if you need a
 * change here, make the smallest additive change (new optional field / new union
 * member) and say so in your final report. Never rename or remove what exists.
 *
 * Coordinates: ALL screen coordinates in these contracts are PHYSICAL pixels in
 * virtual-screen space (origin = top-left of the primary monitor, can be negative
 * on secondary monitors). The native helper is per-monitor-DPI-aware. Renderers
 * convert to CSS pixels themselves.
 */

export interface Point {
  x: number;
  y: number;
}
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/* ------------------------------------------------------------------------- */
/* Native helper (helper/ -> build/groot-helper.exe, client in src/main/helper) */
/* ------------------------------------------------------------------------- */

/**
 * One interactive or informative UI element from Windows UI Automation.
 * `id` is only valid together with the `gen` of the snapshot it came from.
 */
export interface UiElement {
  id: number;
  /** Lower-case UIA control type without the "ControlType." prefix: button, edit, link, menuitem, tabitem, checkbox, combobox, listitem, treeitem, text, document, ... */
  role: string;
  /** Accessible name, whitespace-collapsed, max 120 chars. May be empty. */
  name: string;
  /** Current value for edits / combos / sliders, max 200 chars. Never present for password fields. */
  value?: string;
  rect: Rect;
  /**
   * Compact state flags, any of:
   * f focused, d disabled, c checked, s selected, x expanded, p password field,
   * k keyboard-focusable, i supports Invoke, v supports Value (settable), t supports Toggle,
   * e supports ExpandCollapse, l supports SelectionItem, r supports Scroll.
   */
  flags: string;
  /** Owning top-level window handle. */
  hwnd: number;
}

export interface WindowInfo {
  hwnd: number;
  title: string;
  /** Executable name without path, lower-case, e.g. "notepad.exe". */
  process: string;
  pid: number;
  rect: Rect;
  minimized: boolean;
  foreground: boolean;
  /** True when the window belongs to an elevated process the helper cannot drive (UIPI). */
  elevated: boolean;
}

export interface SnapshotImageOptions {
  /** Longest edge of the returned image in pixels. The frame is downscaled, never upscaled. */
  maxEdge: number;
  /** JPEG quality 1-100. */
  quality: number;
  /** Capture only this region (physical px). Default: the monitor containing the foreground window. */
  region?: Rect;
}

export interface SnapshotTreeOptions {
  /** foreground: the foreground window only. shell: foreground + taskbar/start/tray. all: every visible top-level window (slow). */
  scope: 'foreground' | 'shell' | 'all';
  maxElements: number;
  /** Hard budget for the tree walk; the walk returns what it has when it expires. */
  timeoutMs: number;
  /** Optional: walk this top-level window instead of the foreground one (scope foreground/shell), without focusing it. */
  hwnd?: number;
}

export interface SnapshotRequest {
  image?: false | SnapshotImageOptions;
  tree?: false | SnapshotTreeOptions;
}

export interface SnapshotImage {
  /** Base64 JPEG without a data: prefix. */
  base64: string;
  mime: 'image/jpeg';
  width: number;
  height: number;
  /** The screen region this image shows (physical px). imagePx * (region.w / width) + region.x = screenPx. */
  region: Rect;
}

export interface Snapshot {
  /** Generation counter; element ids are only valid for this gen. The helper keeps the last 3 generations resolvable. */
  gen: number;
  /** Date.now()-style epoch ms when the capture started. */
  at: number;
  /** Bounds of the monitor that was captured (physical px) and its DPI scale (1, 1.25, 1.5 ...). */
  screen: { rect: Rect; scale: number };
  cursor: Point;
  foreground: WindowInfo | null;
  /** Visible top-level windows in z-order, front first. Always present (cheap). */
  windows: WindowInfo[];
  /** Empty when tree was not requested. */
  elements: UiElement[];
  /** False when the walk hit maxElements or timeoutMs. */
  treeComplete: boolean;
  image?: SnapshotImage;
  /** Cheap hash of a heavily downscaled grayscale frame, for change detection. Present whenever a frame was grabbed. */
  frameHash?: string;
  /** Milliseconds spent, for profiling. */
  timings: { captureMs: number; encodeMs: number; treeMs: number; totalMs: number };
}

export type MouseButton = 'left' | 'right' | 'middle';

/** Primitive inputs the helper executes. Element steps carry the snapshot `gen` their `id` came from. */
export type InputStep =
  | { t: 'click'; x: number; y: number; button?: MouseButton; count?: 1 | 2 | 3; mods?: string[] }
  | {
      t: 'clickEl';
      id: number;
      gen: number;
      button?: MouseButton;
      count?: 1 | 2 | 3;
      /** auto (default): use the UIA Invoke/Toggle/SelectionItem/ExpandCollapse pattern when it is safe and available, else a real mouse click at the element centre. */
      how?: 'auto' | 'pattern' | 'mouse';
    }
  | { t: 'move'; x: number; y: number }
  | { t: 'drag'; from: Point; to: Point; ms?: number; button?: MouseButton }
  /** dy > 0 scrolls down, dx > 0 scrolls right; unit = wheel notches. x/y default to the current cursor. */
  | { t: 'scroll'; dy: number; dx?: number; x?: number; y?: number }
  /** Types Unicode text through SendInput. `\n` presses Enter, `\t` presses Tab. */
  | { t: 'type'; text: string; perCharMs?: number }
  /** Sets the clipboard, sends Ctrl+V, then restores the previous clipboard. For long text. */
  | { t: 'paste'; text: string }
  /** Chord such as "ctrl+s", "alt+tab", "win+r", "enter", "ctrl+shift+esc". Keys: a-z 0-9 f1-f24 enter tab esc space backspace delete home end pageup pagedown left right up down insert printscreen and punctuation. Mods: ctrl alt shift win. */
  | { t: 'key'; chord: string; repeat?: number }
  /** Sets an edit's text through the UIA Value pattern (instant). Falls back to focus + select-all + type. */
  | { t: 'setValue'; id: number; gen: number; text: string }
  | { t: 'focusEl'; id: number; gen: number }
  /** Brings a window to the foreground (restoring it if minimized). `match` is a case-insensitive substring of title or process name. */
  | { t: 'focusWindow'; hwnd?: number; match?: string }
  /** Launches an app, file, folder or URI. `target` may be a Start-menu app name ("notepad", "google chrome"), a path, or a URI ("ms-settings:display", "https://..."). */
  | { t: 'launch'; target: string; args?: string }
  | { t: 'windowOp'; op: 'minimize' | 'maximize' | 'restore' | 'close' | 'snapLeft' | 'snapRight'; hwnd?: number }
  | { t: 'wait'; ms: number };

export interface StepResult {
  ok: boolean;
  /** Short human-readable note, e.g. "invoked button 'Save'", "launched notepad.exe (pid 1234)". */
  detail?: string;
  /** Present when ok is false. Stable codes: stale_element, not_found, elevated, blocked, timeout, invalid, failed. */
  code?: 'stale_element' | 'not_found' | 'elevated' | 'blocked' | 'timeout' | 'invalid' | 'failed';
  error?: string;
  /** Where the action landed on screen (physical px), so the overlay can show it. */
  at?: Point;
  /** Rect of the element that was acted on, when known. */
  rect?: Rect;
  ms: number;
}

export interface WaitStableRequest {
  /** The screen must be unchanged for this long to count as stable. */
  quietMs: number;
  /** Give up after this long and return stable:false. */
  timeoutMs: number;
  /** Optional: also resolve as soon as a window whose title/process contains this (case-insensitive) is in the foreground. */
  untilWindow?: string;
}
export interface WaitStableResult {
  stable: boolean;
  ms: number;
  frameHash: string;
  /** Grid cells (of 32x18) that kept changing (video, spinner, animation) and were excluded from the stability decision. */
  busyCells?: number;
}

export interface AppEntry {
  /** Display name, e.g. "Google Chrome". */
  name: string;
  /** What to pass to InputStep launch.target to start it. */
  target: string;
}

export type HelperEvent =
  /** A real (non-injected) user mouse/keyboard input happened. Throttled to at most one event per 100 ms per kind. */
  | { event: 'userInput'; kind: 'mouse' | 'key'; at: number; /** 'esc' when the real key press was Escape */ key?: 'esc' }
  | { event: 'foreground'; window: WindowInfo | null }
  | { event: 'speechDone' }
  | { event: 'exit'; code: number | null };

/** Typed client for the native helper process. Implemented in src/main/helper/client.ts. */
export interface HelperClient {
  /** Spawns the helper and resolves once it answered a ping. Safe to call twice. */
  start(): Promise<void>;
  snapshot(req: SnapshotRequest): Promise<Snapshot>;
  /**
   * Runs steps in order and resolves with one result per executed step. Stops at the first failed step.
   * Aborting the signal stops before the next step (the returned array is then shorter than `steps`).
   */
  act(steps: InputStep[], opts?: { signal?: AbortSignal }): Promise<StepResult[]>;
  waitStable(req: WaitStableRequest): Promise<WaitStableResult>;
  /** Start-menu / installed apps for instant launching. Cached by the helper after the first call. */
  listApps(): Promise<AppEntry[]>;
  /** Speaks text with a local Windows voice. Resolves when speech starts. */
  speak(text: string, opts?: { rate?: number }): Promise<void>;
  stopSpeaking(): Promise<void>;
  /**
   * userInput events are only delivered while armed. While the helper itself injects input,
   * it must not report that input as user input.
   */
  setUserInputWatch(armed: boolean): Promise<void>;
  on(listener: (e: HelperEvent) => void): () => void;
  dispose(): Promise<void>;
}

/** Factory exported from src/main/helper/client.ts. `exePath` is resolved by the caller (dev: <repo>/build/groot-helper.exe). */
export type CreateHelperClient = (opts: { exePath: string; log?: Logger }) => HelperClient;

/* ------------------------------------------------------------------------- */
/* Model backends (src/main/backends)                                         */
/* ------------------------------------------------------------------------- */

export type BackendId = 'claude' | 'codex';
/** fastest = smallest/fastest model, balanced = mid model, smartest = most capable. */
export type SpeedTier = 'fastest' | 'balanced' | 'smartest';

export interface BackendAvailability {
  ok: boolean;
  /** When ok is false: a short actionable sentence, e.g. "Claude Code is not installed. Install it and run `claude` once to sign in." */
  reason?: string;
  /** CLI version string when found. */
  version?: string;
  /** How the CLI is authenticated: subscription login or an API key from the environment. */
  auth?: 'subscription' | 'apiKey' | 'unknown';
}

export interface ModelChoice {
  id: string;
  label: string;
  tier: SpeedTier;
}

export interface TurnInput {
  text: string;
  image?: { base64: string; mime: 'image/jpeg' | 'image/png' };
}

export interface TurnResult {
  /** Full assistant text of the turn (what was streamed through onDelta, concatenated). */
  text: string;
  interrupted: boolean;
  /** Milliseconds from send() to the first text delta, and to completion. */
  firstTokenMs: number;
  totalMs: number;
  usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number };
  /** Set when the turn failed. `text` then holds whatever streamed before the failure. */
  error?: { code: 'auth' | 'rate_limit' | 'network' | 'process' | 'refused' | 'unknown'; message: string };
}

export interface BackendOpenOptions {
  /** System prompt for the whole conversation. Must stay byte-identical across turns so the provider cache hits. */
  system: string;
  tier: SpeedTier;
  /** Explicit model id overriding the tier's default. */
  model?: string;
}

/**
 * A persistent, warm, streaming chat session with one provider, driven through the
 * user's own subscription via the locally installed CLI. No tools: the model answers
 * in plain text and Groot parses its action lines as they stream.
 */
export interface ModelBackend {
  readonly id: BackendId;
  /** Model id actually in use once known (after open()), for BarState.model. */
  readonly resolvedModel?: string;
  /** Cheap check that the CLI exists and is signed in. Never throws. */
  available(): Promise<BackendAvailability>;
  models(): Promise<ModelChoice[]>;
  /** Spawns the provider process and prepares a fresh conversation. Resolves when it can accept send(). */
  open(opts: BackendOpenOptions): Promise<void>;
  /** Optional latency optimisation: make the next send() as fast as possible (pre-spawn, prime caches). Must be cheap, idempotent and safe to call while idle. */
  warm(): Promise<void>;
  /**
   * Sends one user turn and streams the reply. `onDelta` is called with each text chunk as it arrives.
   * Only one send may be in flight; a second concurrent call rejects.
   */
  send(input: TurnInput, onDelta: (text: string) => void): Promise<TurnResult>;
  /** Cancels the in-flight send (its promise resolves with interrupted:true). The conversation stays usable. No-op when idle. */
  interrupt(): Promise<void>;
  /** Drops conversation history and starts a new one with the same options, keeping the process warm when possible. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** Factory exported from src/main/backends/index.ts. */
export type CreateBackend = (id: BackendId, opts?: { log?: Logger }) => ModelBackend;

/* ------------------------------------------------------------------------- */
/* Voice (src/main/voice)                                                      */
/* ------------------------------------------------------------------------- */

export type VoiceEvent =
  | { event: 'ready' }
  /** First-run model download / load progress, 0..1. */
  | { event: 'loading'; progress: number; label: string }
  /** Voice activity started. Fired as early as possible. */
  | { event: 'speechStart' }
  /**
   * Live transcript of the utterance in progress (replaces the previous partial). `stableChars`, when
   * present, is the number of leading characters of `text` that are frozen: later partials of this
   * utterance start with exactly those characters. The final normally does too, but may revise them. The agent may act on a frozen clause
   * while the user is still speaking.
   */
  | { event: 'partial'; text: string; stableChars?: number }
  /**
   * The speaker has probably finished: a short silence (~100-150 ms) was seen, well before the endpoint is
   * confirmed. `text` is the best transcript so far. Lets the agent start the model call early and throw it
   * away if speech continues. Always followed by either more `partial`s (speech went on) or `final`/`discard`.
   */
  | { event: 'tentative'; text: string }
  /** Final transcript after the endpoint was detected. `ms` = time from end of speech to this event. */
  | { event: 'final'; text: string; ms: number }
  /** Speech ended without usable words. */
  | { event: 'discard' }
  /** Microphone level 0..1, at most ~20 per second, for the UI meter. */
  | { event: 'level'; value: number }
  | { event: 'error'; message: string };

/** Local, offline speech-to-text with voice-activity endpointing. */
export interface VoiceEngine {
  /** Loads models (downloading on first run). Resolves when listening can start. */
  prepare(): Promise<void>;
  /** Opens the microphone and starts detecting speech. */
  startListening(): Promise<void>;
  /** Closes the microphone. */
  stopListening(): Promise<void>;
  readonly listening: boolean;
  /**
   * Words and names the user is likely to say right now (app names, window titles, on-screen labels,
   * "Groot"). The engine uses them to correct or bias recognition. Replaces the previous list. Cheap and
   * safe to call often; at most a few hundred short phrases.
   */
  setHints?(phrases: string[]): void;
  on(listener: (e: VoiceEvent) => void): () => void;
  dispose(): Promise<void>;
}

/** Factory exported from src/main/voice/index.ts. Called after app 'ready'. */
export type CreateVoiceEngine = (opts: { userDataDir: string; language: string; log?: Logger }) => VoiceEngine;

/* ------------------------------------------------------------------------- */
/* Agent (src/main/agent) <-> UI (src/main/index.ts + renderers)               */
/* ------------------------------------------------------------------------- */

export type Phase =
  | 'idle' // waiting for a request
  | 'listening' // user is speaking
  | 'thinking' // waiting on the model
  | 'acting' // executing actions
  | 'confirm' // waiting for the user to approve a risky action
  | 'paused' // user took over the mouse/keyboard
  | 'done' // finished; shows the reply until the next request
  | 'error';

export interface BarState {
  phase: Phase;
  /** Live transcript while listening. */
  partial?: string;
  /** The request being worked on. */
  request?: string;
  /** One short line describing the current step, e.g. "Clicking Save". */
  status?: string;
  /** Final answer / result text. */
  reply?: string;
  /** Present in phase 'confirm'. */
  confirm?: { id: string; prompt: string };
  error?: string;
  backend: BackendId;
  tier: SpeedTier;
  /** Model id actually in use. */
  model?: string;
  micOn: boolean;
  /** Voice model loading progress 0..1 while it is loading. */
  voiceLoading?: number;
  /** Latency of the last request: ms from submit to first action / first reply text. */
  lastLatencyMs?: number;
  /** Step counter of the running task. */
  step?: number;
}

export type Shape =
  | { kind: 'box'; rect: Rect; label?: string }
  | { kind: 'arrow'; from: Point; to: Point; label?: string }
  | { kind: 'circle'; center: Point; radius: number; label?: string }
  | { kind: 'label'; at: Point; text: string };

/** Commands for the full-screen click-through overlay. Coordinates are physical px. */
export type OverlayCmd =
  /** Glide Groot's own pointer to a spot over `ms` milliseconds (0 = jump). */
  | { t: 'pointer'; x: number; y: number; ms: number }
  /** Click ripple at a spot. */
  | { t: 'click'; x: number; y: number }
  /** Briefly outline the element being acted on. */
  | { t: 'highlight'; rect: Rect; label?: string; ttlMs: number }
  /** Persistent drawings that explain something to the user. They stay until cleared. */
  | { t: 'annotate'; id: string; shapes: Shape[] }
  | { t: 'clear'; what: 'all' | 'annotations' | 'transient' }
  /** Show / hide Groot's pointer. */
  | { t: 'pointerVisible'; visible: boolean };

export type AgentEvent =
  | { event: 'state'; state: BarState }
  | { event: 'overlay'; cmd: OverlayCmd }
  /** Text Groot wants spoken aloud (only emitted when settings.speakReplies). */
  | { event: 'speak'; text: string }
  /** Vocabulary likely to be spoken next (see VoiceEngine.setHints). Emitted when it changes. */
  | { event: 'hints'; phrases: string[] };

/** The brain: turns a request into actions. Implemented in src/main/agent. */
export interface AgentController {
  /** The panel was opened: pre-warm the backend and pre-capture the screen. Cheap, idempotent. */
  activate(): void;
  /** The panel was hidden: stop any task, release resources that are costly to keep. */
  deactivate(): void;
  /** A new request (typed, or a final voice transcript). If a task is running this redirects it. */
  submit(text: string, source: 'voice' | 'typed'): void;
  /** Voice activity started: grab the screen now so the request can go out the moment speech ends. */
  speechStarted(): void;
  /**
   * Live transcript. `stableChars` = leading characters that will not change any more (see VoiceEvent
   * 'partial'). With settings.eager the agent starts executing complete leading clauses right away,
   * while the user is still speaking, and treats the rest of the utterance as more steps of the same task.
   */
  speechPartial(text: string, stableChars?: number): void;
  /**
   * Optional speed-up: the speaker has probably finished (see VoiceEvent 'tentative'). The agent may start the
   * model call now, holding back all actions until submit() arrives with the same text; if speech continues
   * (another speechPartial) or the final text differs, the speculative call is cancelled and discarded.
   */
  speechTentative?(text: string): void;
  /** Speech ended without words. */
  speechDiscarded(): void;
  /** Stop the running task immediately. */
  stop(reason?: string): void;
  /** Answer the pending confirmation. */
  resolveConfirm(id: string, approved: boolean): void;
  /** Resume after a pause (user took over). */
  resume(): void;
  /** Apply changed settings (backend, tier, review mode, ...). */
  applySettings(settings: Settings): void;
  getState(): BarState;
  on(listener: (e: AgentEvent) => void): () => void;
  /** Forget all remembered recipes (replayed action sequences). Optional. */
  clearRecipes?(): void;
  dispose(): Promise<void>;
}

/** Factory exported from src/main/agent/index.ts. */
export type CreateAgent = (deps: {
  helper: HelperClient;
  createBackend: CreateBackend;
  settings: Settings;
  log?: Logger;
  /** Where the agent keeps its own data (recipes.json). Default: %APPDATA%\Groot. */
  userDataDir?: string;
}) => AgentController;

/* ------------------------------------------------------------------------- */
/* Settings (persisted as JSON in userData by src/main/settings.ts)            */
/* ------------------------------------------------------------------------- */

export interface Settings {
  backend: BackendId;
  tier: SpeedTier;
  /** Optional explicit model id per backend, overriding the tier default. */
  models: Partial<Record<BackendId, string>>;
  /**
   * always: every state-changing batch needs approval. risky: only irreversible/outward-facing
   * actions (send, delete, purchase, publish ...). never: nothing pauses.
   * The UI offers exactly two choices: "Ask before risky actions" (risky) and "Allow everything" (never).
   * A stored 'always' is shown and treated as 'risky'.
   */
  review: 'always' | 'risky' | 'never';
  /** How Groot's on-screen pointer animates. instant = no waiting on animation at all. */
  actionPace: 'careful' | 'normal' | 'instant';
  /** auto: send a screenshot only when the accessibility tree is not enough. always: every turn. */
  vision: 'auto' | 'always';
  voiceEnabled: boolean;
  /** Start listening automatically when the panel opens. */
  autoListen: boolean;
  speakReplies: boolean;
  /** BCP-47 language tag or 'auto'. */
  language: string;
  /** Free-text preferences appended to the system prompt. */
  customInstructions: string;
  /**
   * The user's own words: names of people, projects, channels and apps that speech recognition should
   * know (e.g. "Kartik"). Always included in the voice hints.
   */
  vocabulary: string[];
  hotkeys: {
    /** Electron accelerator that shows/hides the panel. */
    toggle: string;
    /** Hold-to-talk accelerator, empty to disable. */
    pushToTalk: string;
  };
  /** Start the model call on a probable end of speech, before the endpoint is confirmed (uses a little extra quota). */
  speculate: boolean;
  /**
   * Act while the user is still speaking: a complete leading clause of the live transcript ("open Slack …")
   * starts executing at once, and what follows is appended to the same task. Risky actions always wait for
   * the end of the utterance.
   */
  eager: boolean;
  /** Remember action sequences that worked and replay them locally for repeated requests, with no model call. */
  recipes: boolean;
  /**
   * How much text Groot shows next to its logo. minimal (default): nothing while listening or working; only
   * approval questions, answers to questions and errors appear, briefly. full: also the live transcript and
   * the current step.
   */
  captions: 'minimal' | 'full';
  /** Pause when the user moves the mouse or types during a task. */
  pauseOnUserInput: boolean;
  /**
   * Draw Groot's own pointer, click ripples and target outlines while it works. Off by default: the user
   * found them distracting. Drawings the user explicitly asks for ("show me where…") are always shown.
   */
  showActions: boolean;
  launchAtLogin: boolean;
  /** Last panel position (physical px), null = default placement. */
  panelPosition: Point | null;
  onboarded: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  backend: 'claude',
  tier: 'fastest',
  models: {},
  review: 'risky',
  actionPace: 'instant',
  vision: 'auto',
  voiceEnabled: false,
  autoListen: false,
  speakReplies: false,
  language: 'auto',
  customInstructions: '',
  vocabulary: [],
  hotkeys: { toggle: 'Control+Alt+Space', pushToTalk: '' },
  speculate: true,
  eager: true,
  recipes: true,
  captions: 'minimal',
  pauseOnUserInput: true,
  showActions: false,
  launchAtLogin: false,
  panelPosition: null,
  onboarded: false,
};

/* ------------------------------------------------------------------------- */
/* Renderer IPC (preload exposes window.groot)                                 */
/* ------------------------------------------------------------------------- */

/** Channel names. main -> renderer use webContents.send; renderer -> main use ipcRenderer.send / invoke. */
export const IPC = {
  // main -> bar
  barState: 'bar:state',
  // bar -> main
  barSubmit: 'bar:submit', // (text: string)
  barStop: 'bar:stop',
  barConfirm: 'bar:confirm', // (id: string, approved: boolean)
  barResume: 'bar:resume',
  barToggleMic: 'bar:toggleMic',
  barHide: 'bar:hide',
  barOpenSettings: 'bar:openSettings',
  barResize: 'bar:resize', // (height: number in CSS px) the bar asks main to fit the window to its content
  barDragBy: 'bar:dragBy', // (dx: number, dy: number in CSS px)
  barDragEnd: 'bar:dragEnd',
  // main -> overlay
  overlayCmd: 'overlay:cmd',
  // settings window <-> main (invoke)
  settingsGet: 'settings:get', // () => Settings
  settingsSet: 'settings:set', // (patch: Partial<Settings>) => Settings
  settingsChanged: 'settings:changed', // main -> any renderer (settings: Settings)
  backendStatus: 'backend:status', // (id: BackendId) => BackendAvailability
  backendModels: 'backend:models', // (id: BackendId) => ModelChoice[]
  appInfo: 'app:info', // () => { version: string }
} as const;

export interface Logger {
  debug(msg: string, data?: unknown): void;
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
}
