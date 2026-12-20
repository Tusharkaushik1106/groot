/**
 * Executor: turns one parsed action line into helper InputSteps, overlay commands and a
 * status line, applies the local safety checks, and runs it.
 */
import type { AppEntry, HelperClient, InputStep, OverlayCmd, Point, Rect, Settings, Shape, Snapshot, StepResult, UiElement, WindowInfo } from '../../shared/types';
import type { Line, Target } from './language';
import type { ElementRefs, RefEntry, View } from './refs';
import { center, toScreen } from './refs';
import { elementRisk, keyRisk, launchRisk, passwordTextAllowed } from './safety';
import { findApp, processesFor, wantsNewInstance } from './fastpath';

export interface ExecEnv {
  helper: HelperClient;
  refs: ElementRefs;
  /** Coordinate space of @x,y targets (the last screenshot/view described to the model). */
  view: View | null;
  /** Latest snapshot described to the model (windows, focused element). May be null for fast-path runs. */
  snap: Snapshot | null;
  /** Fresh window list (fast path) when no snapshot is available. */
  windows: WindowInfo[];
  apps: AppEntry[];
  pace: Settings['actionPace'];
  overlay(cmd: OverlayCmd): void;
  signal: AbortSignal;
  /** Everything the user said/typed in this request (password rule). */
  userTexts: string[];
  isOwnHwnd(hwnd: number): boolean;
  /** Window that keyboard input should go to when Groot's own panel is in front; null if none needed. */
  refocusHwnd(): number | null;
  /** How long a launched app may take to show a window (default OPEN_VERIFY_MS). */
  openVerifyMs?: number;
}

export interface Planned {
  steps: InputStep[];
  status: string;
  /** Element being acted on (for highlight / confirm). */
  el?: RefEntry;
  /** Screen point the action lands on (for the pointer). */
  point?: Point;
  /** Local risk prompt, when the action looks risky by itself. */
  risk?: string;
  /** Overlay annotation instead of steps. */
  annotate?: OverlayCmd;
  /** wait TITLE: wait for that window, then verify it is in front. */
  waitTitle?: string;
  /** Plain settle wait. */
  settle?: boolean;
  /** Never log/echo text (password). */
  secret?: boolean;
  /** Wait for the screen (or this window) after the steps succeed, e.g. after a launch. */
  settleAfter?: { untilWindow?: string };
  /** Open an app by name: focus a running window or launch, then verify a window of it is in front. */
  openApp?: OpenApp;
}

export interface OpenApp {
  launchTarget: string;
  /** Display name ("Discord"). */
  name: string;
  /** What its window titles usually contain/end with ("Notepad"). */
  title: string;
  /** Process names of a running instance ("discord.exe"). */
  procs: string[];
  /** The user asked for a new window/instance: launch even if one is running. */
  newInstance: boolean;
}

/** How an `open` of an app ended, for replies and the task log. */
export type OpenPath = 'focused-existing' | 'launched' | 'unconfirmed';

export type PlanError ={ error: string; code: 'stale' | 'invalid' | 'elevated' | 'blocked' | 'not_found' };

export interface ExecResult {
  ok: boolean;
  note?: string;
  code?: string;
  ms: number;
  at?: Point;
  /** The helper reported elevated (UIPI) for the target. */
  elevated?: boolean;
  /** When the input steps finished (before any post-action settle). */
  actedAt?: number;
  /** For `open` of an app: what actually happened. */
  openPath?: OpenPath;
  openName?: string;
}

export const WAIT_QUIET_MS = 120;
export const WAIT_TIMEOUT_MS = 1500;
export const WAIT_WINDOW_TIMEOUT_MS = 6000;
export const PASTE_THRESHOLD = 300;
export const LAUNCH_SETTLE_MS = 3000;

