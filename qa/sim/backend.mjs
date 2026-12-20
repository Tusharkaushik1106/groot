// Groot QA sandbox: the model backend seen by the agent.
//  - real mode: the live createBackend('claude') at the fastest tier, behind a reply cache keyed by the
//    exact conversation (system prompt + every earlier turn + this turn, images by hash). A rerun with
//    nothing changed makes no model call. Every paid call is appended to qa/.cache/calls.jsonl and counted
//    against a hard budget shared by all runs.
//  - fake mode: scripted replies from the scenario (free plumbing tests).
// Escalation to bigger tiers is refused (budget rule: fastest tier only); the agent then keeps going on
// the fast model, and the scenario records that it tried.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = join(HERE, '..', '.cache');
const REPLIES = join(CACHE_DIR, 'replies');
export const LEDGER = join(CACHE_DIR, 'calls.jsonl');

const sha = (s) => createHash('sha256').update(s).digest('hex');
const imgHash = (img) => (img ? sha(img.base64).slice(0, 16) : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function paidSoFar() {
  if (!existsSync(LEDGER)) return 0;
  return readFileSync(LEDGER, 'utf8').split('\n').filter((l) => l.trim()).length;
}

/** Shared across one run. */
export class RunBudget {
  constructor({ maxCalls, budget }) {
    this.maxCalls = maxCalls;
    this.budget = budget;
    this.paidRun = 0;
    this.stop = null; // set on rate limit / auth failure: no more real calls this run
  }
  canPay() {
    if (this.stop) return `stopped: ${this.stop}`;
    if (this.paidRun >= this.maxCalls) return `--max-calls ${this.maxCalls} reached`;
    if (paidSoFar() >= this.budget) return `session budget ${this.budget} reached`;
    return null;
  }
}

export function makeBackendFactory({ mode, realCreate, budget, scenario, stats, log, noCache }) {
  return (id, opts) => new ReplayBackend({ mode, realCreate, budget, scenario, stats, log: opts?.log ?? log, noCache });
}

class ReplayBackend {
  constructor(o) {
    this.id = 'claude';
    this.o = o;
    this.history = [];
    this.real = null;
    this.realSynced = 0;
    this.inflight = null;
    this.opts = null;
  }
  get resolvedModel() {
    return this.real?.resolvedModel ?? (this.o.mode === 'fake' ? 'fake-model' : 'haiku (sandbox)');
  }
  async available() {
    return { ok: true, version: 'sandbox', auth: 'subscription' };
  }
  async models() {
    return [{ id: 'haiku', label: 'Haiku', tier: 'fastest' }];
  }
  async open(opts) {
    if (opts.tier !== 'fastest' || opts.model) {
      this.o.stats.escalations++;
      throw new Error(`sandbox: tier ${opts.tier}${opts.model ? ` / model ${opts.model}` : ''} refused (fastest tier only)`);
    }
    this.opts = { ...opts };
    this.history = [];
    this.realSynced = 0;
  }
  async warm() {
    // Pre-spawn the real CLI process (no model call) so a cache miss is as fast as in the app.
    if (this.o.mode === 'real' && !this.real && this.opts) {
      try {
        await this.ensureReal();
      } catch {
        /* the send will report it */
      }
    }
  }
  async ensureReal() {
    if (this.real) return this.real;
    const b = this.o.realCreate('claude', { log: this.o.log });
    this.real = b;
    await b.open({ system: this.opts.system, tier: 'fastest' });
    return b;
  }
  key(input) {
    return sha(
      JSON.stringify({
        tier: 'fastest',
        system: sha(this.opts.system),
        hist: this.history.map((h) => [h.text, h.img, h.interrupted ? '<interrupted>' : h.reply]),
        text: input.text,
        img: imgHash(input.image),
      }),
    ).slice(0, 40);
  }

  async send(input, onDelta) {
    if (!this.opts) throw new Error('open() first');
    if (this.inflight) throw new Error('send already in flight');
    const st = this.o.stats;
    const n = st.sends++;
    const key = this.key(input);
    const flight = { interrupted: false, wake: null };
    this.inflight = flight;
    const turn = { n, t: Date.now(), text: input.text, img: !!input.image, key, source: '', reply: '', ms: 0, ttft: -1 };
    st.turns.push(turn);
    let r;
    try {
      const fault = (this.o.scenario.backendFault ?? []).find((f) => f.call === n + 1);
      const cachedFile = join(REPLIES, `${key}.json`);
      if (fault) {
        turn.source = 'fault';
        await this.wait(flight, fault.afterMs ?? 400);
        if (fault.text) onDelta(fault.text);
        r = { text: fault.text ?? '', interrupted: false, firstTokenMs: -1, totalMs: fault.afterMs ?? 400, error: fault.error };
      } else if (this.o.mode === 'fake') {
        turn.source = 'fake';
        r = await this.fake(input, n, onDelta, flight);
      } else if (!this.o.noCache && existsSync(cachedFile)) {
        turn.source = 'cache';
        st.cached++;
        r = await this.replay(JSON.parse(readFileSync(cachedFile, 'utf8')), onDelta, flight);
      } else {
        const why = this.o.budget.canPay();
        if (why) {
          turn.source = 'blocked';
          st.blocked = why;
          r = { text: '', interrupted: false, firstTokenMs: -1, totalMs: 0, error: { code: 'unknown', message: `sandbox: no model call made (${why})` } };
        } else {
          turn.source = 'paid';
          r = await this.paid(input, onDelta, flight, key);
        }
      }
    } finally {
      this.inflight = null;
    }
    turn.reply = r.text;
    turn.ms = r.totalMs;
    turn.ttft = r.firstTokenMs;
    turn.interrupted = r.interrupted;
    turn.error = r.error?.code ?? null;
    if (r.usage) {
      st.inTok += r.usage.inputTokens ?? 0;
      st.outTok += r.usage.outputTokens ?? 0;
    }
    if (r.interrupted) st.interrupted++;
    this.history.push({ text: input.text, img: imgHash(input.image), reply: r.text, interrupted: !!r.interrupted });
    return r;
  }

  wait(flight, ms) {
    return new Promise((res) => {
      const t = setTimeout(res, ms);
      flight.wake = () => {
        clearTimeout(t);
        res();
      };
    });
  }

  /** Streams a recorded reply with its recorded timing; honours interrupt(). */
  async replay(rec, onDelta, flight) {
    const t0 = Date.now();
    const ft = Math.max(50, rec.firstTokenMs > 0 ? rec.firstTokenMs : 600);
    await this.wait(flight, ft);
    let sent = '';
    if (!flight.interrupted) {
      const text = rec.text;
      const chunks = Math.max(1, Math.ceil(text.length / 12));
      const per = Math.max(0, (rec.totalMs - ft) / chunks);
      for (let i = 0; i < chunks && !flight.interrupted; i++) {
        const c = text.slice(i * 12, (i + 1) * 12);
        onDelta(c);
        sent += c;
        if (i < chunks - 1 && per > 0) await this.wait(flight, per);
      }
    }
    return { text: sent, interrupted: flight.interrupted, firstTokenMs: sent ? ft : -1, totalMs: Date.now() - t0, usage: flight.interrupted ? undefined : rec.usage };
  }

  async fake(input, n, onDelta, flight) {
    const script = this.o.scenario.fake ?? [];
    let spec = null;
    for (const s of script) {
      if (typeof s === 'object' && s.match && new RegExp(s.match, 'i').test(input.text) && !s._used) {
        spec = s;
        if (s.once) s._used = true;
        break;
      }
    }
    if (!spec) {
      const plain = script.filter((s) => typeof s === 'string');
      spec = plain.length ? plain[Math.min(this.o.stats.fakeIdx++, plain.length - 1)] : 'done Okay (fake model).';
    }
    const text = typeof spec === 'string' ? spec : spec.reply;
    return this.replay({ text, firstTokenMs: 300, totalMs: 300 + text.length * 3, usage: { inputTokens: Math.ceil(input.text.length / 3.6) + (input.image ? 1200 : 0), outputTokens: Math.ceil(text.length / 3.6) } }, onDelta, flight);
  }

  async paid(input, onDelta, flight, key) {
    const st = this.o.stats;
    const b = await this.ensureReal();
    if (this.realSynced < this.history.length) {
      const ok = await injectHistory(b, this.history.slice(this.realSynced)).catch(() => false);
      st.injected += this.history.length - this.realSynced;
      if (!ok) st.desync = true;
      this.realSynced = this.history.length;
    }
    flight.real = true;
    const r = await b.send(input, onDelta);
    this.realSynced = this.history.length + 1;
    st.paid++;
    this.o.budget.paidRun++;
    mkdirSync(CACHE_DIR, { recursive: true });
    appendFileSync(LEDGER, JSON.stringify({ at: new Date().toISOString(), scenario: this.o.scenario.id, key, ms: r.totalMs, ttft: r.firstTokenMs, error: r.error?.code ?? null, interrupted: r.interrupted, model: b.resolvedModel ?? null }) + '\n');
    if (r.error?.code === 'rate_limit' || r.error?.code === 'auth') this.o.budget.stop = `${r.error.code}: ${r.error.message}`;
    if (!r.error && !r.interrupted && r.text) {
      mkdirSync(REPLIES, { recursive: true });
      writeFileSync(join(REPLIES, `${key}.json`), JSON.stringify({ text: r.text, firstTokenMs: r.firstTokenMs, totalMs: r.totalMs, usage: r.usage, model: b.resolvedModel, at: new Date().toISOString() }, null, 1));
    }
    return r;
  }

  async interrupt() {
    const f = this.inflight;
    if (!f) return;
    f.interrupted = true;
    f.wake?.();
    if (f.real && this.real) await this.real.interrupt().catch(() => {});
  }
  async reset() {
    if (this.inflight) await this.interrupt();
    this.history = [];
    this.realSynced = 0;
    if (this.real) await this.real.reset().catch(() => {});
  }
  async close() {
    const b = this.real;
    this.real = null;
    if (b) await b.close().catch(() => {});
  }
}

/**
 * Replays earlier (cached) turns into a fresh real Claude conversation without model calls
 * (stream-json `shouldQuery: false`), the technique scripts/eval-run.mjs uses. Reaches into the
 * backend's private process handle, so it is defensive: false when it cannot.
 */
async function injectHistory(b, entries) {
  try {
    await b.proc?.ready;
    const child = b.proc?.child?.proc;
    if (!child?.stdin) return false;
    for (const h of entries) {
      const content = [{ type: 'text', text: h.text }];
      // The CLI may answer a shouldQuery:false message with a `result`; swallow it so it cannot end the next real turn.
      await new Promise((resolve) => {
        const orig = b.onResult;
        const timer = setTimeout(() => {
          b.onResult = orig;
          resolve();
        }, 6000);
        b.onResult = () => {
          clearTimeout(timer);
          b.onResult = orig;
          resolve();
        };
        child.stdin.write(JSON.stringify({ type: 'user', shouldQuery: false, message: { role: 'user', content } }) + '\n');
      });
      if (h.reply) child.stdin.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: h.reply }] } }) + '\n');
      await sleep(30);
    }
    return true;
  } catch {
    return false;
  }
}
