/**
 * First-run onboarding window: welcome, connect Claude or Codex, permissions, how to use, first request.
 *
 * Self-contained: owns its BrowserWindow, its `onb:*` IPC handlers (registered while the window is open) and
 * CLI detection (./cliStatus). Paths are resolved next to the bundled main.js (dist/).
 *
 * Dev: GROOT_ONB_SNAP=<dir> steps through every screen and saves step-<n>.png with webContents.capturePage(),
 * then closes the window (resolves 'closed', onboarded stays false). GROOT_ONB_FAKE: see cliStatus.ts.
 */
import { BrowserWindow, ipcMain, nativeImage, shell, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BackendId, Logger, Settings } from '../../shared/types';
import { ONB, type CliStatusMap, type OnbInit, type OnbPatch } from '../../renderer/onboarding/channels';
import { checkAll, openSignInTerminal } from './cliStatus';
import { forwardConsole } from './console';

const INSTALL_URL: Record<BackendId, string> = {
  claude: 'https://claude.com/claude-code',
  codex: 'https://github.com/openai/codex',
};

const STEPS = 5;

let current: { win: BrowserWindow; done: Promise<'finished' | 'closed'> } | null = null;

export function showOnboarding(deps: {
  getSettings(): Settings;
  update(patch: Partial<Settings>): void; // persists and applies
  submit?(text: string): void; // sends a typed request to the agent
  log?: Logger;
}): Promise<'finished' | 'closed'> {
  if (current && !current.win.isDestroyed()) {
    if (current.win.isMinimized()) current.win.restore();
    current.win.show();
    current.win.focus();
    return current.done;
  }
  const log = deps.log;
  const dist = __dirname;
  const snapDir = process.env.GROOT_ONB_SNAP || '';

  const icon = nativeImage.createFromPath(join(dist, 'assets', 'icon.ico'));
  const win = new BrowserWindow({
    width: 760,
    height: 540,
    minWidth: 640,
    minHeight: 500,
    show: false,
    center: true,
    maximizable: false,
    fullscreenable: false,
    title: 'Welcome to Groot',
    backgroundColor: '#1D2122',
    icon: icon.isEmpty() ? undefined : icon,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#1D2122', symbolColor: '#ECE9E1', height: 40 },
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(dist, 'preload', 'onboarding.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.setMenu(null);
  if (log) forwardConsole(win.webContents, log, 'onboarding');

  // Only our own page; nothing navigates this window or opens another one.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  let finished = false;
  let checking: Promise<CliStatusMap> | null = null;
  const status = (): Promise<CliStatusMap> => {
    if (!checking) {
      checking = checkAll({ log }).finally(() => {
        checking = null;
      });
    }
    return checking;
  };

  const fromUs = (e: IpcMainInvokeEvent | IpcMainEvent) => !win.isDestroyed() && e.sender === win.webContents;
  const isId = (v: unknown): v is BackendId => v === 'claude' || v === 'codex';

  ipcMain.handle(ONB.init, (e): OnbInit | null =>
    fromUs(e) ? { settings: deps.getSettings(), canTry: typeof deps.submit === 'function', snap: !!snapDir } : null,
  );
  ipcMain.handle(ONB.status, (e) => (fromUs(e) ? status() : null));
  ipcMain.handle(ONB.signIn, (e, id: unknown) => (fromUs(e) && isId(id) ? openSignInTerminal(id, log) : { ok: false }));
  ipcMain.handle(ONB.set, (e, patch: OnbPatch) => {
    if (!fromUs(e) || !patch || typeof patch !== 'object') return deps.getSettings();
    const clean: Partial<Settings> = {};
    if (isId(patch.backend)) clean.backend = patch.backend;
    if (patch.review === 'risky' || patch.review === 'never') clean.review = patch.review;
    if (Object.keys(clean).length) deps.update(clean);
    return deps.getSettings();
  });
  ipcMain.handle(ONB.tryIt, (e, text: unknown) => {
    if (!fromUs(e)) return { ok: false };
    const t = typeof text === 'string' ? text.trim().slice(0, 2000) : '';
    if (!t) return { ok: false, reason: 'Type a request first.' };
    if (!deps.submit) return { ok: false, reason: 'Groot is still starting. Try again from the logo in a moment.' };
    try {
      deps.submit(t);
      log?.info('onboarding: first request sent');
      return { ok: true };
    } catch (err) {
      log?.warn('onboarding: submit failed', err instanceof Error ? err.message : String(err));
      return { ok: false, reason: 'That did not go through. Try again from the logo.' };
    }
  });
  const onOpenInstall = (e: IpcMainEvent, id: unknown) => {
    if (fromUs(e) && isId(id)) void shell.openExternal(INSTALL_URL[id]);
  };
  const onFinish = (e: IpcMainEvent) => {
    if (!fromUs(e) || finished) return;
    finished = true;
    deps.update({ onboarded: true });
    log?.info('onboarding: finished');
    win.close();
  };
  ipcMain.on(ONB.openInstall, onOpenInstall);
  ipcMain.on(ONB.finish, onFinish);

  win.on('focus', () => {
    if (!win.isDestroyed()) win.webContents.send(ONB.focused);
  });

  const done = new Promise<'finished' | 'closed'>((resolve) => {
    win.on('closed', () => {
      for (const ch of [ONB.init, ONB.status, ONB.signIn, ONB.set, ONB.tryIt]) ipcMain.removeHandler(ch);
      ipcMain.off(ONB.openInstall, onOpenInstall);
      ipcMain.off(ONB.finish, onFinish);
      current = null;
      if (!finished) log?.info('onboarding: closed before finishing');
      resolve(finished ? 'finished' : 'closed');
    });
  });
  current = { win, done };

  win.once('ready-to-show', () => {
    if (snapDir) {
      // Dev snapshots: show without taking focus from the user's apps.
      win.showInactive();
      void snapAll(win, snapDir, log);
    } else {
      win.show();
      win.focus();
    }
  });
  void win.loadFile(join(dist, 'renderer', 'onboarding', 'index.html'));
  log?.info('onboarding window opened');
  return done;
}

/** Dev: show each step, wait until the renderer says it is painted (and the CLI check settled), save a PNG. */
async function snapAll(win: BrowserWindow, dir: string, log?: Logger): Promise<void> {
  try {
    mkdirSync(dir, { recursive: true });
    for (let step = 0; step < STEPS; step++) {
      if (win.isDestroyed()) return;
      const ready = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          ipcMain.off(ONB.snapReady, h);
          resolve();
        }, 15000);
        const h = (e: IpcMainEvent, n: unknown) => {
          if (e.sender === win.webContents && n === step) {
            clearTimeout(timer);
            ipcMain.off(ONB.snapReady, h);
            resolve();
          }
        };
        ipcMain.on(ONB.snapReady, h);
      });
      win.webContents.send(ONB.snapGoto, step);
      await ready;
      await new Promise((r) => setTimeout(r, 300));
      if (win.isDestroyed()) return;
      const img = await win.webContents.capturePage();
      const file = join(dir, `step-${step + 1}.png`);
      writeFileSync(file, img.toPNG());
      log?.info(`onboarding snapshot ${file}`);
    }
  } catch (err) {
    log?.error('onboarding snapshots failed', err instanceof Error ? err.message : String(err));
  } finally {
    if (!win.isDestroyed()) win.close();
  }
}
