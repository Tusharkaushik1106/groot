/**
 * Hidden BrowserWindow that owns the microphone (Electron has no main-process mic API).
 * getUserMedia -> AudioWorklet -> 16 kHz Float32 frames -> MessagePort straight to the voice utility process.
 *
 * It lives in its own in-memory session partition so the media permission granted here is scoped
 * to this window only and never interferes with handlers other windows install on the default session.
 */
import { BrowserWindow, ipcMain, session, type IpcMainEvent, type MessagePortMain } from 'electron';
import { join } from 'node:path';
import type { Logger } from '../../shared/types';
import { CMD_CHANNEL, PORT_CHANNEL, STATUS_CHANNEL, type FromCapture, type ToCapture } from './protocol';

export const VOICE_PARTITION = 'groot-voice';

export class CaptureWindow {
  private win: BrowserWindow | null = null;
  private helloWaiters: Array<() => void> = [];
  private ready = false;
  private disposed = false;
  private readonly onStatusBound = (e: IpcMainEvent, s: FromCapture) => this.onStatus(e, s);

  constructor(
    private readonly distDir: string,
    private readonly onStatusMsg: (s: FromCapture) => void,
    /** Called whenever a (new) page is ready and needs an audio port. */
    private readonly needPort: () => void,
    private readonly log?: Logger,
  ) {
    ipcMain.on(STATUS_CHANNEL, this.onStatusBound);
  }

  /** Creates the window (once) and resolves when its page is ready. */
  async ensure(): Promise<void> {
    if (this.disposed) throw new Error('voice capture window disposed');
    if (!this.win || this.win.isDestroyed()) this.create();
    if (this.ready) return;
    await new Promise<void>((resolve) => this.helloWaiters.push(resolve));
  }

  private create(): void {
    this.ready = false;
    const ses = session.fromPartition(VOICE_PARTITION, { cache: false });
    const win = new BrowserWindow({
      show: false,
      width: 320,
      height: 120,
      skipTaskbar: true,
      focusable: false,
      paintWhenInitiallyHidden: false,
      title: 'Groot voice capture',
      webPreferences: {
        preload: join(this.distDir, 'preload', 'voice.js'),
        session: ses,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required',
        spellcheck: false,
        devTools: !!process.env.GROOT_VOICE_DEVTOOLS,
      },
    });
    this.win = win;
    const wcId = win.webContents.id;
    // Only this window's own page may use the microphone (audio only; never video/screen).
    ses.setPermissionRequestHandler((wc, permission, cb, details) => {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
      cb(wc.id === wcId && permission === 'media' && types.every((t) => t === 'audio'));
    });
    ses.setPermissionCheckHandler((wc, permission) => !!wc && wc.id === wcId && permission === 'media');
    win.webContents.on('render-process-gone', (_e, d) => {
      this.log?.warn('voice: capture window renderer gone, recreating', d);
      this.ready = false;
      if (!this.disposed && !win.isDestroyed()) win.destroy();
      if (!this.disposed) {
        this.create();
        this.onStatusMsg({ type: 'lost', reason: `capture renderer ${d.reason}` });
      }
    });
    win.on('closed', () => {
      if (this.win === win) this.win = null;
    });
    win.loadFile(join(this.distDir, 'renderer', 'voice', 'index.html')).catch((e: Error) => {
      this.log?.error('voice: could not load capture page', e.message);
    });
  }

  private onStatus(e: IpcMainEvent, s: FromCapture): void {
    if (!this.win || this.win.isDestroyed() || e.sender.id !== this.win.webContents.id) return;
    if (s.type === 'hello') {
      this.ready = true;
      this.needPort();
      const w = this.helloWaiters;
      this.helloWaiters = [];
      for (const r of w) r();
      return;
    }
    this.onStatusMsg(s);
  }

  sendPort(port: MessagePortMain): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.postMessage(PORT_CHANNEL, null, [port]);
  }

  send(cmd: ToCapture): void {
    if (this.win && !this.win.isDestroyed() && this.ready) this.win.webContents.send(CMD_CHANNEL, cmd);
  }

  dispose(): void {
    this.disposed = true;
    ipcMain.removeListener(STATUS_CHANNEL, this.onStatusBound);
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
    for (const r of this.helloWaiters) r();
    this.helloWaiters = [];
  }
}