const PACE = {
  instant: { before: 0, after: 0 },
  normal: { before: 120, after: 0 },
  careful: { before: 400, after: 250 },
} as const;

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function label(el: UiElement | undefined): string {
  if (!el) return '';
  const n = clip(el.name || el.value || '', 32);
  return n ? ` ${n}` : ` ${el.role}`;
}

function chordLabel(c: string): string {
  return c
    .split('+')
    .map((k) => (k.length === 1 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1)))
    .join('+');
}

function windowsOf(env: ExecEnv): WindowInfo[] {
  return (env.snap?.windows ?? env.windows).filter((w) => !env.isOwnHwnd(w.hwnd));
}

function fgOf(env: ExecEnv): WindowInfo | null {
  const ws = windowsOf(env);
  const fg = env.snap?.foreground;
  if (fg && !env.isOwnHwnd(fg.hwnd)) return fg;
  return ws.find((w) => !w.minimized) ?? null;
}

function findWin(env: ExecEnv, match: string): WindowInfo | null {
  const m = match.toLowerCase();
  const ws = windowsOf(env);
  return (
    ws.find((w) => w.title.toLowerCase() === m) ??
    ws.find((w) => w.title.toLowerCase().includes(m)) ??
    ws.find((w) => w.process.toLowerCase().replace(/\.exe$/, '') === m.replace(/\.exe$/, '')) ??
    null
  );
}

function focusedElement(env: ExecEnv): UiElement | null {
  for (const e of env.refs.entries()) if (/f/.test(e.el.flags)) return e.el;
  return null;
}

function windowElements(env: ExecEnv, hwnd?: number): UiElement[] {
  const all = env.refs.entries().map((e) => e.el);
  return hwnd === undefined ? all : all.filter((e) => e.hwnd === hwnd);
}

function isElevatedHwnd(env: ExecEnv, hwnd: number): boolean {
  return !!windowsOf(env).find((w) => w.hwnd === hwnd && w.elevated);
}

type Resolved = { el?: RefEntry; point: Point } | PlanError;

function resolveTarget(t: Target, env: ExecEnv): Resolved {
  if (t.kind === 'el') {
    const e = env.refs.resolve(t.ref);
    if (!e) {
      return env.refs.issued(t.ref)
        ? { code: 'stale', error: `element ${t.ref} is no longer on screen` }
        : { code: 'invalid', error: `element ${t.ref} was never listed` };
    }
    if (isElevatedHwnd(env, e.el.hwnd)) return { code: 'elevated', error: 'that window runs as administrator' };
    return { el: e, point: center(e.el.rect) };
  }
  const view = env.view ?? (env.snap ? null : null);
  if (!view) return { code: 'invalid', error: 'no screenshot coordinates available; use an element id or look' };
  const p = toScreen({ x: t.x, y: t.y }, view);
  const r = view.region;
  if (p.x < r.x - 2 || p.y < r.y - 2 || p.x > r.x + r.w + 2 || p.y > r.y + r.h + 2) return { code: 'invalid', error: `@${t.x},${t.y} is outside the screenshot` };
  return { point: p };
}

function isErr(r: unknown): r is PlanError {
  return !!r && typeof r === 'object' && 'error' in (r as PlanError);
}

function looksLikeUri(t: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(t) || /^[\\/]/.test(t) || /^[a-z]:\\/i.test(t) || /^[\w-]+(\.[\w-]+)+(\/|$)/i.test(t);
}

let annSeq = 0;

