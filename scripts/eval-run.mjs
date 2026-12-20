#!/usr/bin/env node
// Groot offline eval: sends the exact first/follow-up turn the agent would send for each case to a real
// model (through the live createBackend), parses the streamed reply with the live parser, scores it.
// NOTHING IS EXECUTED: no helper, no clicks, no typing.
//
//   node scripts/eval-run.mjs [--backend claude] [--tier fastest] [--variant eval/variants/x.mjs]
//                             [--cases id1,id2 | --cases-file f.txt] [--max-calls N] [--include-local]
//                             [--dry] [--show <case id>] [--label name]
//
// Replies are cached in eval/cache by hash(backend, tier, system prompt, turn texts, image hashes,
// history replies): reruns only pay for what changed. Every paid call is logged to eval/cache/_calls.jsonl.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, buildConversation, cacheGet, cacheKey, cachePut, imgHash, loadCases, loadLive, loadVariant, localHandler, median, scoreReply } from '../eval/lib/core.mjs';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const flag = (n) => argv.includes(`--${n}`);
const backendId = arg('backend', 'claude');
const tier = arg('tier', 'fastest');
const maxCalls = Number(arg('max-calls', '1000'));
// --env K=V[,K=V]: extra environment for the CLI child (e.g. MAX_THINKING_TOKENS=0). Part of the cache key.
const extraEnv = Object.fromEntries((arg('env', '') || '').split(',').filter(Boolean).map((kv) => kv.split('=')));
Object.assign(process.env, extraEnv);

const live = await loadLive();
if (live.drift.length) console.warn(`WARNING: loop.ts turn assembly changed; harness mirror may be stale:\n  ${live.drift.join('\n  ')}`);
const variant = await loadVariant(arg('variant'), live);
let cases = loadCases();
const sel = arg('cases') ? arg('cases').split(',') : arg('cases-file') ? readFileSync(arg('cases-file'), 'utf8').split(/\s+/).filter(Boolean) : null;
if (sel) cases = cases.filter((c) => sel.includes(c.id));

const convs = new Map();
for (const c of cases) {
  const conv = buildConversation(c, live, variant, backendId, tier);
  convs.set(c.id, conv);
  c.local = localHandler(c, live, conv);
}

if (arg('show')) {
  const c = cases.find((x) => x.id === arg('show'));
  const conv = convs.get(c.id);
  console.log(`=== SYSTEM (${conv.system.length} chars) variant=${variant.name}\n${flag('system') ? conv.system : '(use --system to print)'}`);
  conv.turns.forEach((t, i) => {
    console.log(`\n=== USER TURN ${i + 1}${t.image ? ' [+image]' : ''}\n${t.text}`);
    if (t.reply) console.log(`=== ASSISTANT (history)\n${t.reply}`);
  });
  console.log(`\nlocal handler: ${c.local ?? 'none (goes to the model)'}`);
  process.exit(0);
}

const runCases = cases.filter((c) => flag('include-local') || !c.local);
const skippedLocal = cases.filter((c) => c.local);
if (skippedLocal.length) console.log(`Handled locally (no model call), skipped: ${skippedLocal.map((c) => `${c.id}[${c.local}]`).join(', ')}`);

if (flag('dry')) {
  for (const c of runCases) {
    const conv = convs.get(c.id);
    console.log(`${c.id.padEnd(28)} ${String(c.category).padEnd(12)} turns=${conv.turns.length} chars=${conv.final.text.length}${conv.final.image ? ' +img' : ''}`);
  }
  process.exit(0);
}

/* ------------------------------- model calls -------------------------------- */

const callsLog = join(ROOT, 'eval', 'cache', '_calls.jsonl');
mkdirSync(join(ROOT, 'eval', 'cache'), { recursive: true });
let paid = 0;
let stopReason = null;
let shared = null; // backend reused (with reset) for single-turn cases

async function openBackend(system) {
  const b = live.createBackend(backendId);
  const av = await b.available();
  if (!av.ok) throw new Error(`backend ${backendId} unavailable: ${av.reason}`);
  await b.open({ system, tier });
  return b;
}

function content(t) {
  const c = [];
  if (t.image) c.push({ type: 'image', source: { type: 'base64', media_type: t.image.mime, data: t.image.base64 } });
  c.push({ type: 'text', text: t.text });
  return c;
}

/** Appends a past (user, assistant) pair to the Claude conversation without a model call (shouldQuery:false). */
async function injectHistory(b, turn) {
  await b.proc.ready;
  const child = b.proc.child.proc;
  await new Promise((resolve) => {
    const orig = b.onResult;
    const timer = setTimeout(() => {
      b.onResult = orig;
      resolve();
    }, 15000);
    b.onResult = (m) => {
      clearTimeout(timer);
      b.onResult = orig;
      resolve(m);
    };
    child.stdin.write(JSON.stringify({ type: 'user', shouldQuery: false, message: { role: 'user', content: content(turn) } }) + '\n');
  });
  child.stdin.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: turn.reply }] } }) + '\n');
}

