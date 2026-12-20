import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type BackendAvailability, type BackendId, type ModelChoice, type Settings } from '../shared/types';
import { UI } from '../main/windows/channels';

const api = {
  get: (): Promise<Settings> => ipcRenderer.invoke(IPC.settingsGet),
  set: (patch: Partial<Settings>): Promise<Settings> => ipcRenderer.invoke(IPC.settingsSet, patch),
  onChanged(cb: (s: Settings) => void): () => void {
    const h = (_e: IpcRendererEvent, s: Settings) => cb(s);
    ipcRenderer.on(IPC.settingsChanged, h);
    return () => ipcRenderer.off(IPC.settingsChanged, h);
  },
  backendStatus: (id: BackendId): Promise<BackendAvailability> => ipcRenderer.invoke(IPC.backendStatus, id),
  backendModels: (id: BackendId): Promise<ModelChoice[]> => ipcRenderer.invoke(IPC.backendModels, id),
  appInfo: (): Promise<{ version: string; mock?: boolean; logFile?: string; settingsFile?: string }> => ipcRenderer.invoke(IPC.appInfo),
  testHotkey: (accelerator: string): Promise<{ ok: boolean; reason?: string }> => ipcRenderer.invoke(UI.settingsTestHotkey, accelerator),
  /** Suspend Groot's global shortcuts while the user records a new combination. */
  capture: (capturing: boolean) => ipcRenderer.send(UI.settingsCapture, capturing),
  openLogs: () => ipcRenderer.send(UI.settingsOpenLogs),
  clearRecipes: (): Promise<{ ok: boolean; reason?: string }> => ipcRenderer.invoke(UI.settingsClearRecipes),
};

export type SettingsApi = typeof api;
contextBridge.exposeInMainWorld('groot', api);
