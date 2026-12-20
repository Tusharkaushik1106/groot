/**
 * The orb renderer: the user's motion artwork (assets/motion) shows BarState, one <img>
 * swapped per state. A caption bubble appears below it only when words are needed,
 * and a one-line text input on demand.
 *
 * Playback (per the motion README): loops just play; one-shots (done, error, appear,
 * disappear) restart from frame 0 on every play via a fresh Blob URL, their timer starts
 * on load, and when it ends they go to the state the agent is in now (the manifest
 * `next` for idle) unless a newer state already interrupted them. Every file is turned
 * into a decoded image at startup so a state change never waits on I/O.
 */
import type { BarApi } from '../../preload/bar';
import type { BarState, Phase, Settings } from '../../shared/types';
import type { MotionSet } from '../../main/windows/channels';

const groot = (window as unknown as { groot: BarApi }).groot;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const stage = $('stage');
const orb = $('orb');
const art = $('art');
const img = $<HTMLImageElement>('img');
const bubble = $('bubble');
const btext = $('btext');
const typer = $('typer');
const ask = $<HTMLInputElement>('ask');

const WIN_W = 360;
const RUNNING: ReadonlySet<Phase> = new Set<Phase>(['thinking', 'acting', 'confirm', 'paused']);
const ACCOUNT_PROBLEM = /sign(ed)? ?in|log ?in|auth|account|subscription|install|backend|claude|codex|settings/i;
const TRIVIAL_REPLY = /^\s*(done|ok|okay|stopped)[.!]?\s*$/i;
/** The agent's step labels for text entry start like this ("Typing…", "Typing \"hello\"", "Filling in…"). */
const TYPING_STATUS = /^(typing|filling in|pasting|entering)/i;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

let state: BarState | null = null;
let captions: Settings['captions'] = 'minimal';
let typerOpen = false;
let speaking = false;
let orbX = WIN_W / 2;

function setData(el: HTMLElement, key: string, value: string): void {
  if (el.dataset[key] !== value) el.dataset[key] = value;
}
function setText(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}
const rm = () => reduceMotion.matches;

/* ------------------------------------------------------------------ motion player */
let motion: MotionSet | null = null;
const loopUrls: Record<string, string> = {};
let staticUrl = '';
let current = '';
let oneShot: string | null = null;
let oneShotTimer = 0;
let oneShotUrl = '';
const svgBlob = (text: string) => URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));

async function loadMotion(): Promise<void> {
  const m = await groot.getMotion();
  if (!m) return;
  staticUrl = svgBlob(m.bloom);
  const decodes: Promise<unknown>[] = [];
  for (const [name, st] of Object.entries(m.manifest.states)) {
    const url = svgBlob(m.svgs[name] ?? m.bloom);
    // Loops keep this URL; one-shots use it only to warm the decoder (each play gets a fresh URL).
    if (st.mode === 'once') decodes.push(decodeUrl(url).then(() => URL.revokeObjectURL(url)));
    else {
      loopUrls[name] = url;
      decodes.push(decodeUrl(url));
    }
  }
  decodes.push(decodeUrl(staticUrl));
  await Promise.all(decodes);
  motion = m; // only now: nothing plays until every file is decoded
}
function decodeUrl(url: string): Promise<void> {
  const i = new Image();
  i.src = url;
  return i.decode().catch(() => {});
}

/** The artwork the agent's current state calls for. */
function wanted(): string {
  const s = state;
  if (!s) return 'idle';
  const quiet = s.phase === 'idle' || s.phase === 'done' || s.phase === 'error';
  if (quiet && s.voiceLoading != null) return 'loading';
  if (quiet && speaking) return 'speaking';
  switch (s.phase) {
    case 'listening':
      return 'listening';
    case 'thinking':
      return 'thinking';
    case 'acting':
      return s.status && TYPING_STATUS.test(s.status) ? 'typing' : 'acting';
    case 'confirm':
      return 'needs-approval';
    case 'paused':
      return 'paused';
    default:
      return 'idle';
  }
}

