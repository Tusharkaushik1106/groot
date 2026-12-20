/**
 * The orb window: Groot's whole resting presence is one small logo pinned to the top
 * centre of the screen.
 *
 * - A fixed-size, frameless, transparent, always-on-top window. The 74 px logo canvas
 *   sits at its top; the caption bubble and the one-line text input open below it.
 *   The window never resizes, so captions appear in the same frame they are rendered.
 * - Mouse events pass through everywhere except the artwork and a visible caption /
 *   input: the window ignores the mouse with forwarding on, and the renderer hit-tests
 *   forwarded moves and asks to become interactive while over a target.
 * - Focus: created focusable:false (WS_EX_NOACTIVATE) and shown with showInactive(), so
 *   showing it, clicking it or dragging it never takes keyboard focus from the user's
 *   app. Only the text input asks for focus; on submit / Esc / blur focus is handed
 *   back to the previous app before the agent acts.
 * - Position: horizontally centred on the work area of the display under the cursor,
 *   the logo ~10 px below its top edge. Dragging slides it along the top edge only; the
 *   x is remembered in settings.panelPosition (physical px). A saved position that is
 *   not top-pinned (e.g. the old bottom-right orb) is ignored.
 */
import { BrowserWindow, screen, type Rectangle } from 'electron';
import { join } from 'node:path';
import type { Logger } from '../../shared/types';
import type { SettingsStore } from '../settings';
import { UI, type OrbLayout } from './channels';
import { forwardConsole } from './console';

/** Logo canvas (manifest canvasPx, includes 9 px motion space per side) and window size, CSS px = DIP. Keep in sync with renderer/bar/style.css. */
export const CANVAS = 74;
const LOGO_TOP_GAP = 10; // logo box ~10 px below the work-area top
const MOTION_PAD = 9;
const WIN_W = 360;
const WIN_H = 330;
/** A saved position counts only if it is this close to the top of a work area. */
const TOP_PIN_TOLERANCE = 48;

export interface BarWindow {
  readonly win: BrowserWindow;
  /** Resolves when the renderer has painted its first frame. */
  readonly ready: Promise<void>;
  show(): void;
  hide(): void;
  isVisible(): boolean;
  send(channel: string, ...args: unknown[]): void;
  /** The text input needs keyboard focus: make the window focusable and activate it. */
  requestFocus(): void;
  /**
   * Give keyboard focus back to the app the user was in. `restore` activates a specific
   * window through the native helper when one is known; returns true on success.
   */
  releaseFocus(restore?: () => Promise<boolean>): Promise<void>;
  isFocused(): boolean;
  setInteractive(on: boolean): void;
  dragBy(dx: number, dy: number): void;
  dragEnd(): void;
  bringToFront(): void;
  destroy(): void;
}

