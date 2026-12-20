/**
 * Latency simulation: runs the real agent loop against fakes with realistic timings and
 * prints a timeline per scenario, so regressions in "time to first action" are visible.
 * Run with: node scripts/agent-sim.mjs
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../loop';
import { FakeHelper, ScriptedBackend, sleep, type FakeEl, type Reply } from './fakes';
import { DEFAULT_SETTINGS, type AgentEvent, type CreateBackend, type Settings, type TurnInput } from '../../../shared/types';

export const SIM = { firstTokenMs: 750, tokensPerSec: 80, charsPerToken: 4, captureMs: 25, treeMs: 35, actMs: 15, waitMs: 150 };

const NOTEPAD: FakeEl[] = [
  { role: 'menuitem', name: 'File' },
  { role: 'menuitem', name: 'Edit' },
  { role: 'menuitem', name: 'View' },
  { role: 'document', name: 'Text editor', flags: 'kfv', value: '' },
];
const SAVE_AS: FakeEl[] & { title?: string } = Object.assign(
  [
    { role: 'edit', name: 'File name:', flags: 'kfv', value: '*.txt' },
    { role: 'combobox', name: 'Save as type:', value: 'Text documents (*.txt)' },
    { role: 'button', name: 'Save' },
    { role: 'button', name: 'Cancel' },
  ],
  { title: 'Save as' },
);

function refIn(input: TurnInput, role: string, name: string): number {
  const m = new RegExp(`^(\\d+) ${role} ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?: |$)`, 'm').exec(input.text);
  if (!m) throw new Error(`no ${role} ${name}`);
  return Number(m[1]);
}

interface Mark {
  t: number;
  what: string;
}

interface Scenario {
  name: string;
  request: string;
  replies: Reply[];
  /** ms between speechTentative and submit (speculation), or undefined for typed. */
  speculateMs?: number;
  vision?: Settings['vision'];
  before?: (h: FakeHelper) => void;
  repeat?: boolean;
}

