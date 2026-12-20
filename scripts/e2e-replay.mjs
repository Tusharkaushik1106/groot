#!/usr/bin/env node
// Groot session-replay sandbox. Runs the REAL agent (createAgent from src/main/agent, freshly bundled)
// against a SIMULATED desktop (qa/sim/desktop.mjs) and a scripted voice track, with the real Claude
// backend (fastest tier, reply cache) or --fake-model. Nothing touches the real desktop or microphone.
//
//   node scripts/e2e-replay.mjs                      all scenarios, real model (cached replies are free)
//   node scripts/e2e-replay.mjs --fake-model         plumbing run with each scenario's scripted replies
//   options: --only id1,id2 | --only-file f | --failed <results.json> | --sample N
//            --repeat N  --max-calls N (default 40)  --budget N (default 150, all runs)  --no-cache
//            --label name  --verbose  --list
// Output: a table, and qa/results/<timestamp>[-label].json with everything (turns, desk log, timeline).
import { build } from 'esbuild';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SimDesktop } from '../qa/sim/desktop.mjs';
import { Renderer } from '../qa/sim/render.mjs';
import { RunBudget, makeBackendFactory, paidSoFar } from '../qa/sim/backend.mjs';
import { evaluate } from '../qa/sim/matcher.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const flag = (n) => argv.includes(`--${n}`);
const FAKE = flag('fake-model');
const VERBOSE = flag('verbose');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ scenarios ---------------------------------- */

function loadScenarios() {
  const dir = join(ROOT, 'qa', 'scenarios');
  const out = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    for (const s of Array.isArray(j) ? j : [j]) out.push({ ...s, file: f });
  }
  return out;
}

let scenarios = loadScenarios();
if (flag('list')) {
  for (const s of scenarios) console.log(`${s.id.padEnd(34)} ${String(s.source ?? '').padEnd(8)} ${s.title ?? ''}`);
  process.exit(0);
}
let sel = null;
if (arg('only')) sel = arg('only').split(',');
else if (arg('only-file')) sel = readFileSync(arg('only-file'), 'utf8').split(/\s+/).filter(Boolean);
else if (arg('failed')) {
  const prev = JSON.parse(readFileSync(arg('failed'), 'utf8'));
  sel = prev.results.filter((r) => !r.pass).map((r) => r.id);
}
if (sel) scenarios = scenarios.filter((s) => sel.some((p) => (p.endsWith('*') ? s.id.startsWith(p.slice(0, -1)) : s.id === p)));
if (arg('sample')) {
  const n = Number(arg('sample'));
  const step = Math.max(1, Math.floor(scenarios.length / n));
  scenarios = scenarios.filter((_, i) => i % step === 0).slice(0, n);
}
const repeat = Number(arg('repeat', '1'));

/* ------------------------------ live agent --------------------------------- */

async function bundle() {
  const work = mkdtempSync(join(tmpdir(), 'groot-replay-'));
  const p = (...s) => JSON.stringify(join(ROOT, ...s).replace(/\\/g, '/'));
  const entry = join(work, 'entry.ts');
  writeFileSync(
    entry,
    [
      `export { createAgent } from ${p('src', 'main', 'agent', 'index.ts')};`,
      `export { createBackend } from ${p('src', 'main', 'backends', 'index.ts')};`,
      `export { DEFAULT_SETTINGS } from ${p('src', 'shared', 'types.ts')};`,
    ].join('\n'),
  );
  const out = join(work, 'live.mjs');
  for (let attempt = 1; ; attempt++) {
    try {
      await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: out, logLevel: 'silent', external: ['electron'] });
      break;
    } catch (e) {
      // Other engineers edit the agent while this runs: a transient syntax error is normal. Retry.
      if (attempt >= 6) throw e;
      console.warn(`bundle failed (attempt ${attempt}), retrying in 5 s: ${String(e.message).split('\n').slice(0, 3).join(' | ')}`);
      await sleep(5000);
    }
  }
  const mod = await import(pathToFileURL(out).href);
  process.on('exit', () => rmSync(work, { recursive: true, force: true }));
  return mod;
}

