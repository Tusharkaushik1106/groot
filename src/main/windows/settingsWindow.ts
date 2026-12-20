import { BrowserWindow, nativeImage } from 'electron';
import { join } from 'node:path';
import type { Logger } from '../../shared/types';
import { forwardConsole } from './console';

export interface SettingsWindow {
  open(): void;
  send(channel: string, ...args: unknown[]): void;
  destroy(): void;
}

/** Normal framed window with a dark custom title area (native caption buttons via titleBarOverlay). Created on demand. */
export function createSettingsWindow(opts: { log: Logger; preloadDir: string; rendererDir: string; iconPath: string }): SettingsWindow {
  let win: BrowserWindow | null = null;

  function open(): void {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return;
    }
    const icon = nativeImage.createFromPath(opts.iconPath);
    win = new BrowserWindow({
      width: 760,
      height: 820,
      minWidth: 560,
      minHeight: 480,
      show: false,
      title: 'Groot settings',
      backgroundColor: '#1D2122',
      icon: icon.isEmpty() ? undefined : icon,
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#1D2122', symbolColor: '#ECE9E1', height: 40 },
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(opts.preloadDir, 'settings.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: true,
      },
    });
    win.setMenu(null);
    forwardConsole(win.webContents, opts.log, 'settings');
    win.once('ready-to-show', () => win?.show());
    win.on('closed', () => {
      win = null;
    });
    void win.loadFile(join(opts.rendererDir, 'settings', 'index.html'));
    opts.log.info('settings window opened');
  }

  return {
    open,
    send(channel, ...args) {
      if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
    },
    destroy() {
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
    },
  };
}
