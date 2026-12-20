/**
 * Groot main process: composition root.
 *
 * Wires settings, native helper, agent, the logo / overlay / settings / onboarding windows,
 * global hotkeys and the tray. Startup is ordered for first paint: the bar window is
 * created first (its renderer loads in parallel with everything else), the helper is
 * spawned right after, and overlays / tray / hotkeys are set up once the bar is shown.
 *
 * Env flags (dev):
 *   GROOT_MOCK=1          scripted fake agent (src/main/windows/mock.ts)
 *   GROOT_ONBOARDING=1    show the first-run setup guide even if already onboarded (also in mock mode)
 *   GROOT_NO_PROTECT=1    do not exclude Groot's windows from screen capture (for screenshots)
 *   GROOT_MOCK_AUTORUN=x  mock mode: submit request "x" shortly after startup ("a|b": several, 3 s apart; "tour": every orb state)
 *   GROOT_MOCK_SNAP=dir   mock mode: save a PNG of the orb window after each phase change
 *   GROOT_QUIT_AFTER=ms   quit through the normal path after ms (shutdown test; any mode)
 *   GROOT_USER_DATA=dir   use another userData folder (separate settings / logs for tests)
 */
import { app, globalShortcut, ipcMain, Menu, shell, type IpcMainEvent, type MenuItemConstructorOptions } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  IPC,
  type AgentController,
  type AgentEvent,
  type BackendAvailability,
  type BackendId,
  type BarState,
  type CreateBackend,
  type HelperClient,
  type HelperEvent,
  type Logger,
  type ModelBackend,
  type ModelChoice,
  type OverlayCmd,
  type Phase,
  type Settings,
} from '../shared/types';
import { createHelperClient } from './helper/client';
import { createBackend } from './backends/index';
import { createAgent } from './agent/index';
import { showOnboarding } from './windows/onboarding';
import { createSettingsStore, type SettingsStore } from './settings';
import { createLogger, type RootLogger } from './windows/logger';
import { createBarWindow, type BarWindow } from './windows/bar';
import { createOverlays, type Overlays } from './windows/overlay';
import { createSettingsWindow, type SettingsWindow } from './windows/settingsWindow';
import { createTray, permissionMenuItems, type Permission } from './windows/tray';
import { createMockAgent, type MockAgent } from './windows/mock';
import { STOP_HOTKEY, TYPE_HOTKEY, UI, type MotionSet } from './windows/channels';