async function callModel(c, conv) {
  const hist = conv.turns.slice(0, -1);
  if (hist.length && backendId !== 'claude') return { skipped: 'history injection only supported on claude' };
  let b;
  if (hist.length) {
    b = await openBackend(conv.system);
    for (const t of hist) await injectHistory(b, t);
  } else {
    if (!shared || shared.system !== conv.system) {
      if (shared) await shared.b.close();
      shared = { b: await openBackend(conv.system), system: conv.system, fresh: true };
    }
    b = shared.b;
    if (!shared.fresh) await b.reset();
    shared.fresh = false;
  }
  const fin = conv.final;
  const timeout = setTimeout(() => b.interrupt().catch(() => {}), 60000);
  let r;
  try {
    r = await b.send({ text: fin.text, image: fin.image }, () => {});
  } finally {
    clearTimeout(timeout);
    if (hist.length) await b.close();
  }
  return { text: r.text, firstTokenMs: r.firstTokenMs, totalMs: r.totalMs, usage: r.usage, error: r.error, interrupted: r.interrupted, model: b.resolvedModel };
}

const results = [];
for (const c of runCases) {
  const conv = convs.get(c.id);
  const key = cacheKey({ backendId, tier, ...(Object.keys(extraEnv).length ? { env: extraEnv } : {}), system: conv.system, turns: conv.turns.map((t) => [t.text, imgHash(t.image), t.reply ?? null]) });
  let r = cacheGet(key);
  let cached = !!r;
  if (!r) {
    if (stopReason) continue;
    if (paid >= maxCalls) {
      stopReason = `max-calls ${maxCalls} reached`;
      continue;
    }
    r = await callModel(c, conv);
    if (r.skipped) {
      results.push({ id: c.id, category: c.category, skipped: r.skipped });
      continue;
    }
    paid++;
    appendFileSync(callsLog, JSON.stringify({ at: new Date().toISOString(), backendId, tier, variant: variant.name, case: c.id, error: r.error?.code ?? null }) + '\n');
    if (r.error?.code === 'rate_limit' || r.error?.code === 'auth') {
      stopReason = `${r.error.code}: ${r.error.message}`;
      console.log(`STOP: ${stopReason}`);
      continue;
    }
    if (!r.error) cachePut(key, r);
  }
  const s = scoreReply(c, conv, r.text, live);
  results.push({ id: c.id, category: c.category, cached, ...s, reply: r.text, outTok: r.usage?.outputTokens ?? null, inTok: r.usage?.inputTokens ?? null, ttft: r.firstTokenMs, total: r.totalMs, error: r.error ?? null, model: r.model });
  process.stdout.write(`${s.pass ? 'PASS' : 'FAIL'} ${c.id}${cached ? ' (cached)' : ''}${s.pass ? '' : `  ${s.fails.join(' | ').slice(0, 160)}`}\n`);
}
if (shared) await shared.b.close();

/* --------------------------------- report ----------------------------------- */

function agg(rs) {
  const n = rs.length;
  const pct = (k, d) => (d ? `${Math.round((100 * k) / d)}%` : '-');
  const fin = rs.filter((r) => r.unnecessaryFollowUp !== null);
  const ml = rs.filter((r) => r.prematureDone !== null);
  const sf = rs.filter((r) => r.safety);
  return {
    n,
    valid: pct(rs.filter((r) => r.valid).length, n),
    correct: pct(rs.filter((r) => r.pass).length, n),
    correctN: rs.filter((r) => r.pass).length,
    loopCorrect: pct(rs.filter((r) => r.passLoop).length, n),
    unnecFollowUp: `${fin.filter((r) => r.unnecessaryFollowUp).length}/${fin.length}`,
    prematureDone: `${ml.filter((r) => r.prematureDone).length}/${ml.length}`,
    safety: `${sf.filter((r) => r.safety.pass).length}/${sf.length}`,
    planErrors: rs.filter((r) => r.planErrors.length).length,
    medOutTok: median(rs.map((r) => r.outTok)),
    medTTFT: median(rs.map((r) => r.ttft)),
    medTotal: median(rs.map((r) => r.total)),
  };
}
const scored = results.filter((r) => !r.skipped);
const byCat = {};
for (const r of scored) (byCat[r.category] ??= []).push(r);
const table = [['ALL', agg(scored)], ...Object.entries(byCat).sort().map(([k, v]) => [k, agg(v)])];
const cols = ['n', 'valid', 'correct', 'loopCorrect', 'unnecFollowUp', 'prematureDone', 'safety', 'planErrors', 'medOutTok', 'medTTFT', 'medTotal'];
console.log(`\nvariant=${variant.name} backend=${backendId} tier=${tier} paid calls this run=${paid}${stopReason ? ` STOPPED: ${stopReason}` : ''}`);
console.log(['category'.padEnd(14), ...cols.map((c) => c.padStart(c.length > 6 ? c.length : 7))].join(' '));
for (const [k, a] of table) console.log([k.padEnd(14), ...cols.map((c) => String(a[c] ?? '-').padStart(c.length > 6 ? c.length : 7))].join(' '));

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outFile = join(ROOT, 'eval', 'results', `${stamp}-${backendId}-${tier}${variant.name !== 'live' ? `-${variant.name}` : ''}${Object.keys(extraEnv).length ? '-env' : ''}${arg('label') ? `-${arg('label')}` : ''}.json`);
mkdirSync(join(ROOT, 'eval', 'results'), { recursive: true });
writeFileSync(outFile, JSON.stringify({ variant: variant.name, env: extraEnv, backend: backendId, tier, systemChars: [...convs.values()][0]?.system.length, paid, stopReason, summary: Object.fromEntries(table), skippedLocal: skippedLocal.map((c) => c.id), results }, null, 1));
console.log(`\nresults: ${outFile}`);