/** Plans one state-changing or overlay action. Control lines (say/done/...) are handled by the loop. */
export function planAction(line: Line, env: ExecEnv): Planned | PlanError {
  const pre: InputStep[] = [];
  const keyboardPrefocus = () => {
    const h = env.refocusHwnd();
    if (h !== null) pre.push({ t: 'focusWindow', hwnd: h });
  };
  switch (line.op) {
    case 'click': {
      const r = resolveTarget(line.target, env);
      if (isErr(r)) return r;
      const verb = line.count === 2 ? 'Double-clicking' : line.button === 'right' ? 'Right-clicking' : 'Clicking';
      const steps: InputStep[] = r.el
        ? [{ t: 'clickEl', id: r.el.el.id, gen: r.el.gen, button: line.button === 'left' ? undefined : line.button, count: line.count === 2 ? 2 : undefined }]
        : [{ t: 'click', x: r.point.x, y: r.point.y, button: line.button === 'left' ? undefined : line.button, count: line.count === 2 ? 2 : undefined }];
      let risk: string | undefined;
      if (r.el && line.button === 'left') {
        const rr = elementRisk(r.el.el);
        if (rr) risk = `Click "${clip(r.el.el.name, 40)}"?`;
      }
      return { steps, status: `${verb}${label(r.el?.el)}`.trim(), el: r.el, point: r.point, risk };
    }
    case 'type': {
      let el: RefEntry | undefined;
      let point: Point | undefined;
      if (line.target) {
        const r = resolveTarget(line.target, env);
        if (isErr(r)) return r;
        el = r.el;
        point = r.point;
      }
      const targetEl = el?.el ?? focusedElement(env);
      const secret = !!targetEl && /p/.test(targetEl.flags);
      if (secret && !passwordTextAllowed(line.text, env.userTexts)) {
        return { code: 'blocked', error: 'will not type text the user did not say into a password field; ask the user' };
      }
      const steps: InputStep[] = [];
      // An empty settable edit: setValue is instant and cannot land in the wrong place.
      const settable = !!el && !secret && el.el.role === 'edit' && /v/.test(el.el.flags) && !el.el.value && !line.text.includes('\n');
      if (settable && el) steps.push({ t: 'setValue', id: el.el.id, gen: el.gen, text: line.text });
      else {
        if (el) steps.push({ t: 'focusEl', id: el.el.id, gen: el.gen });
        else if (line.target && point) steps.push({ t: 'click', x: point.x, y: point.y });
        else keyboardPrefocus();
        if (!secret && line.text.length > PASTE_THRESHOLD) steps.push({ t: 'paste', text: line.text });
        else if (line.text) steps.push({ t: 'type', text: line.text });
      }
      let risk: string | undefined;
      if (line.then) {
        steps.push({ t: 'key', chord: line.then });
        if (line.then === 'enter') risk = keyRisk('enter', { focused: targetEl, windowElements: windowElements(env, targetEl?.hwnd) }) ?? undefined;
      }
      const fg = fgOf(env);
      if (!el && fg?.elevated) return { code: 'elevated', error: 'the window in front runs as administrator' };
      return { steps: [...pre, ...steps], status: secret ? 'Typing password' : `Typing "${clip(line.text, 28)}"`, el, point, risk, secret };
    }
    case 'set': {
      const r = resolveTarget({ kind: 'el', ref: line.ref }, env);
      if (isErr(r)) return r;
      const el = r.el!;
      const secret = /p/.test(el.el.flags);
      if (secret && !passwordTextAllowed(line.text, env.userTexts)) {
        return { code: 'blocked', error: 'will not put text the user did not say into a password field; ask the user' };
      }
      const steps: InputStep[] = [{ t: 'setValue', id: el.el.id, gen: el.gen, text: line.text }];
      let risk: string | undefined;
      if (line.then) {
        steps.push({ t: 'key', chord: line.then });
        if (line.then === 'enter') risk = keyRisk('enter', { focused: el.el, windowElements: windowElements(env, el.el.hwnd) }) ?? undefined;
      }
      return { steps, status: secret ? 'Filling password' : `Filling${label(el.el)}`, el, point: r.point, risk, secret };
    }
    case 'key': {
      const fg = fgOf(env);
      if (fg?.elevated) return { code: 'elevated', error: 'the window in front runs as administrator' };
      keyboardPrefocus();
      const steps: InputStep[] = [...pre];
      let risk: string | undefined;
      const focused = focusedElement(env);
      for (const c of line.chords) {
        steps.push(line.repeat > 1 && line.chords.length === 1 ? { t: 'key', chord: c, repeat: line.repeat } : { t: 'key', chord: c });
        risk ??= keyRisk(c, { focused, windowElements: windowElements(env, fg?.hwnd) }) ?? undefined;
      }
      if (line.repeat > 1 && line.chords.length > 1) {
        const seq = steps.slice(pre.length);
        for (let i = 1; i < line.repeat; i++) steps.push(...seq);
      }
      const lbl = line.chords.map(chordLabel).join(', ');
      return { steps, status: `Pressing ${lbl}${line.repeat > 1 ? ` ×${line.repeat}` : ''}`, risk };
    }
    case 'scroll': {
      let point: Point | undefined;
      let el: RefEntry | undefined;
      if (line.target) {
        const r = resolveTarget(line.target, env);
        if (isErr(r)) return r;
        point = r.point;
        el = r.el;
      } else keyboardPrefocus();
      const n = line.amount;
      const dy = line.dir === 'down' ? n : line.dir === 'up' ? -n : 0;
      const dx = line.dir === 'right' ? n : line.dir === 'left' ? -n : 0;
      const step: InputStep = { t: 'scroll', dy, ...(dx ? { dx } : {}), ...(point ? { x: point.x, y: point.y } : {}) };
      if (!point) {
        // Scroll over the target window's centre rather than wherever the cursor happens to be (often over Groot's panel).
        const fg = fgOf(env);
        if (fg && !fg.minimized) {
          const c = center(fg.rect);
          step.x = c.x;
          step.y = c.y;
        }
      }
      return { steps: [...pre, step], status: `Scrolling ${line.dir}`, el, point };
    }
    case 'drag': {
      const a = resolveTarget(line.from, env);
      if (isErr(a)) return a;
      const b = resolveTarget(line.to, env);
      if (isErr(b)) return b;
      return { steps: [{ t: 'drag', from: a.point, to: b.point, ms: 300 }], status: `Dragging${label(a.el?.el)}`.trim(), el: a.el, point: a.point };
    }
    case 'open': {
      const target = line.target;
      const exeName = /^[\w.-]+\.exe$/i.test(target);
      if (looksLikeUri(target) && !exeName) {
        // URLs, files, folders, ms-settings: launch as asked; let the window arrive before the next line.
        const title = /^ms-settings:/i.test(target) ? 'Settings' : undefined;
        return { steps: [{ t: 'launch', target }], status: `Opening ${clip(target, 40)}`, risk: launchRisk(target) ?? undefined, settleAfter: { untilWindow: title } };
      }
      // An app by name: bring a running instance forward, else launch; verify either way.
      const app = exeName ? null : findApp(target, env.apps);
      const name = app?.name ?? target.replace(/\.exe$/i, '');
      const launchTarget = app?.target ?? target;
      return {
        steps: [],
        status: `Opening ${clip(name, 40)}`,
        risk: launchRisk(launchTarget) ?? undefined,
        openApp: {
          launchTarget,
          name,
          title: app?.title ?? name,
          procs: processesFor(name, target, launchTarget),
          newInstance: wantsNewInstance(env.userTexts),
        },
      };
    }
    case 'focus': {
      const w = findWin(env, line.match);
      if (w?.elevated) return { code: 'elevated', error: `"${clip(w.title, 40)}" runs as administrator` };
      const step: InputStep = w ? { t: 'focusWindow', hwnd: w.hwnd } : { t: 'focusWindow', match: line.match };
      return { steps: [step], status: `Switching to ${clip(w?.title || line.match, 40)}` };
    }
    case 'window': {
      let hwnd: number | undefined;
      if (line.match) {
        const w = findWin(env, line.match);
        if (!w) return { code: 'not_found', error: `no window matches "${line.match}"` };
        hwnd = w.hwnd;
      } else {
        const fg = fgOf(env);
        const rh = env.refocusHwnd();
        hwnd = rh ?? fg?.hwnd;
      }
      if (hwnd !== undefined && isElevatedHwnd(env, hwnd)) return { code: 'elevated', error: 'that window runs as administrator' };
      const verbs: Record<string, string> = { minimize: 'Minimizing', maximize: 'Maximizing', restore: 'Restoring', close: 'Closing', snapLeft: 'Snapping left', snapRight: 'Snapping right' };
      return { steps: [{ t: 'windowOp', op: line.win, ...(hwnd !== undefined ? { hwnd } : {}) }], status: `${verbs[line.win]} the window` };
    }
    case 'wait': {
      if (line.ms !== undefined) return { steps: [{ t: 'wait', ms: line.ms }], status: 'Waiting' };
      if (line.title) return { steps: [], waitTitle: line.title, status: `Waiting for ${clip(line.title, 40)}` };
      return { steps: [], settle: true, status: 'Waiting for the screen' };
    }
    case 'mark': {
      const a = resolveTarget(line.target, env);
      if (isErr(a)) return a;
      const shapes: Shape[] = [];
      const rect: Rect = a.el ? a.el.el.rect : { x: a.point.x - 20, y: a.point.y - 20, w: 40, h: 40 };
      const lab = line.label;
      if (line.shape === 'box') shapes.push({ kind: 'box', rect: pad(rect, 4), label: lab });
      else if (line.shape === 'circle') shapes.push({ kind: 'circle', center: a.point, radius: Math.round(Math.max(rect.w, rect.h) / 2 + 10), label: lab });
      else if (line.shape === 'label') shapes.push({ kind: 'label', at: a.point, text: lab ?? '' });
      else {
        let to = a.point;
        let from: Point;
        if (line.to) {
          const b = resolveTarget(line.to, env);
          if (isErr(b)) return b;
          from = a.point;
          to = b.point;
        } else {
          const scr = env.snap?.screen.rect ?? env.view?.region ?? { x: 0, y: 0, w: 1920, h: 1080 };
          // Come in from the side with more room, ending just outside the element.
          const dx = to.x - scr.x > scr.w / 2 ? -160 : 160;
          const dy = to.y - scr.y > scr.h / 2 ? -110 : 110;
          from = { x: to.x + dx, y: to.y + dy };
          if (a.el) to = { x: to.x + Math.sign(dx) * Math.round(rect.w / 2), y: to.y + Math.sign(dy) * Math.round(rect.h / 2) };
        }
        shapes.push({ kind: 'arrow', from, to, label: lab });
      }
      return { steps: [], status: 'Pointing it out', annotate: { t: 'annotate', id: `ann-${++annSeq}`, shapes }, el: a.el, point: a.point };
    }
  }
  return { code: 'invalid', error: `not an executable action: ${line.op}` };
}