function show(name: string): void {
  if (!motion) return;
  const st = motion.manifest.states[name];
  if (!st) return;
  if (rm()) {
    // Reduced motion: the static mark, with state carried by opacity only.
    if (img.src !== staticUrl) img.src = staticUrl;
    art.style.opacity = name === 'paused' ? '0.45' : name === 'idle' ? '0.85' : name === 'disappear' ? '0' : '1';
    if (current !== name) groot.visual(name);
    current = name;
    if (st.mode === 'once') endOneShotAfter(name, st.durationMs, st.next);
    return;
  }
  art.style.opacity = '';
  if (st.mode === 'once') {
    clearTimeout(oneShotTimer);
    oneShot = name;
    const prevUrl = oneShotUrl;
    oneShotUrl = svgBlob(motion.svgs[name]);
    img.onload = () => {
      img.onload = null;
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      endOneShotAfter(name, st.durationMs, st.next);
    };
    img.src = oneShotUrl;
  } else {
    if (current === name && !oneShot) return;
    img.onload = null;
    img.src = loopUrls[name];
  }
  current = name;
  groot.visual(name);
}
function endOneShotAfter(name: string, ms: number, next?: string): void {
  clearTimeout(oneShotTimer);
  oneShot = name;
  oneShotTimer = window.setTimeout(() => {
    if (oneShot !== name) return;
    oneShot = null;
    if (next === 'hidden') return; // main hides the window
    show(wanted());
  }, ms);
}
/** Plays a one-shot; a later state change interrupts it. */
function playOnce(name: string): void {
  show(name);
}
function sync(): void {
  if (oneShot === 'disappear') return;
  if (oneShot) {
    // A newer state interrupts a one-shot, except while appear/done/error are still saying their piece over idle.
    const w = wanted();
    if (w === 'idle' || (oneShot === 'error' && state?.phase === 'error')) return;
    clearTimeout(oneShotTimer);
    oneShot = null;
    show(w);
    return;
  }
  show(wanted());
}

/* ------------------------------------------------------------------ microphone level -> artwork */
let target = 0;
let level = 0;
let levelRaf = 0;
function levelFrame(): void {
  levelRaf = 0;
  level += (target - level) * (target > level ? 0.55 : 0.18);
  const phase = state?.phase;
  const listening = phase === 'listening';
  const micOpen = !!state?.micOn && (phase === 'idle' || phase === 'done');
  if (!listening && !micOpen) {
    art.style.removeProperty('--swell');
    art.style.removeProperty('--lift');
    level = 0;
    return;
  }
  const v = Math.min(1, Math.sqrt(level) * 1.2);
  if (rm()) {
    art.style.opacity = (0.7 + 0.3 * v).toFixed(3);
  } else {
    art.style.setProperty('--swell', (1 + (listening ? 0.12 : 0.04) * v).toFixed(3));
    art.style.setProperty('--lift', (1 + (listening ? 0.4 : 0.15) * v).toFixed(3));
  }
  if (Math.abs(target - level) > 0.004 || target > 0.01) levelRaf = requestAnimationFrame(levelFrame);
}
groot.onLevel((v) => {
  target = Math.max(0, Math.min(1, v));
  if (!levelRaf) levelRaf = requestAnimationFrame(levelFrame);
});

/* ------------------------------------------------------------------ caption bubble */
type Kind = 'none' | 'confirm' | 'reply' | 'error' | 'live';
let shownKey = '';
let dismissedKey = '';
let fadeTimer = 0;
let hovering = false;