async function run(sc: Scenario, dir: string, shared?: { agent: Agent; helper: FakeHelper; backend: ScriptedBackend }) {
  const helper = shared?.helper ?? new FakeHelper({ snapshotMs: SIM.captureMs, treeMs: SIM.treeMs, actMs: SIM.actMs, waitMs: SIM.waitMs });
  const backend = shared?.backend ?? new ScriptedBackend(sc.replies, { firstTokenMs: SIM.firstTokenMs, tokensPerSec: SIM.tokensPerSec, charsPerToken: SIM.charsPerToken });
  if (!shared) {
    helper.addWindow({ title: 'Untitled - Notepad', process: 'notepad.exe', els: NOTEPAD });
    helper.hooks.push((step, h) => {
      if (step.t === 'key' && step.chord === 'ctrl+shift+s') h.addWindow({ title: 'Save as', process: 'notepad.exe', els: SAVE_AS });
      if (step.t === 'clickEl' && h.fgWindow()?.title === 'Save as') {
        h.windows.shift();
        h.setFg(h.windows[0].hwnd);
      }
    });
    sc.before?.(helper);
  } else {
    backend.replies.push(...sc.replies);
  }
  const factory: CreateBackend = () => backend;
  const settings: Settings = { ...DEFAULT_SETTINGS, vision: sc.vision ?? 'auto' };
  const agent = shared?.agent ?? new Agent({ helper, createBackend: factory, settings, userDataDir: dir, ownPid: 1 });
  const marks: Mark[] = [];
  let t0 = 0;
  const mark = (what: string) => marks.push({ t: Date.now(), what });
  const off = agent.on((e: AgentEvent) => {
    if (e.event === 'state') {
      const s = e.state;
      const last = marks.filter((m) => m.what.startsWith('state')).pop();
      const label = `state ${s.phase}${s.status ? ` "${s.status}"` : ''}${s.reply ? ` reply="${s.reply}"` : ''}`;
      if (!last || last.what !== label) mark(label);
    } else if (e.event === 'overlay' && (e.cmd.t === 'pointer' || e.cmd.t === 'highlight')) mark(`overlay ${e.cmd.t}`);
  });
  const origAct = helper.act.bind(helper);
  helper.act = async (steps, o) => {
    mark(`act start ${steps.map((s) => s.t).join('+')}`);
    const r = await origAct(steps, o);
    mark(`act done`);
    return r;
  };
  const origSnap = helper.snapshot.bind(helper);
  helper.snapshot = async (req) => {
    const ts = Date.now();
    const r = await origSnap(req);
    marks.push({ t: ts, what: `snapshot ${req.tree ? 'tree' : 'peek'}${req.image && req.image.maxEdge > 100 ? '+img' : ''} (${Date.now() - ts}ms)` });
    return r;
  };
  const origSend = backend.send.bind(backend);
  backend.send = async (input, onDelta) => {
    mark(`model send${input.image ? ' (+image)' : ''} ${input.text.length} chars`);
    let first = true;
    const r = await origSend(input, (c) => {
      if (first) mark('model first token');
      first = false;
      onDelta(c);
    });
    mark(`model end${r.interrupted ? ' (interrupted)' : ''}`);
    return r;
  };

  if (!shared) {
    agent.activate();
    await sleep(300); // panel open; live cache warm
  }
  if (sc.speculateMs !== undefined) {
    agent.speechStarted();
    await sleep(200);
    mark('speech tentative');
    agent.speechTentative!(sc.request);
    await sleep(sc.speculateMs);
  }
  t0 = Date.now();
  mark('SUBMIT');
  agent.submit(sc.request, sc.speculateMs !== undefined ? 'voice' : 'typed');
  await (agent as unknown as { chain: Promise<void> }).chain;
  for (;;) {
    await sleep(5);
    const s = agent.getState();
    if (['done', 'error', 'idle'].includes(s.phase) && !(agent as unknown as { task: unknown }).task) break;
  }
  off();
  helper.act = origAct;
  helper.snapshot = origSnap;
  backend.send = origSend;
  const lines = marks.sort((a, b) => a.t - b.t).map((m) => `  ${String(m.t - t0).padStart(6)} ms  ${m.what}`);
  const st = agent.getState();
  return { agent, helper, backend, lines, latency: st.lastLatencyMs ?? -1, total: Date.now() - t0, log: agent.stats.lastLog, sends: backend.inputs.length };
}

/**
 * Context-reset policy sweep: a 10-request session against a latency model fitted to the user's
 * real session (Haiku): time to first token = 800 ms + 25 ms per 1k conversation tokens, +600 ms
 * on the first turn of a fresh conversation. Reports time to first action/reply per budget.
 */
export const RESET_MODEL = { baseMs: 800, perKTokMs: 25, firstTurnMs: 600, tokensPerSec: 80, requests: 10, elements: 150 };