function pad(r: Rect, n: number): Rect {
  return { x: r.x - n, y: r.y - n, w: r.w + 2 * n, h: r.h + 2 * n };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (ms <= 0 || signal?.aborted) return res();
    const t = setTimeout(res, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      res();
    }, { once: true });
  });
}

/** Runs a planned action: overlay, helper.act / waitStable, verification. Never throws. */
export async function runPlanned(p: Planned, env: ExecEnv): Promise<ExecResult> {
  const t0 = Date.now();
  const pace = PACE[env.pace] ?? PACE.instant;
  try {
    if (p.openApp) return await runOpenApp(p.openApp, env, t0);
    if (p.annotate) {
      env.overlay(p.annotate);
      return { ok: true, ms: Date.now() - t0 };
    }
    if (p.waitTitle) {
      const title = p.waitTitle;
      await env.helper.waitStable({ quietMs: WAIT_QUIET_MS, timeoutMs: WAIT_WINDOW_TIMEOUT_MS, untilWindow: title });
      if (env.signal.aborted) return { ok: false, code: 'aborted', ms: Date.now() - t0 };
      const s = await env.helper.snapshot({ image: false, tree: false });
      const fg = s.foreground;
      const hit = !!fg && (fg.title.toLowerCase().includes(title.toLowerCase()) || fg.process.toLowerCase().includes(title.toLowerCase()));
      if (!hit) return { ok: false, code: 'timeout', note: `"${title}" did not come to the front; front is ${fg ? `"${clip(fg.title, 50)}"` : 'nothing'}`, ms: Date.now() - t0 };
      return { ok: true, ms: Date.now() - t0 };
    }
    if (p.settle) {
      await env.helper.waitStable({ quietMs: WAIT_QUIET_MS, timeoutMs: WAIT_TIMEOUT_MS });
      return { ok: true, ms: Date.now() - t0 };
    }
    // Pointer/highlight were already emitted by the loop when the target resolved (feedback never waits).
    if (pace.before) await sleep(pace.before, env.signal);
    if (env.signal.aborted) return { ok: false, code: 'aborted', ms: Date.now() - t0 };
    const results: StepResult[] = await env.helper.act(p.steps, { signal: env.signal });
    const failed = results.find((r) => !r.ok);
    const last = results[results.length - 1];
    const at = failed?.at ?? last?.at ?? p.point;
    if (failed) {
      return {
        ok: false,
        code: failed.code ?? 'failed',
        note: [failed.code, failed.error ?? failed.detail].filter(Boolean).join(': '),
        ms: Date.now() - t0,
        at,
        elevated: failed.code === 'elevated',
      };
    }
    if (results.length < p.steps.length) return { ok: false, code: 'aborted', ms: Date.now() - t0 };
    const actedAt = Date.now();
    if (at && p.steps.some((s) => s.t === 'click' || s.t === 'clickEl')) env.overlay({ t: 'click', x: at.x, y: at.y });
    if (p.settleAfter && !env.signal.aborted) {
      await env.helper
        .waitStable({ quietMs: WAIT_QUIET_MS, timeoutMs: p.settleAfter.untilWindow ? LAUNCH_SETTLE_MS : WAIT_TIMEOUT_MS, untilWindow: p.settleAfter.untilWindow })
        .catch(() => null); // the launch itself succeeded
    }
    if (pace.after) await sleep(pace.after, env.signal);
    return { ok: true, ms: Date.now() - t0, at, actedAt, note: p.secret ? undefined : shortDetail(last?.detail) };
  } catch (err) {
    return { ok: false, code: 'helper', note: `helper error: ${(err as Error)?.message ?? String(err)}`, ms: Date.now() - t0 };
  }
}

