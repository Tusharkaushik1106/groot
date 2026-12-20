/** Private messages between the voice engine (main), its utility process and its capture window. */
import type { VoiceEvent } from '../../shared/types';
import type { PipelineDebug } from './pipeline';

/** main -> voice utility process (process.parentPort). The audio MessagePort arrives as { type: 'audioPort' } with ports[0]. */
export type ToWorker =
  | { type: 'init'; vadModel: string; recognizer: Record<string, unknown>; hotwords: boolean }
  /** Replaces the recognition hints (VoiceEngine.setHints). */
  | { type: 'hints'; phrases: string[] }
  | { type: 'audioPort' }
  | { type: 'start' }
  | { type: 'stop' };

/** voice utility process -> main. */
export type FromWorker =
  | { type: 'ready'; loadMs: number; sherpaVersion: string }
  | { type: 'event'; e: VoiceEvent }
  | { type: 'debug'; d: PipelineDebug }
  | { type: 'fatal'; message: string };

/** main -> capture window (webContents.send on CMD_CHANNEL). */
export type ToCapture = { type: 'start' } | { type: 'stop' };

/** capture window -> main (ipcRenderer.send on STATUS_CHANNEL). */
export type FromCapture =
  | { type: 'hello' }
  | { type: 'opened'; label: string; sampleRate: number; contextRate: number }
  | { type: 'closed' }
  /** retrying: the window keeps trying (device change / plug-in) while listening is wanted. */
  | { type: 'error'; name: string; message: string; retrying: boolean }
  | { type: 'lost'; reason: string }
  | { type: 'log'; msg: string };

export const CMD_CHANNEL = 'groot-voice:cmd';
export const STATUS_CHANNEL = 'groot-voice:status';
export const PORT_CHANNEL = 'groot-voice:port';
/** window.postMessage tag the preload uses to hand the audio port to the page. */
export const PORT_MESSAGE = 'groot-voice:port';
