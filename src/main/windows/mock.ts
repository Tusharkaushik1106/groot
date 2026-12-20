/**
 * Dev mock mode (GROOT_MOCK=1): a scripted AgentController and VoiceEngine so the UI can
 * be developed and demonstrated without the real agent / voice / helper.
 *
 * The request text picks the script (case-insensitive keywords):
 *   "send", "delete", "buy", "post"  -> asks for approval before the risky step
 *   "pause", "take over"             -> pauses as if the user grabbed the mouse
 *   "explain", "show", "where"       -> draws persistent annotations and answers
 *   "error"                          -> fails with an account problem
 *   "highlight test"                 -> highlight at physical (100,100,400x200) + labelled boxes at known spots
 *   anything else                    -> a short open-type-save style task
 * Clicking the orb (mic on) speaks a canned request through the mock voice.
 * GROOT_MOCK_AUTORUN=tour plays every orb state in ~14 s (listening, thinking, acting,
 * approval, paused, answer, error); add GROOT_MOCK_SNAP=<dir> to save a PNG of each.
 */
import { screen } from 'electron';
import type {
  AgentController,
  AgentEvent,
  BarState,
  Logger,
  OverlayCmd,
  Point,
  Rect,
  Settings,
  VoiceEngine,
  VoiceEvent,
} from '../../shared/types';

class Cancelled extends Error {}

export interface MockAgent extends AgentController {
  /** The next request (typically the scripted voice one) plays every orb state in turn, for demos and snapshots. */
  tour(): void;
}