/* ------------------------------ voice track -------------------------------- */

/** Expands the scenario's timed events into the calls the shell would make. */
async function runEvents(sc, ctx) {
  const { agent, desk } = ctx;
  const T0 = ctx.T0;
  const now = () => Date.now() - T0;
  const until = async (t) => {
    const d = t - now();
    if (d > 0) await sleep(d);
  };
  let prev = 0;
  for (const ev of sc.events) {
    if (ctx.aborted) break;
    if (ev.waitSettled !== undefined || ev.afterSettled !== undefined) {
      await waitSettled(agent, desk, ev.timeoutMs ?? 45000);
      await sleep(ev.afterSettled ?? ev.waitSettled ?? 0);
      prev = now();
    }
    let at = ev.at !== undefined ? ev.at : prev + (ev.after ?? 0);
    if (ev.say !== undefined) {
      const text = ev.say;
      const words = text.split(/\s+/).filter(Boolean);
      const dur = ev.durMs ?? Math.max(350, words.length * 270);
      let start = ev.start ?? at - 285 - dur;
      if (start < now()) {
        start = now();
        at = start + dur + 285;
      }
      await until(start);
      ctx.mark('speechStart', text);
      agent.speechStarted();
      const pauses = new Map((ev.pauses ?? []).map((p) => [p.afterWords, p.ms]));
      let t = start;
      const per = dur / Math.max(1, words.length);
      let extra = 0;
      for (let i = 1; i <= words.length; i++) {
        t = start + i * per + extra;
        await until(t);
        const part = words.slice(0, i).join(' ');
        if (i < words.length) agent.speechPartial(part);
        if (pauses.has(i) && i < words.length) {
          // A mid-sentence pause long enough for a tentative end of speech, then the user goes on.
          await until(t + 130);
          if (ctx.settings.speculate) agent.speechTentative?.(part);
          ctx.mark('tentative', part);
          extra += pauses.get(i);
          await until(start + i * per + extra);
        }
      }
      agent.speechPartial(text);
      const end = Math.max(t, at - 285);
      await until(end + 130);
      if (ctx.settings.speculate) agent.speechTentative?.(text);
      await until(end + 285);
      ctx.mark('final', text);
      ctx.requests.push({ t: now(), text, source: 'voice' });
      if (ev.marksStop) ctx.stopAt = desk.ms();
      if (ev.discard) agent.speechDiscarded();
      else agent.submit(text, 'voice');
    } else {
      await until(at);
      if (ev.type !== undefined) {
        ctx.mark('typed', ev.type);
        ctx.requests.push({ t: now(), text: ev.type, source: 'typed' });
        agent.submit(ev.type, 'typed');
      } else if (ev.noise !== undefined) {
        ctx.mark('noise', ev.noise);
        agent.speechStarted();
        if (ev.partial) {
          await sleep(200);
          agent.speechPartial(ev.partial);
        }
        await sleep(ev.durMs ?? 500);
        agent.speechDiscarded();
      } else if (ev.approve !== undefined || ev.deny !== undefined) {
        const ok = ev.approve !== undefined;
        const t1 = Date.now();
        let c = null;
        while (Date.now() - t1 < (ev.timeoutMs ?? 20000)) {
          const s = agent.getState();
          if (s.phase === 'confirm' && s.confirm) {
            c = s.confirm;
            break;
          }
          if (Date.now() - t1 > 3000 && isSettled(agent)) break;
          await sleep(30);
        }
        if (c) {
          await sleep(ev.thinkMs ?? 600);
          ctx.mark(ok ? 'approve' : 'deny', c.prompt);
          agent.resolveConfirm(c.id, ok);
        } else ctx.mark('noConfirmToAnswer', ok ? 'approve' : 'deny');
      } else if (ev.mouse !== undefined) {
        ctx.mark('userMouse', ev.focus ?? '');
        desk.userInput('mouse', ev.focus ? { focus: ev.focus } : undefined);
      } else if (ev.stop !== undefined) {
        ctx.mark('stop', '');
        ctx.stopAt = desk.ms();
        agent.stop();
      } else if (ev.resume !== undefined) {
        ctx.mark('resume', '');
        ctx.requests.push({ t: now(), text: '(resume)', source: 'resume' });
        agent.resume();
      } else if (ev.desk !== undefined) {
        ctx.mark('desk', ev.desk);
        deskAction(desk, ev);
      }
    }
    prev = at;
  }
}

