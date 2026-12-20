import { contextBridge, ipcRenderer } from 'electron';
import type { BackendId, Settings } from '../shared/types';
import { ONB, type CliStatusMap, type OnbInit, type OnbPatch } from '../renderer/onboarding/channels';

const api = {
  init: (): Promise<OnbInit> => ipcRenderer.invoke(ONB.init),
  status: (): Promise<CliStatusMap> => ipcRenderer.invoke(ONB.status),
  openInstall: (id: BackendId) => ipcRenderer.send(ONB.openInstall, id),
  signIn: (id: BackendId): Promise<{ ok: boolean; reason?: string }> => ipcRenderer.invoke(ONB.signIn, id),
  set: (patch: OnbPatch): Promise<Settings> => ipcRenderer.invoke(ONB.set, patch),
  tryIt: (text: string): Promise<{ ok: boolean; reason?: string }> => ipcRenderer.invoke(ONB.tryIt, text),
  finish: () => ipcRenderer.send(ONB.finish),
  onFocused(cb: () => void): void {
    ipcRenderer.on(ONB.focused, () => cb());
  },
  onSnapGoto(cb: (step: number) => void): void {
    ipcRenderer.on(ONB.snapGoto, (_e, step: number) => cb(step));
  },
  snapReady: (step: number) => ipcRenderer.send(ONB.snapReady, step),
};

export type OnboardingApi = typeof api;
contextBridge.exposeInMainWorld('groot', api);
