// Preload for Groot's hidden voice-capture window (sandboxed: only 'electron' may be required).
// Hands the audio MessagePort to the page and relays start/stop commands and status.
import { contextBridge, ipcRenderer } from 'electron';

// Same values as src/main/voice/protocol.ts (inlined: sandboxed preloads cannot share modules at runtime,
// and these four strings are all this file needs).
const CMD_CHANNEL = 'groot-voice:cmd';
const STATUS_CHANNEL = 'groot-voice:status';
const PORT_CHANNEL = 'groot-voice:port';
const PORT_MESSAGE = 'groot-voice:port';

ipcRenderer.on(PORT_CHANNEL, (e) => {
  // MessagePorts cannot cross contextBridge; window.postMessage can transfer them to the page.
  window.postMessage(PORT_MESSAGE, '*', e.ports);
});

contextBridge.exposeInMainWorld('grootVoice', {
  onCommand(cb: (cmd: unknown) => void): void {
    ipcRenderer.on(CMD_CHANNEL, (_e, cmd) => cb(cmd));
  },
  status(s: unknown): void {
    ipcRenderer.send(STATUS_CHANNEL, s);
  },
});
