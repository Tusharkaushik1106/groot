/**
 * Overlays: one transparent, click-through, non-activating, always-on-top window per
 * display, covering it fully. Every OverlayCmd is broadcast to every overlay; each
 * one maps physical virtual-screen px into its own display and draws what falls on it,
 * so Groot's pointer can glide across monitors.
 *
 * Windows are created hidden at startup (so the first command paints immediately),
 * shown on the first command, and hidden again once their scene has been empty for a
 * moment, so a full-screen topmost window is not left lying over the desktop.
 */
import { BrowserWindow, ipcMain, screen, type Display, type IpcMainEvent } from 'electron';
import { join } from 'node:path';
import { IPC, type Logger, type OverlayCmd } from '../../shared/types';
import { UI, type OverlayGeometry } from './channels';
import { forwardConsole } from './console';

export interface Overlays {
  send(cmd: OverlayCmd): void;
  /** Called after an overlay is shown so the bar can re-assert that it is on top. */
  onShown(cb: () => void): void;
  dispose(): void;
}

interface Entry {
  win: BrowserWindow;
  display: Display;
  geometry: OverlayGeometry;
  loaded: boolean;
  queue: OverlayCmd[];
  hideTimer: NodeJS.Timeout | null;
}

const HIDE_AFTER_EMPTY_MS = 1200;

export function createOverlays(opts: { log: Logger; protect: boolean; preloadDir: string; rendererDir: string }): Overlays {
  const { log } = opts;
  let entries: Entry[] = [];
  let shownCb: (() => void) | null = null;
  let disposed = false;

  function geometryOf(d: Display): OverlayGeometry {
    let phys = { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height };
    try {
      const r = screen.dipToScreenRect(null, d.bounds);
      phys = { x: r.x, y: r.y, w: r.width, h: r.height };
    } catch {
      phys = {
        x: Math.round(d.bounds.x * d.scaleFactor),
        y: Math.round(d.bounds.y * d.scaleFactor),
        w: Math.round(d.bounds.width * d.scaleFactor),
        h: Math.round(d.bounds.height * d.scaleFactor),
      };
    }
    return { phys, scale: d.scaleFactor };
  }

  function create(d: Display): Entry {
    const win = new BrowserWindow({
      x: d.bounds.x,
      y: d.bounds.y,
      width: d.bounds.width,
      height: d.bounds.height,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      hasShadow: false,
      enableLargerThanScreen: true,
      title: 'Groot overlay',
      webPreferences: {
        preload: join(opts.preloadDir, 'overlay.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        spellcheck: false,
      },
    });
    win.setIgnoreMouseEvents(true, { forward: false });
    win.setAlwaysOnTop(true, 'screen-saver');
    if (opts.protect) win.setContentProtection(true);
    win.setMenu(null);
    forwardConsole(win.webContents, log, 'overlay');
    const e: Entry = { win, display: d, geometry: geometryOf(d), loaded: false, queue: [], hideTimer: null };
    win.webContents.once('did-finish-load', () => {
      e.loaded = true;
      win.webContents.send(UI.overlayGeometry, e.geometry);
      for (const c of e.queue) win.webContents.send(IPC.overlayCmd, c);
      e.queue = [];
    });
    void win.loadFile(join(opts.rendererDir, 'overlay', 'index.html'));
    return e;
  }

  function build(): void {
    for (const e of entries) destroyEntry(e);
    entries = screen.getAllDisplays().map(create);
    log.info('overlays', entries.map((e) => ({ id: e.display.id, dip: e.display.bounds, ...e.geometry })));
  }

  function destroyEntry(e: Entry): void {
    if (e.hideTimer) clearTimeout(e.hideTimer);
    if (!e.win.isDestroyed()) e.win.destroy();
  }

  function showEntry(e: Entry): void {
    if (e.hideTimer) {
      clearTimeout(e.hideTimer);
      e.hideTimer = null;
    }
    if (e.win.isDestroyed() || e.win.isVisible()) return;
    // Re-apply bounds: Windows may have nudged them when the display changed.
    e.win.setBounds(e.display.bounds);
    e.win.showInactive();
    e.win.setAlwaysOnTop(true, 'screen-saver');
    shownCb?.();
  }

  const onEmpty = (ev: IpcMainEvent, empty: unknown) => {
    const e = entries.find((x) => !x.win.isDestroyed() && x.win.webContents.id === ev.sender.id);
    if (!e) return;
    if (!empty) return showEntry(e);
    if (e.hideTimer) clearTimeout(e.hideTimer);
    e.hideTimer = setTimeout(() => {
      e.hideTimer = null;
      if (!e.win.isDestroyed()) e.win.hide();
    }, HIDE_AFTER_EMPTY_MS);
  };
  ipcMain.on(UI.overlayEmpty, onEmpty);

  let rebuildTimer: NodeJS.Timeout | null = null;
  const rebuild = () => {
    if (disposed) return;
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(build, 300);
  };
  screen.on('display-added', rebuild);
  screen.on('display-removed', rebuild);
  screen.on('display-metrics-changed', rebuild);

  build();

  return {
    send(cmd) {
      if (disposed) return;
      const passive = cmd.t === 'clear' || (cmd.t === 'pointerVisible' && !cmd.visible);
      for (const e of entries) {
        if (e.win.isDestroyed()) continue;
        if (!passive) showEntry(e);
        if (e.loaded) e.win.webContents.send(IPC.overlayCmd, cmd);
        else e.queue.push(cmd);
      }
    },
    onShown(cb) {
      shownCb = cb;
    },
    dispose() {
      disposed = true;
      ipcMain.off(UI.overlayEmpty, onEmpty);
      screen.off('display-added', rebuild);
      screen.off('display-removed', rebuild);
      screen.off('display-metrics-changed', rebuild);
      if (rebuildTimer) clearTimeout(rebuildTimer);
      for (const e of entries) destroyEntry(e);
      entries = [];
    },
  };
}