export function createMockAgent(initial: Settings, log: Logger): MockAgent {
  let touring = false;
  let settings = initial;
  const listeners = new Set<(e: AgentEvent) => void>();
  let state: BarState = base();
  let run = 0;
  let confirmWait: { id: string; resolve: (ok: boolean) => void } | null = null;
  let resumeWait: (() => void) | null = null;
  let pointerAt: Point | null = null;

  function base(): BarState {
    return { phase: 'idle', backend: settings.backend, tier: settings.tier, model: 'mock-model', micOn: false };
  }
  function emit(e: AgentEvent): void {
    for (const l of listeners) l(e);
  }
  function set(patch: Partial<BarState>, replace = false): void {
    state = replace ? { ...base(), ...patch } : { ...state, ...patch };
    emit({ event: 'state', state });
  }
  function overlay(cmd: OverlayCmd): void {
    emit({ event: 'overlay', cmd });
  }

  function physScreen(): Rect {
    const d = screen.getPrimaryDisplay();
    try {
      const r = screen.dipToScreenRect(null, d.workArea);
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    } catch {
      return { x: 0, y: 0, w: d.workArea.width, h: d.workArea.height };
    }
  }

  function sleep(ms: number, my: number): Promise<void> {
    return new Promise((resolve, reject) =>
      setTimeout(() => (my === run ? resolve() : reject(new Cancelled())), ms),
    );
  }

  function glide(to: Point): number {
    const dist = pointerAt ? Math.hypot(to.x - pointerAt.x, to.y - pointerAt.y) : 0;
    const ms = settings.actionPace === 'instant' ? Math.min(220, 80 + dist / 8) : settings.actionPace === 'normal' ? 380 : 700;
    overlay({ t: 'pointer', x: to.x, y: to.y, ms: pointerAt ? Math.round(ms) : 0 });
    pointerAt = to;
    return ms;
  }

  async function clickOn(rect: Rect, label: string, my: number): Promise<void> {
    const c = { x: Math.round(rect.x + rect.w / 2), y: Math.round(rect.y + rect.h / 2) };
    overlay({ t: 'highlight', rect, label, ttlMs: 900 });
    const ms = glide(c);
    await sleep(settings.actionPace === 'careful' ? ms : Math.min(ms, 120), my);
    overlay({ t: 'click', x: c.x, y: c.y });
  }

  async function task(text: string, my: number): Promise<void> {
    const t0 = Date.now();
    const lower = text.toLowerCase();
    const s = physScreen();
    const at = (fx: number, fy: number, w: number, h: number): Rect => ({
      x: Math.round(s.x + s.w * fx),
      y: Math.round(s.y + s.h * fy),
      w,
      h,
    });
    set({ phase: 'thinking', request: text, status: 'Reading the screen', step: 0, reply: undefined, error: undefined, confirm: undefined, partial: undefined }, true);
    await sleep(350 + Math.random() * 400, my);

    if (lower.includes('error')) {
      set({ phase: 'error', error: 'Claude Code is not signed in. Open Settings and choose a backend that is ready, or run `claude` once to sign in.', status: undefined });
      return;
    }

    const latency = Date.now() - t0;
    overlay({ t: 'pointerVisible', visible: true });

    if (lower.includes('highlight test')) {
      set({ phase: 'acting', status: 'Drawing test shapes at known coordinates', step: 1, lastLatencyMs: latency });
      overlay({ t: 'highlight', rect: { x: 100, y: 100, w: 400, h: 200 }, label: 'physical 100,100 400×200', ttlMs: 15000 });
      overlay({
        t: 'annotate',
        id: 'test',
        shapes: [
          { kind: 'box', rect: { x: 600, y: 100, w: 300, h: 150 }, label: 'box 600,100 300×150' },
          { kind: 'circle', center: { x: 1200, y: 400 }, radius: 80, label: 'circle 1200,400 r80' },
          { kind: 'arrow', from: { x: 600, y: 600 }, to: { x: 900, y: 450 }, label: 'arrow to 900,450' },
          { kind: 'label', at: { x: 100, y: 700 }, text: 'label at 100,700' },
        ],
      });
      glide({ x: 100, y: 100 });
      await sleep(400, my);
      overlay({ t: 'click', x: 100, y: 100 });
      set({ phase: 'done', status: undefined, reply: 'Test shapes drawn. The highlight corners sit on physical (100,100) and (500,300).' });
      return;
    }

    if (lower.includes('explain') || lower.includes('show') || lower.includes('where')) {
      set({ phase: 'acting', status: 'Pointing things out', step: 1, lastLatencyMs: latency });
      const a = at(0.08, 0.1, 360, 64);
      const b = at(0.55, 0.42, 260, 180);
      glide({ x: a.x + a.w / 2, y: a.y + a.h / 2 });
      overlay({
        t: 'annotate',
        id: 'explain',
        shapes: [
          { kind: 'box', rect: a, label: 'Menu bar' },
          { kind: 'arrow', from: { x: b.x - 160, y: b.y + b.h + 120 }, to: { x: b.x - 6, y: b.y + b.h / 2 }, label: 'Your file list' },
          { kind: 'circle', center: { x: b.x + b.w / 2, y: b.y + b.h / 2 }, radius: 110 },
          { kind: 'label', at: { x: a.x, y: a.y + a.h + 40 }, text: 'Save lives under File' },
        ],
      });
      await sleep(600, my);
      set({
        phase: 'done',
        status: undefined,
        reply: 'Save is under File in the menu bar. I outlined it, and circled the file list you asked about. The marks stay until you start a new request.',
      });
      emit({ event: 'speak', text: 'Save is under File in the menu bar.' });
      return;
    }

    const steps: { status: string; rect: Rect; label: string }[] = [
      { status: 'Opening Notepad', rect: at(0.02, 0.95, 48, 40), label: 'Start' },
      { status: 'Clicking the text area', rect: at(0.3, 0.3, 520, 260), label: 'Text editor' },
      { status: 'Typing the note', rect: at(0.3, 0.3, 520, 260), label: 'Text editor' },
      { status: 'Opening the File menu', rect: at(0.21, 0.12, 44, 26), label: 'File' },
    ];
    let step = 0;
    for (const st of steps) {
      step++;
      set({ phase: 'acting', status: st.status, step, lastLatencyMs: latency });
      await clickOn(st.rect, st.label, my);
      await sleep(450 + Math.random() * 350, my);
      if (step === 2 && (lower.includes('pause') || lower.includes('take over'))) {
        set({ phase: 'paused', status: 'You took over' });
        await new Promise<void>((resolve) => (resumeWait = resolve));
        resumeWait = null;
        if (my !== run) throw new Cancelled();
        set({ phase: 'thinking', status: 'Looking at the screen again' });
        await sleep(500, my);
      }
      if (step === 1) {
        set({ phase: 'thinking', status: 'Waiting for the window to settle' });
        await sleep(300, my);
      }
    }

    const risky = ['send', 'delete', 'buy', 'post'].find((w) => lower.includes(w));
    if (risky) {
      const id = `c${Date.now()}`;
      const what = risky === 'send' ? 'Send this email to Priya Raman (priya@example.com)?' : risky === 'delete' ? 'Delete 3 files from Downloads? This cannot be undone.' : risky === 'buy' ? 'Place the order for ₹1,499?' : 'Post this to the team channel?';
      set({ phase: 'confirm', confirm: { id, prompt: what }, status: 'Waiting for your approval' });
      const ok = await new Promise<boolean>((resolve) => (confirmWait = { id, resolve }));
      confirmWait = null;
      if (my !== run) throw new Cancelled();
      if (!ok) {
        set({ phase: 'done', confirm: undefined, status: undefined, reply: 'Okay, I did not do it. Nothing was sent or changed.' });
        return;
      }
      step++;
      set({ phase: 'acting', confirm: undefined, status: risky === 'send' ? 'Sending' : 'Finishing', step });
      await clickOn(at(0.62, 0.7, 120, 36), risky === 'send' ? 'Send' : 'OK', my);
      await sleep(500, my);
    }
    set({
      phase: 'done',
      status: undefined,
      reply: risky === 'send' ? 'Sent the email to Priya.' : 'Done. Notepad is open with your note typed in, and the File menu is ready if you want to save it.',
    });
    emit({ event: 'speak', text: 'Done.' });
  }

  async function tourTask(text: string, my: number): Promise<void> {
    const s = physScreen();
    const r = (fx: number, fy: number, w: number, h: number): Rect => ({ x: Math.round(s.x + s.w * fx), y: Math.round(s.y + s.h * fy), w, h });
    set({ phase: 'thinking', request: text, status: 'Reading the screen', step: 0 }, true);
    await sleep(1300, my);
    overlay({ t: 'pointerVisible', visible: true });
    const steps = ['Opening Notepad', 'Typing the list', 'Opening the File menu'];
    for (let i = 0; i < steps.length; i++) {
      set({ phase: 'acting', status: steps[i], step: i + 1, lastLatencyMs: 640 });
      await clickOn(r(0.3 + i * 0.12, 0.35, 160, 40), steps[i].split(' ').pop() ?? '', my);
      await sleep(480, my);
    }
    set({ phase: 'confirm', status: 'Waiting for your approval', confirm: { id: `tour${Date.now()}`, prompt: 'Send this email to Priya Raman?' } });
    await sleep(1800, my);
    set({ phase: 'acting', status: 'Sending', step: 4, confirm: undefined });
    await sleep(450, my);
    set({ phase: 'paused', status: 'You took over' });
    await sleep(1200, my);
    set({ phase: 'done', status: undefined, reply: 'Your shopping list is in Notepad: milk, eggs, bread and coffee. I also sent the email to Priya.' });
    await sleep(900, my);
    emit({ event: 'speak', text: 'Your shopping list is in Notepad.' });
    await sleep(1500, my);
    set({ phase: 'error', reply: undefined, error: 'Claude Code is not signed in. Open Settings and pick a backend that is ready.' });
  }

  function cancelWaits(): void {
    if (confirmWait) confirmWait.resolve(false);
    if (resumeWait) resumeWait();
  }

  return {
    tour() {
      touring = true;
    },
    activate() {
      log.debug('mock activate');
    },
    deactivate() {
      if (['thinking', 'acting', 'confirm', 'paused'].includes(state.phase)) this.stop('panel hidden');
      overlay({ t: 'clear', what: 'all' });
      overlay({ t: 'pointerVisible', visible: false });
      pointerAt = null;
      set({}, true);
    },
    submit(text, source) {
      log.info('mock submit', { text, source });
      const my = ++run;
      cancelWaits();
      overlay({ t: 'clear', what: 'all' });
      const run1 = touring ? tourTask : task;
      touring = false;
      run1(text, my).catch((err) => {
        if (!(err instanceof Cancelled)) {
          log.error('mock task failed', err);
          set({ phase: 'error', error: String(err) });
        }
      });
    },
    speechStarted() {
      set({ phase: 'listening', partial: '' }, true);
    },
    speechPartial(text, _stableChars) {
      set({ phase: 'listening', partial: text });
    },
    speechDiscarded() {
      set({}, true);
    },
    stop(reason) {
      log.info('mock stop', reason);
      run++;
      cancelWaits();
      overlay({ t: 'clear', what: 'transient' });
      set({ phase: 'done', status: undefined, confirm: undefined, reply: 'Stopped. Nothing else will happen.' });
    },
    resolveConfirm(id, approved) {
      if (confirmWait && confirmWait.id === id) confirmWait.resolve(approved);
    },
    resume() {
      resumeWait?.();
    },
    applySettings(s) {
      settings = s;
      state = { ...state, backend: s.backend, tier: s.tier };
      emit({ event: 'state', state });
    },
    getState: () => state,
    on(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    async dispose() {
      run++;
      cancelWaits();
      listeners.clear();
    },
  };
}

export interface MockVoice extends VoiceEngine {
  /** Speak a canned utterance on the next listening session (used when the user clicks the mic). */
  scriptNext(): void;
}

export function createMockVoice(log: Logger): MockVoice {
  const listeners = new Set<(e: VoiceEvent) => void>();
  let listening = false;
  let prepared: Promise<void> | null = null;
  let levelTimer: NodeJS.Timeout | null = null;
  let scriptTimers: NodeJS.Timeout[] = [];
  let scripted = false;
  let speaking = false;
  let level = 0;
  const emit = (e: VoiceEvent) => listeners.forEach((l) => l(e));

  function runScript(): void {
    const words = ['open', 'notepad', 'and', 'type', 'a', 'shopping', 'list'];
    const t = (ms: number, f: () => void) => scriptTimers.push(setTimeout(f, ms));
    t(900, () => {
      speaking = true;
      emit({ event: 'speechStart' });
    });
    words.forEach((_, i) => t(1100 + i * 260, () => emit({ event: 'partial', text: words.slice(0, i + 1).join(' ') })));
    t(1100 + words.length * 260 + 500, () => {
      speaking = false;
      emit({ event: 'final', text: words.join(' '), ms: 180 });
    });
  }

  return {
    get listening() {
      return listening;
    },
    prepare() {
      if (!prepared) {
        prepared = new Promise<void>((resolve) => {
          let p = 0;
          const tick = setInterval(() => {
            p = Math.min(1, p + 0.12);
            emit({ event: 'loading', progress: p, label: 'Loading speech model' });
            if (p >= 1) {
              clearInterval(tick);
              emit({ event: 'ready' });
              resolve();
            }
          }, 140);
        });
      }
      return prepared;
    },
    async startListening() {
      await this.prepare();
      if (listening) return;
      listening = true;
      log.debug('mock voice listening');
      levelTimer = setInterval(() => {
        const target = speaking ? 0.35 + Math.random() * 0.6 : Math.random() * 0.08;
        level = level * 0.4 + target * 0.6;
        emit({ event: 'level', value: level });
      }, 50);
      if (scripted) {
        scripted = false;
        runScript();
      }
    },
    async stopListening() {
      listening = false;
      speaking = false;
      if (levelTimer) clearInterval(levelTimer);
      levelTimer = null;
      scriptTimers.forEach(clearTimeout);
      scriptTimers = [];
      emit({ event: 'level', value: 0 });
    },
    scriptNext() {
      scripted = true;
    },
    on(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    async dispose() {
      await this.stopListening();
      listeners.clear();
    },
  };
}
