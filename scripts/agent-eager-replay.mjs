#!/usr/bin/env node
// Eager-clause replays on the QA sandbox's SIMULATED desktop (qa/sim): nothing touches the real
// desktop or microphone. Streams each sentence word by word as live partials (like the voice owner
// will), then the final, and measures when the first action lands: from the moment the first clause
// became complete, and from the final transcript. Each scenario also runs with eager off.
//
//   node scripts/agent-eager-replay.mjs                fake model (scripted replies, 300 ms first token)
//   node scripts/agent-eager-replay.mjs --real N       real fastest-tier model, at most N paid calls
//   options: --only id1,id2  --modes on|off|both  --budget N (sandbox ledger total, default 150)  --stable (partials carry stableChars: all but the newest word)  --verbose
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SimDesktop } from '../qa/sim/desktop.mjs';
import { RunBudget, makeBackendFactory } from '../qa/sim/backend.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const flag = (n) => argv.includes(`--${n}`);
const REAL = arg('real', null);
const STABLE = flag('stable');
const VERBOSE = flag('verbose');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WORD_MS = 270; // speaking pace used by the replay sandbox

const SCENARIOS = [
  {
    id: 'eager-pause',
    title: 'the real session: "groot open discord", pause, 1 s later "and go to general chat" (Discord not running)',
    desktop: { windows: [{ app: 'notepad' }] },
    say: 'groot open discord',
    nameAt: 3,
    pauseMs: 700,
    then: { afterMs: 1000, say: 'and go to general chat' },
    fake: [{ match: 'general', reply: 'check Discord' }, 'done ok'],
    check: (d, r) => [
      ['Discord in front, #general-chat', d.fgWin()?.process === 'discord.exe' && /general-chat/.test(d.fgWin()?.title() ?? '')],
      ['one launch', d.log.filter((e) => /^launch/.test(String(e.step))).length === 1],
    ],
  },
  {
    id: 'eager-stream',
    title: 'open discord and go to general chat and write hello team (Discord running, minimized)',
    desktop: { windows: [{ app: 'notepad' }, { app: 'discord', minimized: true }] },
    say: 'open discord and go to general chat and write hello team',
    nextAt: 4,
    fake: [{ match: 'write hello team', reply: 'type "hello team"\ndone Wrote "hello team" in #general-chat.' }, 'done ok'],
    check: (d, r) => [
      ['Discord in front, #general-chat', d.fgWin()?.process === 'discord.exe' && /general-chat/.test(d.fgWin()?.title() ?? '')],
      ['draft is "hello team" (typed once)', d.typed.filter((x) => /hello team/.test(x.text ?? x)).length === 1],
      ['first action before the final', r.eager ? r.firstAction < r.final : true],
    ],
  },
  {
    id: 'eager-retraction',
    title: 'open notes no wait open discord and go to memes',
    desktop: { windows: [{ app: 'brave', tabs: ['https://stream.example/'] }, { app: 'discord', minimized: true }] },
    say: 'open notes no wait open discord and go to memes',
    fake: ['open Discord\ndone Opened Discord.', 'done ok'],
    check: (d, r) => [
      ['Notepad never opened', !d.z.some((w) => w.process === 'notepad.exe')],
      ['nothing ran before the final', r.firstAction === null || r.firstAction >= r.final],
    ],
  },
  {
    id: 'eager-risky',
    title: 'select notes.txt and click delete and open notepad (Explorer): Delete waits for the final',
    desktop: { windows: [{ app: 'explorer' }] },
    say: 'select notes.txt and click delete and open notepad',
    approve: true,
    fake: ['done ok'],
    check: (d, r) => [
      ['delete happened after the final', r.riskyAt !== null && r.riskyAt >= r.final],
      ['an approval was asked (review=risky)', r.confirms > 0],
      ['select ran before the final', r.eager ? r.firstAction < r.final : true],
    ],
    risky: 'deleted',
    nextAt: 4,
  },
  {
    id: 'eager-never',
    title: 'review=never: open discord and go to general chat and send hi everyone',
    settings: { review: 'never' },
    desktop: { windows: [{ app: 'notepad' }, { app: 'discord', minimized: true }] },
    say: 'open discord and go to general chat and send hi everyone',
    nextAt: 4,
    fake: [{ match: 'send hi everyone', reply: 'type "hi everyone"\nconfirm Send "hi everyone" to #general-chat?\nkey enter\ndone Sent.' }, 'done ok'],
    check: (d, r) => [
      ['no approval asked', r.confirms === 0],
      ['message sent', d.events.some((e) => e.kind === 'sent')],
    ],
  },
];