function captionFor(s: BarState): { kind: Kind; text: string; key: string; ms: number } {
  if (s.phase === 'confirm' && s.confirm) return { kind: 'confirm', text: s.confirm.prompt, key: `c:${s.confirm.id}`, ms: 0 };
  if (s.phase === 'error' && s.error) return { kind: 'error', text: s.error, key: `e:${s.error}`, ms: 9000 };
  if (s.phase === 'done' && s.reply && !TRIVIAL_REPLY.test(s.reply))
    return { kind: 'reply', text: s.reply, key: `r:${s.request ?? ''}:${s.reply}`, ms: Math.min(16000, 4500 + s.reply.length * 45) };
  if (captions === 'full') {
    if (s.phase === 'listening' && s.partial) return { kind: 'live', text: s.partial, key: 'live:listen', ms: 0 };
    if ((s.phase === 'thinking' || s.phase === 'acting') && s.status)
      return { kind: 'live', text: s.step ? `${s.status}  (step ${s.step})` : s.status, key: `live:work:${s.request ?? ''}`, ms: 0 };
  }
  return { kind: 'none', text: '', key: '', ms: 0 };
}
function scheduleFade(ms: number): void {
  clearTimeout(fadeTimer);
  if (ms <= 0) return;
  fadeTimer = window.setTimeout(() => {
    if (hovering) return scheduleFade(2500);
    dismissedKey = shownKey;
    hideBubble();
  }, ms);
}
function hideBubble(): void {
  setData(stage, 'bubble', '0');
  shownKey = '';
  clearTimeout(fadeTimer);
}
/** Centre a box of width w under the logo, kept inside the window. */
function underLogo(el: HTMLElement, w: number): void {
  const left = Math.round(Math.max(4, Math.min(WIN_W - w - 4, orbX - w / 2)));
  el.style.left = `${left}px`;
}
function renderCaption(s: BarState): void {
  const c = captionFor(s);
  if (c.kind === 'none' || c.key === dismissedKey) {
    if (shownKey) hideBubble();
    return;
  }
  setData(stage, 'kind', c.kind);
  setData(stage, 'fix', c.kind === 'error' && ACCOUNT_PROBLEM.test(c.text) ? '1' : '0');
  if (btext.textContent !== c.text) {
    btext.textContent = c.text;
    underLogo(bubble, bubble.offsetWidth);
  }
  if (c.key !== shownKey) {
    shownKey = c.key;
    setData(stage, 'bubble', '1');
    scheduleFade(c.ms);
  }
}

/* ------------------------------------------------------------------ render */
function render(s: BarState): void {
  const prev = state;
  state = s;
  setData(stage, 'phase', s.phase);
  orb.title = RUNNING.has(s.phase)
    ? s.phase === 'paused'
      ? 'Paused. Click to resume. Right-click to stop.'
      : 'Working. Click to stop.'
    : s.micOn
      ? 'Listening. Click to stop listening. Double-click to type.'
      : 'Click to talk. Double-click to type. Right-click for more.';

  if (prev?.phase !== s.phase && s.phase === 'done') playOnce('done');
  else if (prev?.phase !== s.phase && s.phase === 'error') playOnce('error');
  else sync();

  if (!levelRaf && (s.micOn || s.phase === 'listening' || prev?.micOn || prev?.phase === 'listening')) levelRaf = requestAnimationFrame(levelFrame);
  renderCaption(s);
}

/* ------------------------------------------------------------------ hit-testing: pass clicks through outside the artwork */
let interactive = false;
let dragging = false;
function setInteractive(on: boolean): void {
  if (on !== interactive) {
    interactive = on;
    groot.interactive(on);
  }
}
function overTarget(x: number, y: number): boolean {
  const r = orb.getBoundingClientRect();
  // the 56 px logo box in the middle of the 74 px canvas
  if (Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2)) <= 30) return true;
  for (const el of [bubble, typer]) {
    if (getComputedStyle(el).visibility !== 'visible') continue;
    const b = el.getBoundingClientRect();
    if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) return true;
  }
  return false;
}
document.addEventListener('mousemove', (e) => {
  if (dragging || typerOpen) return setInteractive(true);
  setInteractive(overTarget(e.clientX, e.clientY));
});
document.addEventListener('mouseleave', () => {
  if (!dragging && !typerOpen) setInteractive(false);
});
bubble.addEventListener('mouseenter', () => (hovering = true));
bubble.addEventListener('mouseleave', () => (hovering = false));

/* ------------------------------------------------------------------ orb: click / double-click / drag along the top / right-click */
let drag: { x: number; dx: number; raf: number; started: boolean } | null = null;
let clickTimer = 0;
let suppressClick = false;

