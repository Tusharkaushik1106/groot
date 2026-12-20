/**
 * Voice utility process (Electron utilityProcess, built to dist/workers/voice.worker.js).
 * Owns the sherpa-onnx native addon (Silero VAD + recogniser) so neither the main thread nor the
 * main process ever runs inference, and a native crash only takes this process down.
 *
 * Audio arrives directly from the capture window over a MessagePort (no hop through main);
 * events go to main over process.parentPort.
 */
import os from 'node:os';
import type { PipelineOutput, SherpaModule } from './pipeline';
import { VoicePipeline } from './pipeline';
import type { FromWorker, ToWorker } from './protocol';

// Above-normal priority: with another process burning 6 threads, partial decode p90 went 651 -> 414 ms
// and end-of-speech -> final 563-811 -> 504-572 ms (scripts/voice-bench.mjs --long --load 6 [--prio]).
// Decodes are short bursts, so this does not starve the rest of the desktop.
try {
  os.setPriority(0, os.constants.priority.PRIORITY_ABOVE_NORMAL);
} catch {
  /* not permitted: run at normal priority */
}

interface PortEvent {
  data: unknown;
  ports: PortLike[];
}
interface PortLike {
  on(ev: 'message', fn: (e: PortEvent) => void): void;
  on(ev: 'close', fn: () => void): void;
  start(): void;
  close(): void;
  postMessage(msg: unknown): void;
}

const parentPort = (process as unknown as { parentPort?: PortLike }).parentPort;
if (!parentPort) throw new Error('voice.worker must run as an Electron utilityProcess');

const send = (m: FromWorker) => parentPort.postMessage(m);

let pipeline: VoicePipeline | null = null;
let listening = false;
let audioPort: PortLike | null = null;
/** Hints that arrived before the pipeline existed. */
let pendingHints: string[] | null = null;

function onOutput(o: PipelineOutput): void {
  if (o.event === 'debug') send({ type: 'debug', d: o });
  else send({ type: 'event', e: o });
}

function toFloat32(d: unknown): Float32Array | null {
  if (d instanceof Float32Array) return d;
  if (d instanceof ArrayBuffer) return new Float32Array(d);
  if (ArrayBuffer.isView(d)) return new Float32Array(d.buffer, d.byteOffset, d.byteLength >> 2);
  if (Array.isArray(d)) return Float32Array.from(d as number[]);
  return null;
}

async function init(m: Extract<ToWorker, { type: 'init' }>): Promise<void> {
  const t0 = performance.now();
  // Loaded lazily so a broken native install surfaces as a 'fatal' message, not a silent crash.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const sherpa = require('sherpa-onnx-node') as SherpaModule;
  const t1 = performance.now();
  pipeline = await VoicePipeline.create(sherpa, { vadModel: m.vadModel, recognizer: m.recognizer, emit: onOutput, hotwords: m.hotwords });
  if (pendingHints) pipeline.setHints(pendingHints);
  const t2 = performance.now();
  send({
    type: 'ready',
    loadMs: Math.round(t2 - t0),
    sherpaVersion: `${String(sherpa.version ?? '')}; addon ${Math.round(t1 - t0)} ms, recogniser ${pipeline.loadTimings.recognizerMs} ms, VAD ${pipeline.loadTimings.vadMs} ms, warm-up ${pipeline.loadTimings.warmUpMs} ms`,
  });
}

parentPort.on('message', (ev: PortEvent) => {
  const m = ev.data as ToWorker;
  switch (m?.type) {
    case 'init':
      init(m).catch((e: Error) => send({ type: 'fatal', message: e?.message ?? String(e) }));
      break;
    case 'audioPort': {
      audioPort?.close();
      const port = ev.ports[0];
      audioPort = port;
      port.on('message', (e: PortEvent) => {
        if (!listening || !pipeline) return;
        const f = toFloat32(e.data);
        if (f && f.length) pipeline.acceptFrame(f);
      });
      port.start();
      break;
    }
    case 'hints':
      pendingHints = Array.isArray(m.phrases) ? m.phrases : [];
      pipeline?.setHints(pendingHints);
      break;
    case 'start':
      listening = true;
      pipeline?.reset();
      break;
    case 'stop':
      listening = false;
      pipeline?.reset();
      break;
  }
});