const t0 = performance.now();
const MOCK = process.env.GROOT_MOCK === '1';
const PROTECT = process.env.GROOT_NO_PROTECT !== '1';
const RUNNING: ReadonlySet<Phase> = new Set<Phase>(['thinking', 'acting', 'confirm', 'paused']);

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Stand-in when the real agent cannot be created: every request shows why. */
function createUnavailableAgent(message: string, settings: Settings): AgentController {
  const listeners = new Set<(e: AgentEvent) => void>();
  let state: BarState = { phase: 'error', error: message, backend: settings.backend, tier: settings.tier, micOn: false };
  const emit = () => listeners.forEach((l) => l({ event: 'state', state }));
  const noop = () => {};
  return {
    activate: noop,
    deactivate: noop,
    submit(text) {
      state = { ...state, phase: 'error', request: text, error: message };
      emit();
    },
    speechStarted: noop,
    speechPartial: noop,
    speechDiscarded: noop,
    stop: noop,
    resolveConfirm: noop,
    resume: noop,
    applySettings(s) {
      state = { ...state, backend: s.backend, tier: s.tier };
      emit();
    },
    getState: () => state,
    on(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    dispose: async () => {},
  };
}

if (process.env.GROOT_USER_DATA) app.setPath('userData', process.env.GROOT_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('app.groot.desktop');
  app.on('window-all-closed', () => {
    /* tray app: stay alive */
  });
  app.whenReady().then(main, (err) => {
    console.error('Groot failed to start', err);
    app.exit(1);
  });
}

function main(): void {
  const userData = app.getPath('userData');
  const log: RootLogger = createLogger(join(userData, 'logs'), { console: !app.isPackaged });
  log.info(`Groot ${app.getVersion()} starting`, { mock: MOCK, protect: PROTECT, electron: process.versions.electron, userData });
  const store: SettingsStore = createSettingsStore(userData, log.child('settings'));

  const dist = __dirname;
  const preloadDir = join(dist, 'preload');
  const rendererDir = join(dist, 'renderer');
  const assetsDir = join(dist, 'assets');

  let quitting = false;
  let panelOpen = false;

  /* ---------------- windows (bar first: it is on the path to first paint) --------------- */
  const bar: BarWindow = createBarWindow({
    settings: store,
    log: log.child('bar'),
    protect: PROTECT,
    preloadDir,
    rendererDir,
    onClose: () => hidePanel('close'),
  });
  let overlays: Overlays | null = null;
  let tray: ReturnType<typeof createTray> | null = null;
  const settingsWin: SettingsWindow = createSettingsWindow({
    log: log.child('settings'),
    preloadDir,
    rendererDir,
    iconPath: join(assetsDir, 'icon.ico'),
  });

  /* ---------------- native helper ---------------- */
  let helper: HelperClient | null = null;
  let helperUp = false;
  let lastExternalFg: number | null = null;
  const helperExe = app.isPackaged ? join(process.resourcesPath, 'groot-helper.exe') : join(app.getAppPath(), 'build', 'groot-helper.exe');
  if (!MOCK || existsSync(helperExe)) {
    try {
      helper = createHelperClient({ exePath: helperExe, log: log.child('helper') });
    } catch (err) {
      log.error('helper client unavailable', errMsg(err));
    }
  }

  /* ---------------- backends (tracked so Quit can close every one) ---------------- */
  const backends = new Set<ModelBackend>();
  const trackedCreateBackend: CreateBackend = (id, opts) => {
    const b = createBackend(id, opts ?? { log: log.child(`backend:${id}`) });
    backends.add(b);
    return b;
  };

  /* ---------------- agent ---------------- */
  let agent: AgentController;
  if (MOCK) {
    agent = createMockAgent(store.get(), log.child('mock-agent'));
  } else if (!helper) {
    agent = createUnavailableAgent(
      'Groot cannot see or control the screen: the screen helper did not load. Build it with `npm run build:helper`, then restart Groot.',
      store.get(),
    );
  } else {
    try {
      agent = createAgent({ helper, createBackend: trackedCreateBackend, settings: store.get(), log: log.child('agent') });
    } catch (err) {
      log.error('agent unavailable', errMsg(err));
      agent = createUnavailableAgent(`Groot's agent did not start: ${errMsg(err)}`, store.get());
    }
  }

  /* ---------------- bar state composition ---------------- */
  let notice: string | null = null; // shell-level problem shown while the agent is idle
  let lastPhase: Phase = agent.getState().phase;
  let pointerHideTimer: NodeJS.Timeout | null = null;

  function composeBar(): BarState {
    const s = agent.getState();
    // Groot has no voice: never a microphone, never a voice-model download.
    const out: BarState = { ...s, micOn: false, voiceLoading: undefined };
    if (notice && (s.phase === 'idle' || s.phase === 'done')) {
      out.phase = 'error';
      out.error = notice;
    }
    return out;
  }
  function pushBar(): void {
    bar.send(IPC.barState, composeBar());
  }

  /* ---------------- stop: hotkey + double Esc ---------------- */
  // Electron's globalShortcut uses RegisterHotKey, which swallows the key: a global
  // Escape would take every Esc away from the focused app (including the agent's own
  // injected Esc presses). So: a dedicated global stop hotkey while a task runs, double
  // Esc when the bar has focus, and double Esc seen through the helper's non-swallowing
  // input hook when the helper reports key identity (optional `key` on userInput events).
  let hotkeysSuspended = false;
  let stopGrabbed = false;
  let lastEsc = 0;
  function setStopGrab(want: boolean): void {
    if (want && !stopGrabbed && !hotkeysSuspended) {
      try {
        stopGrabbed = globalShortcut.register(STOP_HOTKEY, () => stopTask('stop hotkey'));
        if (!stopGrabbed) log.warn(`stop hotkey ${STOP_HOTKEY} is taken by another app`);
      } catch (err) {
        log.warn('stop hotkey failed', errMsg(err));
      }
    } else if (!want && stopGrabbed) {
      globalShortcut.unregister(STOP_HOTKEY);
      stopGrabbed = false;
    }
  }
  function onEscPress(source: string): void {
    if (!RUNNING.has(agent.getState().phase)) return;
    const now = Date.now();
    if (now - lastEsc <= 1000) {
      lastEsc = 0;
      log.info(`Esc twice (${source}): stopping`);
      stopTask('esc twice');
    } else {
      lastEsc = now;
    }
  }

  /** Dev: GROOT_MOCK_SNAP=<dir> saves a PNG of the orb window shortly after every artwork change. */
  const snapDir = MOCK ? process.env.GROOT_MOCK_SNAP : undefined;
  let snapSeq = 0;
  function snap(label: string, delay = 300): void {
    if (!snapDir) return;
    const n = ++snapSeq;
    setTimeout(() => {
      if (bar.win.isDestroyed()) return;
      bar.win.webContents
        .capturePage()
        .then((img) => {
          mkdirSync(snapDir, { recursive: true });
          writeFileSync(join(snapDir, `${String(n).padStart(2, '0')}-${label}.png`), img.toPNG());
        })
        .catch((err) => log.warn('snap failed', errMsg(err)));
    }, delay);
  }

  /** One-click permission switch from the tray / right-click menu. Applies at once (store -> agent.applySettings). */
  function setPermission(p: Permission): void {
    if (store.get().review !== p) store.set({ review: p });
  }

  /** Removes every overlay drawing (pointer, ripples, highlights, annotations). */
  function clearDrawings(why: string): void {
    log.debug(`overlay cleared (${why})`);
    overlays?.send({ t: 'clear', what: 'all' });
    overlays?.send({ t: 'pointerVisible', visible: false });
  }
  /** Stop the task and take its drawings with it. */
  function stopTask(reason: string): void {
    agent.stop(reason);
    clearDrawings(reason);
  }
  /**
   * Overlay commands pass through here. With settings.showActions off (the default) the
   * pointer, click ripples and element highlights are dropped whatever the agent sends;
   * only annotations the user asked for ("show me…") get through.
   */
  function forwardOverlay(cmd: OverlayCmd): void {
    if (!store.get().showActions) {
      if (cmd.t === 'pointer' || cmd.t === 'click' || cmd.t === 'highlight') return;
      if (cmd.t === 'pointerVisible' && cmd.visible) return;
    }
    if (cmd.t === 'annotate') log.debug('overlay annotate', { id: cmd.id, shapes: cmd.shapes.length });
    overlays?.send(cmd);
  }

  function onPhase(phase: Phase, prev: Phase): void {
    const running = RUNNING.has(phase);
    // A new request starting (leaving idle/done/error) wipes whatever the last one drew.
    const quiet = (p: Phase) => p === 'idle' || p === 'done' || p === 'error';
    if (quiet(prev) && !quiet(phase)) clearDrawings(`new request (${phase})`);
    setStopGrab(running);
    if (pointerHideTimer) clearTimeout(pointerHideTimer);
    pointerHideTimer = null;
    if (!running && phase !== 'listening') {
      // Leave Groot's pointer on screen briefly after a task so the last move reads, then hide it.
      pointerHideTimer = setTimeout(() => overlays?.send({ t: 'pointerVisible', visible: false }), 1500);
    }
  }

  agent.on((e) => {
    if (e.event === 'state') {
      const phase = e.state.phase;
      if (phase !== 'idle') notice = null;
      if (phase !== lastPhase) {
        log.debug(`phase ${lastPhase} -> ${phase}`, phase === 'done' || phase === 'error' ? { latencyMs: e.state.lastLatencyMs, step: e.state.step } : undefined);
        onPhase(phase, lastPhase);
        lastPhase = phase;
      }
      pushBar();
    } else if (e.event === 'overlay') {
      forwardOverlay(e.cmd);
    }
    // 'speak' and 'hints' are ignored: Groot has no voice (it never speaks or listens).
  });

  /* ---------------- helper events ---------------- */
  const ownHwnds = new Set<number>();
  const noteOwn = (buf: Buffer) => {
    try {
      ownHwnds.add(buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0));
    } catch {
      /* ignore */
    }
  };
  noteOwn(bar.win.getNativeWindowHandle());
  helper?.on((e: HelperEvent) => {
    if (e.event === 'foreground') {
      const w = e.window;
      if (w && w.pid !== process.pid && !ownHwnds.has(w.hwnd)) lastExternalFg = w.hwnd;
    } else if (e.event === 'userInput') {
      if (e.kind === 'key' && (e as { key?: string }).key === 'esc') onEscPress('helper');
    } else if (e.event === 'exit') {
      helperUp = false;
      (quitting ? log.info : log.warn)('helper exited', e.code);
    }
  });
  /** Remember which app the user is in (cheap snapshot: no image, no tree), so focus can go back to it. */
  async function noteForeground(maxMs: number): Promise<void> {
    if (!helper || !helperUp) return;
    try {
      const snap = await withTimeout(helper.snapshot({ image: false, tree: false }), maxMs, 'foreground snapshot');
      const w = snap.foreground;
      if (w && w.pid !== process.pid && !ownHwnds.has(w.hwnd)) lastExternalFg = w.hwnd;
      log.debug('foreground noted', { hwnd: w?.hwnd, process: w?.process, kept: lastExternalFg });
    } catch (err) {
      log.debug('foreground snapshot failed', errMsg(err));
    }
  }
  async function restoreForeground(): Promise<boolean> {
    if (!helper || !helperUp || !lastExternalFg) {
      log.debug('focus hand-back: no helper target, using fallback', { helperUp, lastExternalFg });
      return false;
    }
    const r = await withTimeout(helper.act([{ t: 'focusWindow', hwnd: lastExternalFg }]), 600, 'focusWindow');
    log.debug('focus hand-back via helper', { hwnd: lastExternalFg, ok: r[0]?.ok, detail: r[0]?.detail ?? r[0]?.error });
    return !!r[0]?.ok;
  }

  /* ---------------- motion artwork (assets/motion, read once, served to the orb) ---------------- */
  let motion: MotionSet | null = null;
  function loadMotion(): MotionSet {
    if (motion) return motion;
    const dir = join(assetsDir, 'motion');
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as MotionSet['manifest'];
    const svgs: Record<string, string> = {};
    for (const [name, st] of Object.entries(manifest.states)) svgs[name] = readFileSync(join(dir, st.file), 'utf8');
    motion = { manifest, svgs, bloom: readFileSync(join(dir, manifest.static), 'utf8') };
    return motion;
  }
  function motionMs(state: string): number {
    try {
      return loadMotion().manifest.states[state]?.durationMs ?? 250;
    } catch {
      return 250;
    }
  }

  /* ---------------- panel show / hide ---------------- */
  let hideTimer: NodeJS.Timeout | null = null;
  function showPanel(why: string): void {
    if (quitting) return;
    const wasOpen = panelOpen && bar.isVisible();
    panelOpen = true;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    bar.show();
    pushBar();
    if (wasOpen) return;
    bar.send(UI.barPlay, 'appear');
    log.debug(`panel shown (${why})`);
    void noteForeground(500);
    agent.activate();
  }
  function hidePanel(why: string): void {
    if (!panelOpen && !bar.isVisible()) return;
    panelOpen = false;
    log.debug(`panel hidden (${why})`);
    // Play the "disappear" one-shot, then hide the window (its manifest next is "hidden").
    bar.send(UI.barPlay, 'disappear');
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (!panelOpen) bar.hide();
    }, motionMs('disappear') + 20);
    notice = null;
    agent.deactivate();
    clearDrawings('hidden');
  }
  /** The toggle hotkey: show Groot with the text field open and focused; pressed again, hide. */
  function togglePanel(): void {
    if (panelOpen && bar.isVisible()) hidePanel('toggle');
    else openTyper();
  }
  /** A click on the logo while a task runs: stop it (resume a paused one). Otherwise the renderer toggles the text field itself. */
  function orbClick(): void {
    const phase = agent.getState().phase;
    if (phase === 'paused') agent.resume();
    else if (RUNNING.has(phase)) stopTask('orb click');
    else openTyper();
  }
  function openTyper(): void {
    showPanel('type');
    bar.send(UI.barOpenTyper);
  }

  /* ---------------- first-run setup guide (src/main/windows/onboarding.ts, owned by the onboarding author) ---------------- */
  let onboardingOpen: Promise<unknown> | null = null;
  function runOnboarding(why: string): Promise<unknown> {
    if (onboardingOpen) return onboardingOpen;
    log.info(`setup guide opened (${why})`);
    onboardingOpen = showOnboarding({
      getSettings: () => store.get(),
      // Same path as the settings window: validate, save, notify the agent and every window.
      update: (patch) => {
        store.set(patch);
      },
      submit: (text) => {
        if (typeof text !== 'string' || !text.trim()) return;
        showPanel('setup guide');
        agent.submit(text.trim().slice(0, 4000), 'typed');
      },
      log: log.child('onboarding'),
    })
      .then((result) => {
        log.info(`setup guide ${result}`);
        if (result === 'finished' && !store.get().onboarded) store.set({ onboarded: true });
      })
      .catch((err) => log.error('setup guide failed', errMsg(err)))
      .finally(() => {
        onboardingOpen = null;
      });
    return onboardingOpen;
  }
  function orbMenu(): void {
    const phase = agent.getState().phase;
    const running = RUNNING.has(phase);
    const items: MenuItemConstructorOptions[] = [
      { label: 'Type a request', accelerator: TYPE_HOTKEY, click: openTyper },
    ];
    if (phase === 'paused') items.push({ label: 'Resume', click: () => agent.resume() });
    items.push(
      { label: 'Stop', enabled: running, accelerator: STOP_HOTKEY, click: () => stopTask('menu') },
      { label: 'Clear drawings', click: () => clearDrawings('menu') },
      { type: 'separator' },
      ...permissionMenuItems(store.get().review, setPermission),
      { type: 'separator' },
      { label: 'Settings', click: () => settingsWin.open() },
      { label: 'Setup guide…', click: () => void runOnboarding('menu') },
      { label: 'Hide', accelerator: store.get().hotkeys.toggle, click: () => hidePanel('menu') },
      { label: 'Quit Groot', click: () => app.quit() },
    );
    Menu.buildFromTemplate(items).popup({ window: bar.win });
  }

  /* ---------------- hotkeys ---------------- */
  const registered: string[] = [];
  function tryRegister(acc: string, fn: () => void): boolean {
    try {
      const ok = globalShortcut.register(acc, fn);
      if (ok) registered.push(acc);
      else log.warn(`hotkey ${acc} is taken by another app`);
      return ok;
    } catch (err) {
      log.warn(`hotkey ${acc} is not valid`, errMsg(err));
      return false;
    }
  }
  function unregisterHotkeys(): void {
    for (const acc of registered.splice(0)) globalShortcut.unregister(acc);
  }
  function registerHotkeys(): void {
    unregisterHotkeys();
    if (hotkeysSuspended) return;
    const hk = store.get().hotkeys;
    tryRegister(hk.toggle, togglePanel);
    if (hk.toggle !== TYPE_HOTKEY && hk.pushToTalk !== TYPE_HOTKEY) tryRegister(TYPE_HOTKEY, openTyper);
    // hotkeys.pushToTalk is ignored: Groot has no voice.
  }
  function testHotkey(acc: unknown): { ok: boolean; reason?: string } {
    if (typeof acc !== 'string' || !acc.trim()) return { ok: false, reason: 'Press a key combination.' };
    if (acc === STOP_HOTKEY) return { ok: false, reason: `${STOP_HOTKEY.replace(/\+/g, ' + ')} is Groot's stop shortcut.` };
    if (acc === TYPE_HOTKEY) return { ok: false, reason: `${TYPE_HOTKEY.replace(/\+/g, ' + ')} is Groot's typing shortcut.` };
    if (registered.includes(acc)) return { ok: true };
    try {
      const ok = globalShortcut.register(acc, () => {});
      if (ok) globalShortcut.unregister(acc);
      return ok ? { ok: true } : { ok: false, reason: 'Another app already uses this combination.' };
    } catch {
      return { ok: false, reason: 'Windows cannot use this combination as a shortcut.' };
    }
  }

  /* ---------------- settings changes ---------------- */
  store.on((next, prev) => {
    const onlyUi = (Object.keys(next) as (keyof Settings)[]).every(
      (k) => k === 'panelPosition' || k === 'onboarded' || JSON.stringify(next[k]) === JSON.stringify(prev[k]),
    );
    if (!onlyUi) {
      try {
        agent.applySettings(next);
      } catch (err) {
        log.error('agent.applySettings failed', errMsg(err));
      }
    }
    bar.send(IPC.settingsChanged, next);
    settingsWin.send(IPC.settingsChanged, next);
    if (JSON.stringify(next.hotkeys) !== JSON.stringify(prev.hotkeys)) registerHotkeys();
    if (next.review !== prev.review) {
      log.info('permission changed', { review: next.review });
      tray?.refresh();
    }
    if (prev.showActions && !next.showActions) {
      overlays?.send({ t: 'clear', what: 'transient' });
      overlays?.send({ t: 'pointerVisible', visible: false });
    }
    if (next.launchAtLogin !== prev.launchAtLogin) {
      try {
        app.setLoginItemSettings({ openAtLogin: next.launchAtLogin, args: app.isPackaged ? [] : [app.getAppPath()] });
      } catch (err) {
        log.warn('setLoginItemSettings failed', errMsg(err));
      }
    }
    pushBar();
  });

  /* ---------------- backend status for Settings ---------------- */
  const statusBackends = new Map<BackendId, ModelBackend>();
  function statusBackend(id: BackendId): ModelBackend {
    let b = statusBackends.get(id);
    if (!b) {
      b = createBackend(id, { log: log.child(`status:${id}`) });
      statusBackends.set(id, b);
    }
    return b;
  }
  async function backendStatus(id: BackendId): Promise<BackendAvailability> {
    if (MOCK) {
      await new Promise((r) => setTimeout(r, 250));
      return id === 'claude'
        ? { ok: true, version: '2.1.334 (mock)', auth: 'subscription' }
        : { ok: false, version: '0.177.1 (mock)', reason: 'Codex is installed but not signed in. Open a terminal, run `codex login`, then check again.' };
    }
    try {
      return await withTimeout(statusBackend(id).available(), 10000, 'availability check');
    } catch (err) {
      return { ok: false, reason: `Could not check ${id === 'claude' ? 'Claude' : 'Codex'}: ${errMsg(err)}` };
    }
  }
  async function backendModels(id: BackendId): Promise<ModelChoice[]> {
    if (MOCK) {
      return id === 'claude'
        ? [
            { id: 'haiku', label: 'Haiku', tier: 'fastest' },
            { id: 'sonnet', label: 'Sonnet', tier: 'balanced' },
            { id: 'opus', label: 'Opus', tier: 'smartest' },
          ]
        : [
            { id: 'mini', label: 'Mini (mock)', tier: 'fastest' },
            { id: 'full', label: 'Full (mock)', tier: 'smartest' },
          ];
    }
    try {
      return await withTimeout(statusBackend(id).models(), 10000, 'model list');
    } catch (err) {
      log.warn(`models(${id}) failed`, errMsg(err));
      return [];
    }
  }

  /* ---------------- IPC ---------------- */
  const isId = (v: unknown): v is BackendId => v === 'claude' || v === 'codex';
  const on = (ch: string, fn: (e: IpcMainEvent, ...a: unknown[]) => void) => ipcMain.on(ch, fn);
  on(IPC.barSubmit, (_e, text) => {
    if (typeof text !== 'string' || !text.trim()) return;
    notice = null;
    const t = text.trim().slice(0, 4000);
    // Hand keyboard focus back to the user's app first, so the agent acts there, not in Groot.
    bar
      .releaseFocus(restoreForeground)
      .catch((err) => log.warn('releaseFocus failed', errMsg(err)))
      .finally(() => agent.submit(t, 'typed'));
  });
  on(IPC.barStop, () => stopTask('stop button'));
  on(IPC.barConfirm, (_e, id, approved) => {
    if (typeof id === 'string') agent.resolveConfirm(id, approved === true);
  });
  on(IPC.barResume, () => agent.resume());
  on(IPC.barToggleMic, () => openTyper()); // no microphone: the old mic action opens the text field
  on(IPC.barHide, () => hidePanel('hide'));
  on(IPC.barOpenSettings, () => settingsWin.open());
  on(UI.barOrbClick, () => orbClick());
  on(UI.barMenu, () => orbMenu());
  on(UI.barInteractive, (_e, v) => bar.setInteractive(v === true));
  on(IPC.barDragBy, (_e, dx, dy) => {
    if (typeof dx === 'number' && typeof dy === 'number') bar.dragBy(dx, dy);
  });
  on(IPC.barDragEnd, () => bar.dragEnd());
  on(UI.barRequestFocus, () => {
    if (bar.isFocused()) return;
    // Record the user's app before taking focus (bounded wait; the click keeps our right to activate).
    void noteForeground(120).finally(() => bar.requestFocus());
  });
  on(UI.barReleaseFocus, () => void bar.releaseFocus(restoreForeground));
  on(UI.barEscape, () => onEscPress('bar'));
  on(UI.barDismiss, () => {
    notice = null;
    pushBar();
  });
  on(UI.settingsCapture, (_e, capturing) => {
    hotkeysSuspended = capturing === true;
    if (hotkeysSuspended) {
      unregisterHotkeys();
      setStopGrab(false);
    } else {
      registerHotkeys();
      setStopGrab(RUNNING.has(agent.getState().phase));
    }
  });
  on(UI.settingsOpenLogs, () => void shell.openPath(join(userData, 'logs')));
  ipcMain.handle(UI.barGetState, () => composeBar());
  ipcMain.handle(UI.barGetSettings, () => store.get());
  ipcMain.handle(UI.barMotion, () => {
    try {
      return loadMotion();
    } catch (err) {
      log.error('motion artwork missing', errMsg(err));
      return null;
    }
  });
  on(UI.barVisual, (_e, name) => {
    if (typeof name === 'string') snap(name.replace(/[^a-z-]/gi, ''));
  });
  ipcMain.handle(IPC.settingsGet, () => store.get());
  ipcMain.handle(IPC.settingsSet, (_e, patch) => store.set(patch && typeof patch === 'object' ? (patch as Partial<Settings>) : {}));
  ipcMain.handle(IPC.backendStatus, (_e, id) => (isId(id) ? backendStatus(id) : { ok: false, reason: 'Unknown backend.' }));
  ipcMain.handle(IPC.backendModels, (_e, id) => (isId(id) ? backendModels(id) : []));
  ipcMain.handle(IPC.appInfo, () => ({ version: app.getVersion(), mock: MOCK, logFile: log.file, settingsFile: store.file }));
  ipcMain.handle(UI.settingsTestHotkey, (_e, acc) => testHotkey(acc));
  ipcMain.handle(UI.settingsClearRecipes, async () => {
    // The agent module exposes this as an optional extra; its final name may change.
    const a = agent as AgentController & { clearRecipes?: () => unknown };
    if (typeof a.clearRecipes !== 'function') {
      return { ok: false, reason: MOCK ? 'Mock mode has no remembered tasks.' : 'This version of the agent cannot forget tasks yet.' };
    }
    try {
      await a.clearRecipes();
      log.info('recipes cleared');
      return { ok: true };
    } catch (err) {
      log.warn('clearRecipes failed', errMsg(err));
      return { ok: false, reason: errMsg(err) };
    }
  });

  /* ---------------- startup ---------------- */
  if (helper) {
    helper
      .start()
      .then(() => {
        helperUp = true;
        log.info(`helper up at ${Math.round(performance.now() - t0)} ms`);
      })
      .catch((err) => {
        log.error('helper failed to start', errMsg(err));
        if (!MOCK) {
          notice = `The screen helper did not start (${errMsg(err)}). Run \`npm run build:helper\`, then restart Groot.`;
          pushBar();
        }
      });
  }

  // First run (or GROOT_ONBOARDING=1): the setup guide comes before the logo. Mock mode skips it unless asked.
  const wantOnboarding = process.env.GROOT_ONBOARDING === '1' || (!MOCK && !store.get().onboarded);

  bar.ready.then(async () => {
    // Off the first-paint path: overlays (one renderer per display), tray, hotkeys.
    setTimeout(() => {
      if (quitting) return;
      overlays = createOverlays({ log: log.child('overlay'), protect: PROTECT, preloadDir, rendererDir });
      overlays.onShown(() => bar.bringToFront());
      tray = createTray(join(assetsDir, 'tray.ico'), {
        toggle: togglePanel,
        show: () => showPanel('tray'),
        type: openTyper,
        stop: () => stopTask('tray'),
        clear: () => clearDrawings('tray'),
        settings: () => settingsWin.open(),
        guide: () => void runOnboarding('tray'),
        quit: () => app.quit(),
        review: () => store.get().review,
        setPermission,
      });
      registerHotkeys();
      log.info(`ready ${Math.round(performance.now() - t0)} ms after main start`, { hotkeys: registered });
      if (MOCK && process.env.GROOT_MOCK_OPEN_SETTINGS === '1') settingsWin.open();
      const autorun = process.env.GROOT_MOCK_AUTORUN;
      if (MOCK && autorun === 'tour') {
        // Every logo state in ~12 s: thinking, acting/typing, approval, pause, answer, error, disappear.
        setTimeout(() => {
          (agent as MockAgent).tour();
          agent.submit('open notepad and type a shopping list', 'typed');
        }, 600);
        setTimeout(() => hidePanel('tour end'), 14600);
      }
      else if (MOCK && autorun) {
        // "a|b|c": several requests, 3 s apart (e.g. to check that a new request clears old drawings)
        autorun.split('|').forEach((req, i) => setTimeout(() => agent.submit(req.trim(), 'typed'), 600 + i * 3000));
      }
      const quitAfter = Number(process.env.GROOT_QUIT_AFTER ?? process.env.GROOT_MOCK_QUIT_AFTER);
      if (quitAfter > 0) setTimeout(() => app.quit(), quitAfter);
    }, 0);
    if (wantOnboarding) await runOnboarding('first run');
    if (quitting) return;
    showPanel('startup');
    log.info(`orb shown ${Math.round(performance.now() - t0)} ms after main start`);
  });

  app.on('second-instance', () => showPanel('second instance'));

  /* ---------------- quit: dispose everything so no child process is left ---------------- */
  let disposed = false;
  app.on('before-quit', (e) => {
    if (disposed) return;
    e.preventDefault();
    if (quitting) return;
    quitting = true;
    log.info('quitting');
    void shutdown().finally(() => {
      disposed = true;
      app.exit(0);
    });
  });
  async function shutdown(): Promise<void> {
    globalShortcut.unregisterAll();
    clearDrawings('quit');
    tray?.destroy();
    tray = null;
    const jobs: Promise<unknown>[] = [agent.dispose()];
    for (const b of backends) jobs.push(b.close());
    for (const b of statusBackends.values()) jobs.push(b.close());
    try {
      await withTimeout(Promise.allSettled(jobs), 3000, 'dispose');
    } catch (err) {
      log.warn('dispose incomplete', errMsg(err));
    }
    // The helper last: the agent may still be using it while it winds down.
    if (helper) await withTimeout(helper.dispose(), 2000, 'helper dispose').catch((err) => log.warn('helper dispose', errMsg(err)));
    overlays?.dispose();
    settingsWin.destroy();
    bar.destroy();
    log.info('bye');
    await log.close();
  }
}
