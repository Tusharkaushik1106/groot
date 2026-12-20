/**
 * Real end-to-end runs through createAgent with the real helper and backend.
 * Driven by scripts/agent-e2e.mjs. Benign tasks only, in windows the script opened itself.
 */
import { join } from 'node:path';
import { createAgent } from '../index';
import { createHelperClient } from '../../helper/client';
import { createBackend } from '../../backends/index';
import { DEFAULT_SETTINGS, type AgentEvent, type HelperClient, type Logger, type Settings, type Snapshot } from '../../../shared/types';

export interface E2EOpts {
  root: string;
  mode: 'probe' | 'run';
  requests: string[];
  settings?: Partial<Settings>;
  userDataDir: string;
  verbose?: boolean;
  /** Called between requests (e.g. to verify / clean up). */
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function mkLog(verbose: boolean, lines: string[]): Logger {
  const w = (lvl: string) => (msg: string, data?: unknown) => {
    const s = `${lvl} ${msg}${data !== undefined ? ' ' + (typeof data === 'string' ? data : JSON.stringify(data)) : ''}`;
    if (msg.startsWith('[agent]')) lines.push(s);
    if (verbose || msg.startsWith('[agent]') || lvl === 'ERR' || lvl === 'WRN') console.log(s.slice(0, 600));
  };
  return { debug: verbose ? w('DBG') : () => {}, info: w('INF'), warn: w('WRN'), error: w('ERR') };
}

export async function probe(root: string): Promise<{ helper: HelperClient; snap: Snapshot }> {
  const helper = createHelperClient({ exePath: join(root, 'build', 'groot-helper.exe') });
  await helper.start();
  const snap = await helper.snapshot({ tree: { scope: 'foreground', maxElements: 200, timeoutMs: 450 }, image: { maxEdge: 48, quality: 25 } });
  return { helper, snap };
}

export async function runE2E(o: E2EOpts): Promise<string[]> {
  const out: string[] = [];
  const logLines: string[] = [];
  const log = mkLog(!!o.verbose, logLines);
  const helper = createHelperClient({ exePath: join(o.root, 'build', 'groot-helper.exe'), log: o.verbose ? log : undefined });
  const settings: Settings = { ...DEFAULT_SETTINGS, tier: 'fastest', speakReplies: false, ...o.settings };
  const agent = createAgent({ helper, createBackend, settings, log });
  (agent as unknown as { recipes?: unknown }).recipes; // touch
  const t0 = Date.now();
  const timeline: string[] = [];
  agent.on((e: AgentEvent) => {
    if (e.event === 'state') {
      const s = e.state;
      timeline.push(`${String(Date.now() - t0).padStart(6)}  ${s.phase}${s.status ? ` | ${s.status}` : ''}${s.reply ? ` | reply: ${s.reply}` : ''}${s.error ? ` | error: ${s.error}` : ''}${s.confirm ? ` | confirm: ${s.confirm.prompt}` : ''}`);
    }
  });
  agent.activate();
  await sleep(2500); // backend spawn + warm, live cache
  for (const req of o.requests) {
    timeline.length = 0;
    const ts = Date.now();
    agent.submit(req, 'typed');
    await sleep(30);
    for (;;) {
      await sleep(25);
      const s = agent.getState();
      if (s.phase === 'confirm') {
        out.push(`CONFIRM requested: ${s.confirm?.prompt} -> denying (e2e never approves)`);
        agent.resolveConfirm(s.confirm!.id, false);
      }
      if (['done', 'error', 'idle', 'paused'].includes(s.phase) && !(agent as unknown as { task: unknown }).task) break;
      if (Date.now() - ts > 60_000) {
        agent.stop('e2e timeout');
        out.push('TIMEOUT');
        break;
      }
    }
    const s = agent.getState();
    out.push(`REQUEST: ${req}`);
    out.push(...timeline.map((l) => '   ' + l));
    out.push(`   => phase=${s.phase} reply=${s.reply ?? ''} error=${s.error ?? ''} lastLatencyMs=${s.lastLatencyMs}`);
    out.push(`   ${logLines[logLines.length - 1] ?? ''}`);
    await sleep(800);
  }
  await agent.dispose();
  await helper.dispose();
  return out;
}

export interface Step {
  /** typed request, or a speculative voice request (tentative `specMs` before submit). */
  req: string;
  specMs?: number;
}

/**
 * Opens a scratch file in Notepad (its own active tab, maximised so screenshots show only it),
 * runs the steps through the agent, then saves the scratch file and closes only its tab.
 */
export async function runScenario(root: string, scratchFile: string, steps: Step[], userDataDir: string, verbose = false): Promise<string[]> {
  const out: string[] = [];
  const logLines: string[] = [];
  const log = mkLog(verbose, logLines);
  const helper = createHelperClient({ exePath: join(root, 'build', 'groot-helper.exe') });
  await helper.start();
  const base = scratchFile.replace(/^.*[\\/]/, '').replace(/\.txt$/, '');
  const fgIsMine = async () => {
    const s = await helper.snapshot({ tree: false, image: false });
    return { ok: !!s.foreground && s.foreground.process === 'notepad.exe' && s.foreground.title.includes(base), s };
  };
  // Setup
  let chk = await fgIsMine();
  if (!chk.s.windows.some((w) => w.process === 'notepad.exe' && w.title.includes(base))) {
    await helper.act([{ t: 'launch', target: 'notepad', args: `"${scratchFile}"` }]);
  }
  for (let i = 0; i < 40; i++) {
    chk = await fgIsMine();
    if (chk.ok) break;
    const mine = chk.s.windows.find((w) => w.process === 'notepad.exe' && w.title.includes(base));
    if (mine) await helper.act([{ t: 'focusWindow', hwnd: mine.hwnd }]);
    await sleep(250);
  }
  if (!chk.ok) {
    out.push(`SETUP FAILED: foreground is "${chk.s.foreground?.title}" (${chk.s.foreground?.process})`);
    await helper.dispose();
    return out;
  }
  const myHwnd = chk.s.foreground!.hwnd;
  await helper.act([{ t: 'windowOp', op: 'maximize', hwnd: myHwnd }]);
  await sleep(400);

  const settings: Settings = { ...DEFAULT_SETTINGS, tier: 'fastest', speakReplies: false };
  const agent = createAgent({ helper, createBackend, settings, log, userDataDir });
  let t0 = Date.now();
  const timeline: string[] = [];
  agent.on((e: AgentEvent) => {
    if (e.event === 'state') {
      const s = e.state;
      const l = `${String(Date.now() - t0).padStart(6)}  ${s.phase}${s.status ? ` | ${s.status}` : ''}${s.reply ? ` | reply: ${s.reply}` : ''}${s.error ? ` | error: ${s.error}` : ''}${s.confirm ? ` | confirm: ${s.confirm.prompt}` : ''}`;
      if (timeline[timeline.length - 1]?.slice(8) !== l.slice(8)) timeline.push(l);
    }
  });
  agent.activate();
  await sleep(2000); // backend spawn + warm, live cache
  for (const st of steps) {
    chk = await fgIsMine();
    if (!chk.ok) {
      out.push(`ABORT: my Notepad tab is not in front (front: "${chk.s.foreground?.title}"); not acting on someone else's window.`);
      break;
    }
    await sleep(600); // let the live cache catch up, as it would while the user speaks
    timeline.length = 0;
    if (st.specMs !== undefined) {
      t0 = Date.now();
      agent.speechStarted();
      agent.speechTentative?.(st.req);
      await sleep(st.specMs);
    }
    t0 = Date.now();
    agent.submit(st.req, st.specMs !== undefined ? 'voice' : 'typed');
    await sleep(30);
    for (;;) {
      await sleep(20);
      const s = agent.getState();
      if (s.phase === 'confirm') {
        out.push(`   CONFIRM requested: ${s.confirm?.prompt} -> denying (e2e never approves)`);
        agent.resolveConfirm(s.confirm!.id, false);
      }
      if (['done', 'error', 'idle', 'paused'].includes(s.phase) && !(agent as unknown as { task: unknown }).task) break;
      if (Date.now() - t0 > 60_000) {
        agent.stop('e2e timeout');
        out.push('   TIMEOUT');
        break;
      }
    }
    const s = agent.getState();
    out.push(`REQUEST: ${st.req}${st.specMs !== undefined ? ` (speculative, tentative ${st.specMs} ms before submit)` : ''}`);
    out.push(...timeline.map((l) => '   ' + l));
    out.push(`   => phase=${s.phase} reply=${s.reply ?? ''} error=${s.error ?? ''} lastLatencyMs=${s.lastLatencyMs}`);
    out.push(`   ${logLines[logLines.length - 1] ?? ''}`);
    await sleep(500);
  }
  const stats = (agent as unknown as { stats: unknown }).stats;
  out.push(`STATS ${JSON.stringify(stats)}`);
  await agent.dispose();

  // Cleanup: only ever touch my own tab.
  await helper.act([{ t: 'focusWindow', hwnd: myHwnd }]);
  await sleep(300);
  chk = await fgIsMine();
  if (chk.ok) {
    await helper.act([{ t: 'key', chord: 'esc' }, { t: 'key', chord: 'ctrl+s' }]);
    await sleep(400);
    chk = await fgIsMine();
    if (chk.ok) await helper.act([{ t: 'key', chord: 'ctrl+w' }]);
    await sleep(600);
    const after = await helper.snapshot({ tree: false, image: false });
    const left = after.windows.filter((w) => w.process === 'notepad.exe');
    out.push(`CLEANUP: closed my tab; notepad windows left: ${left.map((w) => `"${w.title}"`).join(', ') || 'none'}`);
  } else out.push(`CLEANUP SKIPPED: front is "${chk.s.foreground?.title}"`);
  await helper.dispose();
  return out;
}

export { createHelperClient };
