import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type OverlayCmd } from '../shared/types';
import { UI, type OverlayGeometry } from '../main/windows/channels';

const api = {
  onCmd(cb: (cmd: OverlayCmd) => void): void {
    ipcRenderer.on(IPC.overlayCmd, (_e: IpcRendererEvent, cmd: OverlayCmd) => cb(cmd));
  },
  onGeometry(cb: (g: OverlayGeometry) => void): void {
    ipcRenderer.on(UI.overlayGeometry, (_e: IpcRendererEvent, g: OverlayGeometry) => cb(g));
  },
  /** Tell main whether anything is drawn, so it can hide the window when the scene is empty. */
  setEmpty: (empty: boolean) => ipcRenderer.send(UI.overlayEmpty, empty),
};

export type OverlayApi = typeof api;
contextBridge.exposeInMainWorld('groot', api);
