import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type BarState, type Settings } from '../shared/types';
import { UI, type MotionSet, type OrbLayout } from '../main/windows/channels';

function listen<T extends unknown[]>(channel: string, cb: (...args: T) => void): () => void {
  const h = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as T));
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.off(channel, h);
}

const api = {
  getState: (): Promise<BarState> => ipcRenderer.invoke(UI.barGetState),
  getSettings: (): Promise<Settings> => ipcRenderer.invoke(UI.barGetSettings),
  getMotion: (): Promise<MotionSet | null> => ipcRenderer.invoke(UI.barMotion),
  onState: (cb: (s: BarState) => void) => listen<[BarState]>(IPC.barState, cb),
  onLevel: (cb: (v: number) => void) => listen<[number]>(UI.barLevel, cb),
  onLayout: (cb: (l: OrbLayout) => void) => listen<[OrbLayout]>(UI.barLayout, cb),
  onOpenTyper: (cb: () => void) => listen<[]>(UI.barOpenTyper, cb),
  onSpeaking: (cb: (on: boolean) => void) => listen<[boolean]>(UI.barSpeaking, cb),
  onPlay: (cb: (name: 'appear' | 'disappear') => void) => listen<['appear' | 'disappear']>(UI.barPlay, cb),
  onSettings: (cb: (s: Settings) => void) => listen<[Settings]>(IPC.settingsChanged, cb),
  submit: (text: string) => ipcRenderer.send(IPC.barSubmit, text),
  stop: () => ipcRenderer.send(IPC.barStop),
  confirm: (id: string, approved: boolean) => ipcRenderer.send(IPC.barConfirm, id, approved),
  resume: () => ipcRenderer.send(IPC.barResume),
  openSettings: () => ipcRenderer.send(IPC.barOpenSettings),
  dragBy: (dx: number, dy: number) => ipcRenderer.send(IPC.barDragBy, dx, dy),
  dragEnd: () => ipcRenderer.send(IPC.barDragEnd),
  orbClick: () => ipcRenderer.send(UI.barOrbClick),
  menu: () => ipcRenderer.send(UI.barMenu),
  interactive: (on: boolean) => ipcRenderer.send(UI.barInteractive, on),
  requestFocus: () => ipcRenderer.send(UI.barRequestFocus),
  releaseFocus: () => ipcRenderer.send(UI.barReleaseFocus),
  escape: () => ipcRenderer.send(UI.barEscape),
  dismiss: () => ipcRenderer.send(UI.barDismiss),
  visual: (name: string) => ipcRenderer.send(UI.barVisual, name),
};

export type BarApi = typeof api;
contextBridge.exposeInMainWorld('groot', api);