export function createBarWindow(opts: {
  settings: SettingsStore;
  log: Logger;
  protect: boolean;
  preloadDir: string;
  rendererDir: string;
  onClose: () => void;
}): BarWindow {
  const { settings, log } = opts;
  const win = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    hasShadow: false,
    title: 'Groot',
    webPreferences: {
      preload: join(opts.preloadDir, 'bar.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true, { forward: true });
  if (opts.protect) win.setContentProtection(true);
  win.setMenu(null);
  forwardConsole(win.webContents, log, 'orb');
  win.on('close', (e) => {
    e.preventDefault();
    opts.onClose();
  });

  let interactive = false;
  let centerX: number | null = null; // logo centre x, DIP
  let dragAnchor: number | null = null;
  let layout: OrbLayout = { orbX: WIN_W / 2 };

  /**
   * Electron's setFocusable() on Windows also calls Focus(false), which runs
   * SetForegroundWindow() on the next visible window below ours in z-order. Right after
   * the user's own input to Groot that call is allowed, and with the orb topmost the
   * "next window" is some other always-on-top window, so it would hand focus to a
   * stranger. Dropping topmost for the flip puts the orb at the head of the normal band:
   * the next window is then the app the user is in, and the call is harmless.
   */
  function flipFocusable(focusable: boolean): void {
    if (win.isDestroyed() || win.isFocusable() === focusable) return;
    const visible = win.isVisible();
    if (visible) win.setAlwaysOnTop(false);
    win.setFocusable(focusable);
    win.setSkipTaskbar(true);
    if (visible) win.setAlwaysOnTop(true, 'screen-saver');
  }

  // Any loss of activation: become non-activating again so clicks on the orb never steal focus.
  win.on('blur', () => {
    flipFocusable(false);
    win.setIgnoreMouseEvents(!interactive, { forward: true });
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.alt && input.key === 'F4') {
      e.preventDefault();
      opts.onClose();
    }
  });

  const ready = new Promise<void>((resolve) => win.once('ready-to-show', () => resolve()));
  void win.loadFile(join(opts.rendererDir, 'bar', 'index.html'));
  win.webContents.on('did-finish-load', () => win.webContents.send(UI.barLayout, layout));

  function workAreaAt(x: number, y: number): Rectangle {
    return screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) }).workArea;
  }
  function defaultCenterX(): { x: number; wa: Rectangle } {
    const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    return { x: wa.x + wa.width / 2, wa };
  }
  function savedCenterX(): { x: number; wa: Rectangle } | null {
    const saved = settings.get().panelPosition;
    if (!saved) return null;
    try {
      const p = screen.screenToDipPoint(saved);
      for (const d of screen.getAllDisplays()) {
        const a = d.workArea;
        const onIt = p.x >= a.x && p.x <= a.x + a.width;
        // Only a top-pinned position is valid; anything else (the old bottom-right orb) is dropped.
        if (onIt && p.y >= a.y - 4 && p.y <= a.y + TOP_PIN_TOLERANCE) return { x: p.x, wa: a };
      }
    } catch (err) {
      log.warn('saved orb position unusable', String(err));
    }
    return null;
  }
  function place(cx: number, wa: Rectangle): void {
    const half = CANVAS / 2;
    cx = Math.max(wa.x + half, Math.min(wa.x + wa.width - half, cx));
    centerX = cx;
    const winX = Math.round(Math.max(wa.x, Math.min(wa.x + wa.width - WIN_W, cx - WIN_W / 2)));
    const winY = Math.round(wa.y + LOGO_TOP_GAP - MOTION_PAD);
    const orbX = Math.round(cx - winX);
    if (orbX !== layout.orbX) {
      layout = { orbX };
      win.webContents.send(UI.barLayout, layout);
    }
    win.setBounds({ x: winX, y: winY, width: WIN_W, height: WIN_H });
  }

  return {
    win,
    ready,
    show() {
      if (win.isDestroyed()) return;
      if (!win.isVisible()) {
        const s = savedCenterX();
        if (s) place(s.x, s.wa);
        else if (centerX != null) place(centerX, workAreaAt(centerX, win.getBounds().y + 20));
        else {
          const d = defaultCenterX();
          place(d.x, d.wa);
        }
        win.showInactive();
        log.debug('orb placed', { centerX, layout, bounds: win.getBounds() });
      }
      win.setAlwaysOnTop(true, 'screen-saver');
      win.moveTop();
    },
    hide() {
      if (win.isDestroyed()) return;
      win.hide();
      flipFocusable(false); // hidden: no side effects
    },
    isVisible: () => !win.isDestroyed() && win.isVisible(),
    send(channel, ...args) {
      if (!win.isDestroyed()) win.webContents.send(channel, ...args);
    },
    requestFocus() {
      if (win.isDestroyed() || !win.isVisible() || win.isFocused()) return;
      flipFocusable(true);
      win.setIgnoreMouseEvents(false);
      win.focus();
      win.webContents.focus();
      log.debug('orb took focus', { focused: win.isFocused() });
    },
    async releaseFocus(restore) {
      if (win.isDestroyed() || !win.isFocused()) return;
      let ok = false;
      if (restore) {
        try {
          ok = await restore();
        } catch (err) {
          log.warn('focus restore via helper failed', String(err));
        }
      }
      // With the helper's result ok, the user's app is already active. Without it, the
      // flip below does the hand-back itself: its internal deactivate activates the next
      // window under the (temporarily non-topmost) orb, which is the app the user was in.
      if (!ok) log.debug('focus hand-back: z-order fallback');
      flipFocusable(false);
      win.setIgnoreMouseEvents(!interactive, { forward: true });
    },
    isFocused: () => !win.isDestroyed() && win.isFocused(),
    setInteractive(on) {
      if (win.isDestroyed() || on === interactive) return;
      interactive = on;
      if (!win.isFocused()) win.setIgnoreMouseEvents(!on, { forward: true });
    },
    dragBy(dx) {
      if (win.isDestroyed() || !Number.isFinite(dx)) return;
      // Slide along the top edge only. Anchor to the real cursor rather than summing
      // renderer deltas (the renderer's screenX lags our moves, so sums drift).
      const cur = screen.getCursorScreenPoint();
      if (dragAnchor == null) dragAnchor = (centerX ?? defaultCenterX().x) - (cur.x - dx);
      place(cur.x + dragAnchor, workAreaAt(cur.x, cur.y));
    },
    dragEnd() {
      dragAnchor = null;
      if (win.isDestroyed() || centerX == null) return;
      try {
        const wa = workAreaAt(centerX, win.getBounds().y + 20);
        const phys = screen.dipToScreenPoint({ x: centerX, y: wa.y + LOGO_TOP_GAP });
        settings.set({ panelPosition: { x: Math.round(phys.x), y: Math.round(phys.y) } });
      } catch (err) {
        log.warn('could not save orb position', String(err));
      }
    },
    bringToFront() {
      if (win.isDestroyed() || !win.isVisible()) return;
      win.setAlwaysOnTop(true, 'screen-saver');
      win.moveTop();
    },
    destroy() {
      if (!win.isDestroyed()) {
        win.removeAllListeners('close');
        win.destroy();
      }
    },
  };
}