orb.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  drag = { x: e.screenX, dx: 0, raf: 0, started: false };
  orb.setPointerCapture(e.pointerId);
});
orb.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.screenX - drag.x;
  if (!drag.started && Math.abs(dx) < 4) return;
  drag.started = true;
  dragging = true;
  drag.x = e.screenX;
  drag.dx += dx;
  if (!drag.raf) {
    drag.raf = requestAnimationFrame(() => {
      if (!drag) return;
      drag.raf = 0;
      groot.dragBy(drag.dx, 0);
      drag.dx = 0;
    });
  }
});
function endDrag(e: PointerEvent): void {
  if (!drag) return;
  const d = drag;
  drag = null;
  if (d.raf) cancelAnimationFrame(d.raf);
  if (orb.hasPointerCapture(e.pointerId)) orb.releasePointerCapture(e.pointerId);
  if (d.started) {
    if (d.dx) groot.dragBy(d.dx, 0);
    groot.dragEnd();
    suppressClick = true;
    setTimeout(() => (dragging = false), 0);
  }
}
orb.addEventListener('pointerup', endDrag);
orb.addEventListener('pointercancel', endDrag);

orb.addEventListener('click', () => {
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  // Wait out the double-click window so a double-click does not also toggle the mic.
  clearTimeout(clickTimer);
  clickTimer = window.setTimeout(() => groot.orbClick(), 230);
});
orb.addEventListener('dblclick', () => {
  clearTimeout(clickTimer);
  openTyper();
});
orb.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  clearTimeout(clickTimer);
  groot.menu();
});

/* ------------------------------------------------------------------ caption buttons */
$('yes').addEventListener('click', () => state?.confirm && groot.confirm(state.confirm.id, true));
$('no').addEventListener('click', () => state?.confirm && groot.confirm(state.confirm.id, false));
$('fix').addEventListener('click', () => {
  groot.openSettings();
  dismissedKey = shownKey;
  hideBubble();
  groot.dismiss();
});
btext.addEventListener('click', () => {
  // clicking an answer or error dismisses it (never an approval question)
  const kind = stage.dataset.kind;
  if (kind === 'reply' || kind === 'error') {
    dismissedKey = shownKey;
    hideBubble();
    if (kind === 'error') groot.dismiss();
  }
});

/* ------------------------------------------------------------------ typing */
function openTyper(): void {
  if (typerOpen) return ask.focus();
  typerOpen = true;
  underLogo(typer, 320);
  setData(stage, 'typer', '1');
  setInteractive(true);
  groot.requestFocus();
  ask.focus();
}
function closeTyper(giveBackFocus: boolean): void {
  if (!typerOpen) return;
  typerOpen = false;
  ask.value = '';
  ask.blur();
  setData(stage, 'typer', '0');
  setInteractive(false);
  if (giveBackFocus) groot.releaseFocus();
}
groot.onOpenTyper(openTyper);
window.addEventListener('focus', () => {
  if (typerOpen) ask.focus();
});
window.addEventListener('blur', () => closeTyper(false));
ask.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    const text = ask.value.trim();
    // main hands focus back to the user's app before the agent starts
    typerOpen = false;
    ask.value = '';
    setData(stage, 'typer', '0');
    setInteractive(false);
    if (text) groot.submit(text);
    else groot.releaseFocus();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeTyper(true);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.target === ask) return;
  const s = state;
  if (s?.phase === 'confirm' && s.confirm && (e.key === 'Enter' || e.key === 'Escape')) {
    e.preventDefault();
    groot.confirm(s.confirm.id, e.key === 'Enter');
  } else if (e.key === 'Escape' && s && RUNNING.has(s.phase)) {
    groot.escape();
  }
});

/* ------------------------------------------------------------------ boot */
const syncRm = () => {
  setData(stage, 'rm', rm() ? '1' : '0');
  current = '';
  if (motion) show(oneShot ?? wanted());
};
reduceMotion.addEventListener('change', syncRm);
setData(stage, 'rm', rm() ? '1' : '0');

groot.onLayout((l) => {
  orbX = l.orbX;
  stage.style.setProperty('--orbx', `${orbX}px`);
});
groot.onSpeaking((on) => {
  speaking = on;
  sync();
});
groot.onPlay((name) => {
  if (motion) playOnce(name);
});
groot.onSettings((s) => {
  captions = s.captions;
  if (state) render(state);
});
groot.onState((s) => {
  if (motion) render(s);
  else state = s;
});
void (async () => {
  const [, s, settings] = await Promise.all([loadMotion(), groot.getState(), groot.getSettings()]);
  captions = settings.captions;
  if (!state) state = s;
  // First paint: appear, then whatever the agent is doing.
  playOnce('appear');
  render(state);
})();