export async function runResetSweep(budgets: number[] = [1e9, 32_000, 16_000, 8_000, 4_000, 0]): Promise<string> {
  const out: string[] = [];
  out.push(`Reset-policy sweep: ${RESET_MODEL.requests} requests, ${RESET_MODEL.elements}-element page + image per turn; TTFT = ${RESET_MODEL.baseMs} ms + ${RESET_MODEL.perKTokMs} ms/1k ctx tokens, +${RESET_MODEL.firstTurnMs} ms on a fresh conversation`);
  const page: FakeEl[] = Array.from({ length: RESET_MODEL.elements }, (_, i) => ({ role: i % 3 ? 'link' : 'button', name: `Item ${i} with a typical label text` }));
  for (const budget of budgets) {
    const helper = new FakeHelper({ snapshotMs: SIM.captureMs, treeMs: SIM.treeMs, actMs: SIM.actMs, waitMs: SIM.waitMs });
    helper.addWindow({ title: 'Feed - Brave', process: 'brave.exe', els: page });
    const replies: Reply[] = Array.from({ length: RESET_MODEL.requests }, (_, i) => `done Section ${i + 1} is about topic ${i + 1}.`);
    const backend = new ScriptedBackend(replies, { firstTokenMs: RESET_MODEL.baseMs, tokensPerSec: RESET_MODEL.tokensPerSec, charsPerToken: 4, perKTokMs: RESET_MODEL.perKTokMs, firstTurnMs: RESET_MODEL.firstTurnMs });
    const agent = new Agent({ helper, createBackend: () => backend, settings: { ...DEFAULT_SETTINGS }, userDataDir: mkdtempSync(join(tmpdir(), 'groot-sweep-')), ownPid: 1, contextBudget: budget });
    agent.activate();
    await sleep(300);
    const lat: number[] = [];
    for (let i = 0; i < RESET_MODEL.requests; i++) {
      agent.submit(`summarize section ${i + 1} of this page`, 'typed');
      await (agent as unknown as { chain: Promise<void> }).chain;
      for (;;) {
        await sleep(5);
        const s = agent.getState();
        if (['done', 'error', 'idle'].includes(s.phase) && !(agent as unknown as { task: unknown }).task) break;
      }
      lat.push(agent.getState().lastLatencyMs ?? -1);
      await sleep(50);
    }
    await agent.dispose();
    const sorted = [...lat].sort((a, b) => a - b);
    const median = (sorted[4] + sorted[5]) / 2;
    const mean = Math.round(lat.reduce((a, b) => a + b, 0) / lat.length);
    const label = budget >= 1e9 ? 'never (60k cap)' : budget === 0 ? 'every request' : `${budget / 1000}k`;
    out.push(`${label.padEnd(16)} median ${String(Math.round(median)).padStart(5)} ms  mean ${String(mean).padStart(5)} ms  resets ${String(backend.resets).padStart(2)}  ttft ${backend.firstTokenLog.join(',')}`);
  }
  return out.join('\n');
}

export async function runSim(): Promise<string> {
  const out: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'groot-sim-'));
  out.push(`Simulated timings: first token ${SIM.firstTokenMs} ms, ${SIM.tokensPerSec} tok/s, snapshot ${SIM.captureMs + SIM.treeMs} ms (capture ${SIM.captureMs} + tree ${SIM.treeMs}), act ${SIM.actMs} ms, settle ${SIM.waitMs} ms\n`);
  const summary: string[] = [];
  const show = (name: string, r: Awaited<ReturnType<typeof run>>) => {
    out.push(`== ${name}`);
    out.push(...r.lines);
    out.push(`  -> lastLatencyMs=${r.latency} total=${r.total} model calls=${r.sends}`);
    out.push(`  ${r.log}\n`);
    summary.push(`${name.padEnd(48)} first action/reply ${String(r.latency).padStart(5)} ms   total ${String(r.total).padStart(5)} ms   model calls ${r.sends}`);
  };

  show('fast path: "open notepad"', await run({ name: '', request: 'open notepad', replies: [] }, dir));
  show('element fast path: "open the file menu"', await run({ name: '', request: 'open the file menu', replies: [] }, dir));
  const haiku: Reply = 'type "Steam curls from the cup\\nleaves unfold in amber warmth\\nquiet afternoon"\ndone Wrote a haiku.';
  show('model, 1 turn + done (vision auto: image)', await run({ name: '', request: 'write a haiku about tea here', replies: [haiku] }, dir));
  show('speculative start (tentative 400 ms early)', await run({ name: '', request: 'write a haiku about tea here', replies: [haiku], speculateMs: 400 }, dir));
  const saveAs: Reply[] = ['key ctrl+shift+s\ncheck Save as', (inp) => `set ${refIn(inp, 'edit', 'File name:')} "notes.txt"\nclick ${refIn(inp, 'button', 'Save')}\ndone Saved as notes.txt.`];
  const first = await run({ name: '', request: 'save this as notes.txt', replies: saveAs }, mkdtempSync(join(tmpdir(), 'groot-sim-')));
  show('model, 2 rounds (Save As dialog)', first);
  show('recipe replay of the same request', await run({ name: '', request: 'save this as notes.txt', replies: [] }, '', { agent: first.agent, helper: first.helper, backend: first.backend }));
  await first.agent.dispose();
  out.push('SUMMARY');
  out.push(...summary);
  return out.join('\n');
}