/** Verification budget after an open: the app's window must be in front within this. */
export const OPEN_VERIFY_MS = 10000;
const OPEN_POLL_MS = 100;

function appWindow(o: OpenApp, ws: WindowInfo[], isOwn: (h: number) => boolean): WindowInfo | null {
  const t = o.title.toLowerCase();
  const mine = ws.filter((w) => !isOwn(w.hwnd) && w.title.trim());
  // Z-order is front first, so the first match is the most recently active window.
  return (
    mine.find((w) => o.procs.includes(w.process.toLowerCase())) ??
    mine.find((w) => {
      const wt = w.title.toLowerCase();
      return wt === t || wt.endsWith(` - ${t}`) || wt.endsWith(` | ${t}`);
    }) ??
    null
  );
}

function isApp(o: OpenApp, w: WindowInfo | null, isOwn: (h: number) => boolean): boolean {
  return !!w && appWindow(o, [w], isOwn) !== null;
}

/**
 * open <app> never claims an open that was not seen:
 * 1. unless a new instance was asked for, a running window of the app (even minimized) is restored and focused;
 * 2. otherwise launch, then poll until a window of the app is in front (up to OPEN_VERIFY_MS);
 * 3. if none is in front by then, try once to restore+focus a matching window; else fail as unconfirmed.
 */