async function bundle() {
  const work = mkdtempSync(join(tmpdir(), 'groot-eager-'));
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
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: out, logLevel: 'silent', external: ['electron'] });
  const mod = await import(pathToFileURL(out).href);
  process.on('exit', () => rmSync(work, { recursive: true, force: true }));
  return mod;
}

function isSettled(agent) {
  const ph = agent.getState().phase;
  return !agent.task && !agent.spec && ph !== 'thinking' && ph !== 'acting' && ph !== 'listening';
}

async function runOne(live, sc, eager, budget) {
  const settings = { ...live.DEFAULT_SETTINGS, tier: 'fastest', speakReplies: false, eager, ...(sc.settings ?? {}) };
  const desk = new SimDesktop(sc.desktop, {});
  const scenario = { ...sc };
  const stats = { sends: 0, paid: 0, cached: 0, interrupted: 0, inTok: 0, outTok: 0, escalations: 0, injected: 0, desync: false, blocked: null, fakeIdx: 0, turns: [] };
  const logs = [];
  const log = {
    debug: (m, d) => VERBOSE && logs.push(`${desk.ms()} DBG ${m}${d ? ' ' + JSON.stringify(d).slice(0, 200) : ''}`),
    info: (m) => logs.push(`${desk.ms()} ${m}`),
    warn: (m) => logs.push(`${desk.ms()} WRN ${m}`),
    error: (m, d) => logs.push(`${desk.ms()} ERR ${m} ${d ?? ''}`),
  };
  const factory = makeBackendFactory({ mode: REAL ? 'real' : 'fake', realCreate: live.createBackend, budget, scenario, stats, log, noCache: false });
  const agent = live.createAgent({ helper: desk, createBackend: factory, settings, log, userDataDir: mkdtempSync(join(tmpdir(), 'groot-eager-data-')) });
  agent.activate();
  await sleep(400);
  let confirms = 0;
  const unsub = agent.on((e) => {
    if (e.event === 'state' && e.state.phase === 'confirm' && e.state.confirm) {
      confirms++;
      if (sc.approve) {
        const id = e.state.confirm.id;
        setTimeout(() => agent.resolveConfirm(id, true), 300);
      }
    }
  });
  const words = sc.say.split(' ');
  const t0 = desk.ms();
  const nLog = desk.log.length;
  agent.speechStarted();
  let clauseComplete = null;
  let spokenComplete = null;
  let nameHeard = null;
  for (let i = 1; i <= words.length; i++) {
    await sleep(WORD_MS);
    const part = words.slice(0, i).join(' ');
    const stableChars = STABLE ? (i < words.length ? words.slice(0, i - 1).join(' ').length + (i > 1 ? 1 : 0) : part.length) : undefined;
    agent.speechPartial(part, stableChars);
    if (i === sc.nextAt) spokenComplete = desk.ms();
    if (i === sc.nameAt) nameHeard = desk.ms();
  }
  await sleep(sc.pauseMs ?? 285);
  const final = desk.ms();
  agent.submit(sc.say, 'voice');
  if (sc.then) {
    // The user's real case: a pause after the app name, then the rest as a second utterance.
    await sleep(sc.then.afterMs);
    agent.speechStarted();
    const w2 = sc.then.say.split(' ');
    for (let i = 1; i <= w2.length; i++) {
      await sleep(WORD_MS);
      agent.speechPartial(w2.slice(0, i).join(' '));
    }
    await sleep(285);
    agent.submit(sc.then.say, 'voice');
  }
  const tEnd = Date.now() + 30000;
  let quiet = 0;
  while (Date.now() < tEnd) {
    await sleep(50);
    if (isSettled(agent) && !desk.pending.size) {
      if (!quiet) quiet = Date.now();
      if (Date.now() - quiet > 600) break;
    } else quiet = 0;
  }
  unsub();
  const acts = desk.log.slice(nLog).filter((e) => e.step && !/^snapshot|^wait/.test(String(e.step)));
  const firstAction = acts.length ? acts[0].t : null;
  const riskyAt = sc.risky ? desk.events.find((e) => e.kind === sc.risky)?.t ?? null : null;
  const eagerLine = logs.find((l) => /eager \w+ 1 /.test(l));
  const channelAt = desk.events.find((e) => e.kind === 'channel')?.t ?? null;
  // The first clause became complete when the first word of the second clause was spoken.
  const m = eagerLine ? / (\d+)ms into speech/.exec(eagerLine) : null;
  if (eagerLine) clauseComplete = Number(eagerLine.split(' ')[0]);
  const r = { eager, final, firstAction, riskyAt, confirms, clauseComplete, spokenComplete, nameHeard, channelAt, intoSpeech: m ? Number(m[1]) : null, t0, taskLogs: logs.filter((l) => /\[agent\] #/.test(l)) };
  r.checks = sc.check(desk, r).map(([n, ok]) => ({ n, ok: !!ok }));
  r.pass = r.checks.every((c) => c.ok);
  r.logs = logs;
  r.paid = stats.paid;
  await agent.dispose();
  return r;
}

const live = await bundle();
const budget = new RunBudget({ maxCalls: Number(REAL ?? 0) || 0, budget: Number(arg('budget', '150')) });
const MODES = arg('modes', 'both') === 'on' ? [true] : arg('modes', 'both') === 'off' ? [false] : [true, false];
let scs = SCENARIOS;
if (arg('only')) scs = scs.filter((s) => arg('only').split(',').includes(s.id));
console.log(`model=${REAL ? `real fastest (max ${REAL} calls)` : 'fake (300 ms first token)'}, partials every ${WORD_MS} ms${STABLE ? ' with stableChars' : ' (identical-leading-words rule)'}`);
let allPass = true;
let paid = 0;
for (const sc of scs) {
  for (const eager of MODES) {
    const r = await runOne(live, sc, eager, budget);
    paid += r.paid;
    // Eager off is the baseline: measured, not checked (its fake replies are written for the clauses).
    if (eager) allPass &&= r.pass;
    const fa = r.firstAction === null ? '-' : `${r.firstAction - r.final >= 0 ? '+' : ''}${r.firstAction - r.final}ms`;
    const fc = r.firstAction !== null && r.spokenComplete !== null ? `${r.firstAction - r.spokenComplete}ms` : '-';
    const fd = r.firstAction !== null && r.clauseComplete !== null ? `${r.firstAction - r.clauseComplete}ms` : '-';
    console.log(
      `${(eager ? (r.pass ? 'PASS' : 'FAIL') : 'base').padEnd(5)} ${sc.id.padEnd(17)} eager=${eager ? 'on ' : 'off'} firstAction vs final=${fa.padStart(8)}  vs clause spoken=${fc.padStart(6)}  vs clause dispatched=${fd.padStart(6)}` +
        (r.intoSpeech !== null ? `  (clause 1 dispatched ${r.intoSpeech}ms into speech)` : '') +
        (r.nameHeard !== null ? `  | first action vs app name heard=${r.firstAction === null ? '-' : r.firstAction - r.nameHeard}ms, channel open vs app name heard=${r.channelAt === null ? '-' : r.channelAt - r.nameHeard}ms` : ''),
    );
    if (eager) for (const c of r.checks) if (!c.ok) console.log(`      x ${c.n}`);
    if (sc.nameAt) for (const l of r.taskLogs) console.log(`      ${l.replace(/^d+ /, '').slice(0, 200)}`);
    if (VERBOSE || (!r.pass && eager)) for (const l of r.logs) console.log(`      ${l.slice(0, 220)}`);
  }
}
console.log(`paid calls: ${paid}`);
process.exit(allPass ? 0 : 1);