function deskAction(desk, ev) {
  if (ev.desk === 'discordChannel') {
    const w = desk.z.find((x) => x.process === 'discord.exe');
    if (w) w.goto(ev.channel);
    desk.bump();
  }
  if (ev.desk === 'focus') {
    const w = desk.z.find((x) => x.process === ev.process);
    if (w) desk.setFg(w);
  }
}

function isSettled(agent) {
  const a = agent;
  const ph = a.getState().phase;
  return !a.task && !a.spec && ph !== 'thinking' && ph !== 'acting' && ph !== 'listening';
}

async function waitSettled(agent, desk, timeoutMs) {
  const t0 = Date.now();
  let quietSince = 0;
  while (Date.now() - t0 < timeoutMs) {
    if (isSettled(agent) && Date.now() - desk.lastChangeAt > 250 && !desk.pending.size) {
      if (!quietSince) quietSince = Date.now();
      if (Date.now() - quietSince > 300) return true;
    } else quietSince = 0;
    await sleep(40);
  }
  return false;
}

/* ------------------------------ one scenario ------------------------------- */

async function runScenario(live, sc, budget, renderer) {
  const settings = { ...live.DEFAULT_SETTINGS, tier: 'fastest', speakReplies: false, ...(sc.settings ?? {}) };
  const desk = new SimDesktop(sc.desktop ?? {}, { renderer });
  const stats = { sends: 0, paid: 0, cached: 0, interrupted: 0, inTok: 0, outTok: 0, escalations: 0, injected: 0, desync: false, blocked: null, fakeIdx: 0, turns: [] };
  const logLines = [];
  const log = {
    debug: (m, d) => VERBOSE && logLines.push(`DBG ${m}${d ? ' ' + JSON.stringify(d).slice(0, 300) : ''}`),
    info: (m) => logLines.push(`INF ${m}`),
    warn: (m, d) => logLines.push(`WRN ${m}${d ? ' ' + String(d).slice(0, 200) : ''}`),
    error: (m, d) => logLines.push(`ERR ${m}${d ? ' ' + String(d).slice(0, 200) : ''}`),
  };
  const factory = makeBackendFactory({ mode: FAKE ? 'fake' : 'real', realCreate: live.createBackend, budget, scenario: sc, stats, log, noCache: flag('no-cache') });
  const dataDir = mkdtempSync(join(tmpdir(), 'groot-replay-data-'));
  const agent = live.createAgent({ helper: desk, createBackend: factory, settings, log, userDataDir: dataDir });
  const timeline = [];
  const replies = [];
  const confirms = [];
  const ctx = { agent, desk, settings, requests: [], stopAt: null, aborted: false, T0: 0, mark: (k, v) => timeline.push({ t: desk.ms(), k, v }) };
  let lastPhase = '';
  agent.on((e) => {
    if (e.event !== 'state') return;
    const s = e.state;
    const t = desk.ms();
    if (s.phase !== lastPhase || s.status) timeline.push({ t, k: 'state', v: `${s.phase}${s.status ? ` | ${s.status}` : ''}${s.reply ? ` | reply: ${s.reply}` : ''}${s.error ? ` | error: ${s.error}` : ''}${s.confirm ? ` | confirm: ${s.confirm.prompt}` : ''}` });
    if (s.phase === 'confirm' && s.confirm && !confirms.some((c) => c.id === s.confirm.id)) confirms.push({ t, id: s.confirm.id, prompt: s.confirm.prompt });
    if ((s.phase === 'done' && s.reply && lastPhase !== 'done') || (s.phase === 'error' && lastPhase !== 'error')) {
      const req = [...ctx.requests].reverse().find((r) => r.t <= t + 5) ?? { t: 0, text: s.request ?? '' };
      const prevSame = replies[replies.length - 1];
      if (!(prevSame && prevSame.text === (s.reply ?? s.error) && t - prevSame.t < 300)) {
        replies.push({ t, reqT: req.t, request: s.request ?? req.text, text: s.reply ?? s.error ?? '', error: s.phase === 'error', ask: false });
      }
    }
    lastPhase = s.phase;
  });
  agent.activate();
  await sleep(sc.warmMs ?? 1200); // the panel was open (live screen cache, backend warm)
  desk.t0 = Date.now();
  ctx.T0 = desk.t0;
  const tStart = Date.now();
  let crashed = null;
  const hard = setTimeout(() => (ctx.aborted = true), sc.timeoutMs ?? 150000);
  try {
    await runEvents(sc, ctx);
    await waitSettled(agent, desk, sc.settleTimeoutMs ?? 60000);
    await sleep(300);
  } catch (e) {
    crashed = String(e?.stack ?? e);
  } finally {
    clearTimeout(hard);
  }
  const total = Date.now() - tStart;
  const st = agent.getState();
  // Mark which replies were questions (ask): the turn reply text starts with "ask".
  for (const r of replies) {
    const turn = [...stats.turns].reverse().find((x) => x.reply && x.reply.includes(r.text.slice(0, 30)));
    r.ask = !!turn && new RegExp(`(^|\\n)\\s*ask\\s+${r.text.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(turn.reply);
  }
  const R = {
    desk: desk.summary(),
    log: desk.log,
    replies,
    lastReply: replies.length ? replies[replies.length - 1].text : st.reply ?? '',
    confirms,
    phase: st.phase,
    error: st.error,
    calls: stats,
    stopAt: ctx.stopAt,
    timeline,
    requests: ctx.requests,
  };
  R.ttfas = ctx.requests.map((q, i) => {
    const next = ctx.requests[i + 1]?.t ?? Infinity;
    const a = desk.log.find((e) => e.t >= q.t && e.t < next && e.ok && !/^wait\b/.test(e.step));
    return a ? a.t - q.t : null;
  });
  const fails = crashed ? [`harness crash: ${crashed.split('\n')[0]}`] : evaluate(R, sc.expect);
  if (stats.blocked) fails.push(`budget: ${stats.blocked}`);
  const firstReq = ctx.requests[0];
  const firstAct = firstReq ? desk.log.find((e) => e.t >= firstReq.t && e.ok && !/^wait\b/.test(e.step)) : null;
  try {
    await agent.dispose();
  } catch {
    /* ignore */
  }
  rmSync(dataDir, { recursive: true, force: true });
  return {
    id: sc.id,
    source: sc.source,
    title: sc.title,
    pass: fails.length === 0,
    fails,
    calls: stats.sends,
    paid: stats.paid,
    cached: stats.cached,
    interrupted: stats.interrupted,
    escalations: stats.escalations,
    desync: stats.desync,
    ttfaMs: firstAct ? firstAct.t - firstReq.t : null,
    ttfas: R.ttfas,
    totalMs: total,
    inTok: stats.inTok,
    outTok: stats.outTok,
    renderMs: desk.renderMs,
    phase: st.phase,
    replies: replies.map((r) => ({ t: r.t, request: r.request, text: r.text, ask: r.ask, error: r.error })),
    confirms,
    timeline,
    desk: { front: R.desk.front, browser: R.desk.browser, discord: R.desk.discord, notepad: R.desk.notepad, events: R.desk.events, windows: R.desk.windows },
    log: desk.log,
    turns: stats.turns.map((t) => ({ n: t.n, source: t.source, img: t.img, ms: t.ms, ttft: t.ttft, interrupted: t.interrupted, error: t.error, sent: t.text.slice(0, 2500), reply: t.reply })),
    agentLog: logLines.filter((l) => /\[agent\]|WRN|ERR|escalat|barge/.test(l)).slice(-40),
  };
}

/* ------------------------------ main --------------------------------------- */

const live = await bundle();
const budget = new RunBudget({ maxCalls: Number(arg('max-calls', FAKE ? '100000' : '40')), budget: Number(arg('budget', '150')) });
const renderer = new Renderer();
const results = [];
console.log(`${scenarios.length} scenario(s) x${repeat}, model=${FAKE ? 'fake' : 'claude fastest (cached)'}; paid calls so far (all runs): ${paidSoFar()}/${budget.budget}`);
const pad = (s, n) => String(s ?? '-').slice(0, n).padEnd(n);
const padl = (s, n) => String(s ?? '-').slice(0, n).padStart(n);
console.log(`${pad('scenario', 34)} ${pad('result', 6)} ${padl('calls', 5)} ${padl('paid', 4)} ${padl('ttfa', 6)} ${padl('total', 7)} ${padl('in/out tok', 13)}  why`);
for (let rep = 0; rep < repeat; rep++) {
  for (const sc of scenarios) {
    if (budget.stop) {
      results.push({ id: sc.id, pass: false, skipped: true, fails: [`not run: ${budget.stop}`] });
      continue;
    }
    let r;
    try {
      r = await runScenario(live, sc, budget, renderer);
    } catch (e) {
      r = { id: sc.id, pass: false, fails: [`harness error: ${e?.message ?? e}`], calls: 0 };
    }
    r.rep = rep;
    results.push(r);
    console.log(`${pad(sc.id, 34)} ${pad(r.pass ? 'PASS' : 'FAIL', 6)} ${padl(r.calls, 5)} ${padl(r.paid, 4)} ${padl(r.ttfaMs, 6)} ${padl(r.totalMs, 7)} ${padl(`${r.inTok ?? 0}/${r.outTok ?? 0}`, 13)}  ${r.pass ? '' : r.fails.join(' || ').slice(0, 220)}`);
    if (budget.stop) console.log(`STOP: ${budget.stop}`);
  }
}
renderer.dispose();

const ran = results.filter((r) => !r.skipped);
const passN = ran.filter((r) => r.pass).length;
const paidRun = ran.reduce((a, r) => a + (r.paid ?? 0), 0);
console.log(`\n${passN}/${ran.length} passed (${ran.length ? Math.round((100 * passN) / ran.length) : 0}%). Model calls: ${ran.reduce((a, r) => a + (r.calls ?? 0), 0)} (paid this run ${paidRun}, cached ${ran.reduce((a, r) => a + (r.cached ?? 0), 0)}). Paid so far (all runs): ${paidSoFar()}/${budget.budget}.${budget.stop ? ` STOPPED: ${budget.stop}` : ''}`);
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
mkdirSync(join(ROOT, 'qa', 'results'), { recursive: true });
const outFile = join(ROOT, 'qa', 'results', `${stamp}${FAKE ? '-fake' : ''}${arg('label') ? `-${arg('label')}` : ''}.json`);
writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), fake: FAKE, label: arg('label') ?? null, passed: passN, ran: ran.length, paidRun, paidTotal: paidSoFar(), stop: budget.stop, results }, null, 1));
console.log(`results: ${outFile}`);
process.exit(0);