async function runOpenApp(o: OpenApp, env: ExecEnv, t0: number): Promise<ExecResult> {
  const peek = () => env.helper.snapshot({ tree: false, image: false });
  const aborted = (): ExecResult => ({ ok: false, code: 'aborted', ms: Date.now() - t0 });
  const focusExisting = async (w: WindowInfo): Promise<boolean> => {
    if (w.elevated) return false;
    const steps: InputStep[] = w.minimized ? [{ t: 'windowOp', op: 'restore', hwnd: w.hwnd }, { t: 'focusWindow', hwnd: w.hwnd }] : [{ t: 'focusWindow', hwnd: w.hwnd }];
    const rs = await env.helper.act(steps, { signal: env.signal });
    if (rs.length < steps.length || rs.some((r) => !r.ok)) return false;
    const s = await peek();
    return isApp(o, s.foreground, env.isOwnHwnd);
  };

  if (!o.newInstance) {
    const s = await peek();
    const w = appWindow(o, s.windows, env.isOwnHwnd);
    if (w) {
      if (w.elevated) return { ok: false, code: 'elevated', note: `"${clip(w.title, 40)}" runs as administrator`, ms: Date.now() - t0, elevated: true, openName: o.name };
      if (env.signal.aborted) return aborted();
      if (await focusExisting(w)) return { ok: true, ms: Date.now() - t0, actedAt: Date.now(), openPath: 'focused-existing', openName: o.name, note: `brought the running ${o.name} to the front` };
      // Could not bring it forward: launch (single-instance apps usually surface their window then).
    }
  }
  if (env.signal.aborted) return aborted();
  const rs = await env.helper.act([{ t: 'launch', target: o.launchTarget }], { signal: env.signal });
  const r = rs[0];
  if (!r) return aborted();
  // A helper call abandoned as stuck is not a failed launch: the shell usually completes it anyway.
  const stuck = !r.ok && /abandon|stuck|timeout/i.test(`${r.code ?? ''} ${r.error ?? ''} ${r.detail ?? ''}`);
  if (!r.ok && !stuck) return { ok: false, code: r.code ?? 'failed', note: [r.code, r.error ?? r.detail].filter(Boolean).join(': '), ms: Date.now() - t0, openName: o.name };
  const actedAt = Date.now();
  // A launch ("launching Discord") is unconfirmed until a window of the app is in front: poll
  // cheaply (no tree) every OPEN_POLL_MS up to openVerifyMs. Never handed to the model meanwhile.
  const verifyMs = env.openVerifyMs ?? OPEN_VERIFY_MS;
  const deadline = actedAt + verifyMs;
  let lastFocusTry = actedAt;
  for (;;) {
    if (env.signal.aborted) return aborted();
    const s = await peek().catch(() => null);
    if (s && isApp(o, s.foreground, env.isOwnHwnd)) return { ok: true, ms: Date.now() - t0, actedAt, openPath: 'launched', openName: o.name, note: `launched ${o.name}` };
    // Its window exists but lost the focus race: bring it forward (at most once a second).
    const bw = s ? appWindow(o, s.windows, env.isOwnHwnd) : null;
    if (bw && Date.now() - lastFocusTry >= 1000) {
      lastFocusTry = Date.now();
      if (await focusExisting(bw)) return { ok: true, ms: Date.now() - t0, actedAt, openPath: 'launched', openName: o.name, note: `launched ${o.name} and brought it to the front` };
    }
    if (Date.now() >= deadline) {
      return { ok: false, code: 'timeout', note: `launched ${o.name} but no ${o.name} window came to the front within ${Math.round(verifyMs / 1000)} s`, ms: Date.now() - t0, openPath: 'unconfirmed', openName: o.name };
    }
    await sleep(OPEN_POLL_MS, env.signal);
  }
}

function shortDetail(d?: string): string | undefined {
  if (!d) return undefined;
  return d.length > 60 ? d.slice(0, 59) + '…' : d;
}
