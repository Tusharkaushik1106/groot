// Groot voice capture page (hidden window). Owns the microphone:
//   getUserMedia (mono, EC/NS/AGC on) -> AudioContext @16 kHz -> AudioWorklet (512-sample frames)
//   -> MessagePort straight to the voice utility process.
// Commands come from main via the preload (start/stop); status goes back the same way.
// Handles: permission denied / no device (reported, retried on devicechange), device unplugged
// (track 'ended' -> reopen), default device changed (reopen), and stop() fully releasing the device.
export {};

type Cmd = { type: 'start' } | { type: 'stop' };
type Status =
  | { type: 'hello' }
  | { type: 'opened'; label: string; sampleRate: number; contextRate: number }
  | { type: 'closed' }
  | { type: 'error'; name: string; message: string; retrying: boolean }
  | { type: 'lost'; reason: string }
  | { type: 'log'; msg: string };

declare global {
  interface Window {
    grootVoice: { onCommand(cb: (cmd: Cmd) => void): void; status(s: Status): void };
  }
}

const SAMPLE_RATE = 16000;
const PORT_MESSAGE = 'groot-voice:port';
const api = window.grootVoice;

let port: MessagePort | null = null;
let ctx: AudioContext | null = null;
let node: AudioWorkletNode | null = null;
let source: MediaStreamAudioSourceNode | null = null;
let stream: MediaStream | null = null;
let wanted = false;
let opening: Promise<void> | null = null;
let openedGroupId = '';
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 500;

window.addEventListener('message', (e: MessageEvent) => {
  if (e.data !== PORT_MESSAGE || !e.ports[0]) return;
  port?.close();
  port = e.ports[0];
  port.start();
});

async function ensureGraph(): Promise<void> {
  if (ctx && node) return;
  ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
  await ctx.audioWorklet.addModule('capture.worklet.js');
  node = new AudioWorkletNode(ctx, 'groot-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
  node.port.onmessage = (e: MessageEvent<Float32Array>) => {
    if (wanted && port) port.postMessage(e.data);
  };
  // Must reach the destination to be pulled; the worklet writes nothing, so this is silent.
  node.connect(ctx.destination);
  await ctx.suspend();
}

async function open(): Promise<void> {
  if (opening) return opening;
  opening = (async () => {
    try {
      await ensureGraph();
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      if (!wanted) {
        s.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = s;
      const track = s.getAudioTracks()[0];
      const settings = track.getSettings();
      openedGroupId = settings.groupId ?? '';
      track.addEventListener('ended', () => {
        if (stream !== s) return;
        api.status({ type: 'lost', reason: 'microphone disconnected' });
        release();
        if (wanted) scheduleRetry(250);
      });
      source = ctx!.createMediaStreamSource(s);
      source.connect(node!);
      await ctx!.resume();
      retryDelay = 500;
      api.status({ type: 'opened', label: track.label || 'microphone', sampleRate: settings.sampleRate ?? 0, contextRate: ctx!.sampleRate });
    } catch (err) {
      const e = err as DOMException;
      release();
      const retrying = wanted && e.name !== 'NotAllowedError' && e.name !== 'SecurityError';
      api.status({ type: 'error', name: e.name || 'Error', message: e.message || String(err), retrying });
      if (retrying) scheduleRetry();
    } finally {
      opening = null;
    }
  })();
  return opening;
}

/** Stops the tracks (this is what turns the Windows mic-in-use indicator off) and pauses the graph. */
function release(): void {
  if (source) {
    source.disconnect();
    source = null;
  }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  openedGroupId = '';
  if (ctx && ctx.state === 'running') void ctx.suspend();
}

function scheduleRetry(ms = retryDelay): void {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (wanted && !stream) void open();
  }, ms);
  retryDelay = Math.min(retryDelay * 2, 10_000);
}

navigator.mediaDevices.addEventListener('devicechange', async () => {
  if (!wanted) return;
  if (!stream) {
    void open(); // a microphone may have been plugged in
    return;
  }
  // Follow the Windows default input: reopen when the 'default' entry now points at another device.
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const def = devices.find((d) => d.kind === 'audioinput' && d.deviceId === 'default');
    if (def && openedGroupId && def.groupId !== openedGroupId) {
      api.status({ type: 'lost', reason: 'default microphone changed' });
      release();
      void open();
    }
  } catch (e) {
    api.status({ type: 'log', msg: `enumerateDevices failed: ${(e as Error).message}` });
  }
});

api.onCommand((cmd) => {
  if (cmd.type === 'start') {
    wanted = true;
    if (stream) {
      const t = stream.getAudioTracks()[0];
      api.status({ type: 'opened', label: t?.label || 'microphone', sampleRate: t?.getSettings().sampleRate ?? 0, contextRate: ctx?.sampleRate ?? 0 });
    } else void open();
  } else if (cmd.type === 'stop') {
    wanted = false;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const finish = () => {
      release();
      api.status({ type: 'closed' });
    };
    if (opening) void opening.then(finish);
    else finish();
  }
});

// Build the (suspended) audio graph now so startListening() only has to open the device.
ensureGraph()
  .catch((e: Error) => api.status({ type: 'log', msg: `audio graph prewarm failed: ${e.message}` }))
  .finally(() => api.status({ type: 'hello' }));
