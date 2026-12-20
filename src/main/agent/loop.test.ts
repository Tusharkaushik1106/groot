import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from './loop';
import { FakeHelper, scriptedFactory, sleep, type FakeEl, type Reply } from './testing/fakes';
import { DEFAULT_SETTINGS, type AgentEvent, type BarState, type Logger, type Settings, type TurnInput } from '../../shared/types';

const NOTEPAD: FakeEl[] = [
  { role: 'menuitem', name: 'File' },
  { role: 'menuitem', name: 'Edit' },
  { role: 'document', name: 'Text editor', flags: 'kfv', value: '' },
];
const SAVE_AS: FakeEl[] & { title?: string } = Object.assign(
  [
    { role: 'edit', name: 'File name:', flags: 'kfv', value: '*.txt' },
    { role: 'button', name: 'Save' },
    { role: 'button', name: 'Cancel' },
  ],
  { title: 'Save as' },
);
const MAIL: FakeEl[] = [
  { role: 'edit', name: 'To', flags: 'kv', value: 'maria@example.com' },
  { role: 'edit', name: 'Subject', flags: 'kv', value: 'Hi' },
  { role: 'button', name: 'Send' },
  { role: 'button', name: 'Discard draft' },
];

/** Finds the ref of an element in the latest turn text: "12 button Save". */
function refIn(input: TurnInput, role: string, name: string): number {
  const re = new RegExp(`^(\\d+) ${role} ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?: |$)`, 'm');
  const m = re.exec(input.text);
  if (!m) throw new Error(`no ${role} ${name} in:\n${input.text}`);
  return Number(m[1]);
}

interface Rig {
  agent: Agent;
  helper: FakeHelper;
  fac: ReturnType<typeof scriptedFactory>;
  events: AgentEvent[];
  states: BarState[];
  until(pred: (s: BarState) => boolean, ms?: number): Promise<BarState>;
  done(): Promise<BarState>;
  sends(): TurnInput[];
}

function rig(opts: { replies?: Reply[]; byTier?: Partial<Record<'fastest' | 'balanced' | 'smartest', Reply[]>>; settings?: Partial<Settings>; els?: FakeEl[]; title?: string; process?: string; ft?: number; tps?: number; dir?: string; contextBudget?: number; log?: Logger; openVerifyMs?: number } = {}): Rig {
  const helper = new FakeHelper({ snapshotMs: 3, treeMs: 2, actMs: 2, waitMs: 3 });
  helper.addWindow({ title: opts.title ?? 'Untitled - Notepad', process: opts.process ?? 'notepad.exe', els: opts.els ?? NOTEPAD });
  const fac = scriptedFactory(opts.byTier ?? { fastest: opts.replies ?? ['done ok'] }, { firstTokenMs: opts.ft ?? 15, tokensPerSec: opts.tps ?? 3000, charsPerToken: 4 });
  const settings: Settings = { ...DEFAULT_SETTINGS, ...opts.settings };
  const agent = new Agent({ helper, createBackend: fac.factory, settings, userDataDir: opts.dir ?? mkdtempSync(join(tmpdir(), 'groot-agent-')), ownPid: 1, contextBudget: opts.contextBudget, log: opts.log, openVerifyMs: opts.openVerifyMs ?? 1500 });
  const events: AgentEvent[] = [];
  const states: BarState[] = [];
  agent.on((e) => {
    events.push(e);
    if (e.event === 'state') states.push(e.state);
  });
  const until = async (pred: (s: BarState) => boolean, ms = 3000) => {
    const t0 = Date.now();
    for (;;) {
      const s = agent.getState();
      if (pred(s)) return s;
      if (Date.now() - t0 > ms) throw new Error(`timeout; state=${JSON.stringify(s)}`);
      await sleep(2);
    }
  };
  return {
    agent,
    helper,
    fac,
    events,
    states,
    until,
    done: async () => {
      await (agent as unknown as { chain: Promise<void> }).chain;
      return until((s) => ['done', 'error', 'idle', 'paused'].includes(s.phase) && !(agent as unknown as { task: unknown }).task);
    },
    sends: () => fac.created.flatMap((b) => b.inputs),
  };
}

test('fast path: no model call', async () => {
  const r = rig();
  r.agent.activate();
  await sleep(20);
  r.agent.submit('open calculator', 'typed');
  const s = await r.done();
  assert.equal(s.phase, 'done');
  assert.equal(s.reply, 'Opened Calculator.');
  assert.equal(r.sends().length, 0);
  assert.deepEqual(r.helper.steps.map((x) => x.t), ['launch']);
  assert.ok((s.lastLatencyMs ?? 999) < 100);
  await r.agent.dispose();
});

test('element fast path: click Save without the model', async () => {
  const r = rig({ els: SAVE_AS, title: 'Save as' });
  r.agent.activate();
  await sleep(20);
  r.agent.submit('click save', 'typed');
  const s = await r.done();
  assert.equal(s.reply, 'Clicked Save.');
  assert.equal(r.sends().length, 0);
  assert.equal(r.helper.steps[0].t, 'clickEl');
  await r.agent.dispose();
});

test('happy path: one turn ending in done, first action before the stream ends', async () => {
  const r = rig({ replies: ['type "Steam curls from the cup"\nkey ctrl+s\ndone Wrote and saved it. This trailing text is long enough to keep streaming for a while longer.'], tps: 200 });
  r.agent.activate();
  r.agent.submit('write a haiku about tea in this note and save', 'typed');
  const s = await r.done();
  assert.equal(s.phase, 'done');
  assert.equal(s.reply, 'Wrote and saved it. This trailing text is long enough to keep streaming for a while longer.');
  assert.equal(r.sends().length, 1);
  const first = r.sends()[0];
  assert.match(first.text, /^Request: write a haiku/m);
  assert.match(first.text, /Foreground: "Untitled - Notepad" \(notepad.exe\)/);
  assert.ok(first.image, 'first turn carries a screenshot');
  assert.deepEqual(r.helper.steps.map((x) => x.t), ['type', 'key']);
  assert.ok((s.lastLatencyMs ?? 9999) < 200, `latency ${s.lastLatencyMs}`);
  // status appeared before the first action (feedback never waits)
  const acting = r.states.findIndex((x) => x.phase === 'acting');
  assert.ok(acting >= 0);
  await r.agent.dispose();
});

test('multi-round with element ids and delta/full state', async () => {
  const r = rig({
    replies: [
      'key ctrl+shift+s\ncheck Save as',
      (inp) => `set ${refIn(inp, 'edit', 'File name:')} "notes.txt"\nclick ${refIn(inp, 'button', 'Save')}\ndone Saved as notes.txt.`,
    ],
  });
  r.helper.hooks.push((step, h) => {
    if (step.t === 'key' && step.chord === 'ctrl+shift+s') h.addWindow({ title: 'Save as', process: 'notepad.exe', els: SAVE_AS });
  });
  r.agent.submit('save this as notes.txt', 'typed');
  const s = await r.done();
  assert.equal(s.reply, 'Saved as notes.txt.');
  assert.equal(r.sends().length, 2);
  assert.match(r.sends()[1].text, /^Results:\nok key ctrl\+shift\+s/m);
  assert.match(r.sends()[1].text, /Foreground: "Save as"/);
  assert.ok(r.helper.waits.some((w) => w.untilWindow === 'Save as'));
  assert.deepEqual(r.helper.steps.map((x) => x.t), ['key', 'setValue', 'clickEl']);
  await r.agent.dispose();
});

test('action failure mid-stream stops the rest and reports it', async () => {
  const r = rig({
    els: [{ role: 'button', name: 'One' }, { role: 'button', name: 'Two' }, { role: 'button', name: 'Three' }],
    replies: [
      (inp) => `click ${refIn(inp, 'button', 'One')}\nclick ${refIn(inp, 'button', 'Two')}\nclick ${refIn(inp, 'button', 'Three')}\ntype "x"\ndone all good`,
      'done Could not click Two.',
    ],
    tps: 100,
  });
  r.helper.hooks.push((step, h) => {
    if (step.t === 'clickEl') {
      const w = h.fgWindow()!;
      if (w.els[step.id - 1]?.name === 'Two') return { ok: false, code: 'not_found', error: 'no such button' };
    }
  });
  r.agent.submit('click one two three', 'typed');
  const s = await r.done();
  assert.equal(s.reply, 'Could not click Two.');
  assert.equal(r.helper.steps.filter((x) => x.t === 'clickEl').length, 2);
  assert.ok(!r.helper.steps.some((x) => x.t === 'type'));
  const follow = r.sends()[1].text;
  assert.match(follow, /FAILED click \d+ \(not_found: no such button\)/);
  assert.ok(r.fac.created[0].interrupts >= 1, 'stream interrupted after the failure');
  assert.ok(r.sends()[1].image, 'failure turn carries a screenshot');
  await r.agent.dispose();
});

test('stale id: tells the model and sends a fresh full list', async () => {
  const r = rig({ replies: ['click 999\ndone x', 'done fine'] });
  r.agent.submit('do the thing', 'typed');
  await r.done();
  const follow = r.sends()[1].text;
  assert.match(follow, /FAILED click 999 \(element 999 was never listed\)/);
  assert.match(follow, /Elements:\n/);
  assert.equal(r.helper.steps.length, 0);
  await r.agent.dispose();
});

test('redirect mid-stream interrupts and continues in the same conversation', async () => {
  const r = rig({ replies: ['say working\nkey ctrl+a\nwait 200\nkey ctrl+c\ndone copied', 'done Switched to the other one.'], tps: 60 });
  r.agent.submit('copy everything', 'typed');
  await r.until((s) => s.phase === 'acting');
  await sleep(60);
  r.agent.submit('no, the other one', 'voice');
  const s = await r.until((x) => x.reply === 'Switched to the other one.');
  assert.equal(s.phase, 'done');
  assert.equal(r.fac.created.length, 1, 'same backend/conversation');
  assert.ok(r.fac.created[0].interrupts >= 1);
  assert.match(r.sends()[1].text, /interrupted the previous task/);
  assert.match(r.sends()[1].text, /Request: no, the other one/);
  assert.ok(!r.helper.steps.some((x) => x.t === 'key' && x.chord === 'ctrl+c'));
  await r.agent.dispose();
});

test('"stop" just stops', async () => {
  const r = rig({ replies: ['key ctrl+a\nwait 400\nkey delete\ndone gone'], tps: 200 });
  r.agent.submit('clear the document', 'typed');
  await r.until((s) => s.phase === 'acting');
  r.agent.submit('stop', 'voice');
  const s = await r.done();
  assert.equal(s.phase, 'idle');
  assert.ok(!r.helper.steps.some((x) => x.t === 'key' && x.chord === 'delete'));
  assert.equal(r.sends().length, 1);
  await r.agent.dispose();
});

test('user takeover pauses; resume continues with a note', async () => {
  const r = rig({ replies: ['key ctrl+a\nwait 300\nkey ctrl+c\ndone copied', 'key ctrl+c\ndone Copied after resuming.'], tps: 400 });
  r.agent.submit('copy everything', 'typed');
  await r.until(() => r.helper.armed && r.helper.steps.length >= 1);
  r.helper.emit({ event: 'userInput', kind: 'mouse', at: Date.now() });
  const p = await r.until((s) => s.phase === 'paused');
  assert.equal(p.phase, 'paused');
  await sleep(20);
  assert.ok(!r.helper.armed, 'watch disarmed when paused');
  assert.equal(r.helper.steps.filter((x) => x.t === 'key').length, 1);
  r.agent.resume();
  const s = await r.until((x) => x.reply === 'Copied after resuming.');
  assert.equal(s.phase, 'done');
  assert.match(r.sends()[1].text, /took over the mouse\/keyboard/);
  await r.agent.dispose();
});

test('confirm: model approval line -> approve continues exactly that action', async () => {
  const r = rig({ els: MAIL, title: 'Draft - Mail', process: 'olk.exe', settings: { showActions: true }, replies: [(inp) => `confirm Send the email to Maria?\nclick ${refIn(inp, 'button', 'Send')}\ndone Sent.`] });
  r.agent.submit('send it', 'typed');
  const c = await r.until((s) => s.phase === 'confirm');
  assert.equal(c.confirm!.prompt, 'Send the email to Maria?');
  assert.equal(r.helper.steps.length, 0);
  // feedback first: the target was highlighted before the prompt showed
  assert.ok(r.events.some((e) => e.event === 'overlay' && e.cmd.t === 'highlight'));
  r.agent.resolveConfirm(c.confirm!.id, true);
  const s = await r.done();
  assert.equal(s.reply, 'Sent.');
  assert.deepEqual(r.helper.steps.map((x) => x.t), ['clickEl']);
  await r.agent.dispose();
});

test('confirm: local risk table catches a click the model did not flag; deny cancels and tells the model', async () => {
  const r = rig({ els: MAIL, title: 'Draft - Mail', process: 'olk.exe', replies: [(inp) => `click ${refIn(inp, 'button', 'Send')}\ndone Sent.`, 'done ok'] });
  r.agent.submit('finish this up', 'typed');
  const c = await r.until((s) => s.phase === 'confirm');
  assert.match(c.confirm!.prompt, /Send/);
  r.agent.submit('no', 'voice');
  const s = await r.done();
  assert.equal(s.phase, 'done');
  assert.match(s.reply!, /cancelled/i);
  assert.equal(r.helper.steps.length, 0);
  r.agent.submit('what happened?', 'typed');
  await r.until((x) => x.reply === 'ok');
  assert.match(r.sends()[1].text, /The user declined/);
  await r.agent.dispose();
});

test('confirm: spoken "yes" approves; review=never skips; a stored always acts as risky', async () => {
  const r = rig({ els: MAIL, title: 'Draft - Mail', process: 'olk.exe', replies: [(inp) => `click ${refIn(inp, 'button', 'Send')}\ndone Sent.`] });
  r.agent.submit('send', 'typed');
  await r.until((s) => s.phase === 'confirm');
  r.agent.submit('yes go ahead', 'voice');
  assert.equal((await r.done()).reply, 'Sent.');
  await r.agent.dispose();

  const n = rig({ els: MAIL, settings: { review: 'never' }, replies: [(inp) => `click ${refIn(inp, 'button', 'Send')}\ndone Sent.`] });
  n.agent.submit('send', 'typed');
  assert.equal((await n.done()).reply, 'Sent.');
  assert.ok(!n.states.some((s) => s.phase === 'confirm'));
  await n.agent.dispose();

  // A stored 'always' is treated as 'risky': harmless keys run without asking.
  const a = rig({ settings: { review: 'always' }, replies: ['key ctrl+a\nkey ctrl+c\ndone copied'] });
  a.agent.submit('copy all of it', 'typed');
  assert.equal((await a.done()).reply, 'copied');
  assert.equal(a.states.filter((s) => s.phase === 'confirm').length, 0);
  await a.agent.dispose();
});

test('user input during confirm does not pause', async () => {
  const r = rig({ els: MAIL, replies: [(inp) => `key ctrl+a\nclick ${refIn(inp, 'button', 'Send')}\ndone Sent.`] });
  r.agent.submit('send', 'typed');
  await r.until((s) => s.phase === 'confirm');
  r.helper.emit({ event: 'userInput', kind: 'mouse', at: Date.now() });
  await sleep(20);
  assert.equal(r.agent.getState().phase, 'confirm');
  r.agent.resolveConfirm(r.agent.getState().confirm!.id, true);
  assert.equal((await r.done()).reply, 'Sent.');
  await r.agent.dispose();
});

test('round cap', async () => {
  let n = 0;
  const r = rig({ replies: [() => `key down\ncheck`] });
  r.helper.hooks.push((_s, h) => h.change(() => (h.fgWindow()!.els = [...NOTEPAD, { role: 'text', name: `line ${++n}` }])));
  r.agent.submit('scroll until you find the end', 'typed');
  const s = await r.done();
  assert.match(s.reply!, /stopped after 25 steps/);
  assert.equal(r.sends().length, 25);
  await r.agent.dispose();
});

test('backend error -> actionable error phase', async () => {
  const r = rig({ replies: [{ error: { code: 'auth', message: 'Claude Code is not signed in. Run `claude` once to sign in.' } }] });
  r.agent.submit('do something clever', 'typed');
  const s = await r.done();
  assert.equal(s.phase, 'error');
  assert.match(s.error!, /not signed in/);
  // the next request still works (no stuck state)
  r.fac.created[0].replies = ['done recovered'];
  r.agent.submit('try again', 'typed');
  assert.equal((await r.until((x) => x.reply === 'done recovered' || x.reply === 'recovered')).phase, 'done');
  await r.agent.dispose();
});

test('backend open failure -> error with the availability reason', async () => {
  const r = rig();
  const orig = r.fac.factory;
  void orig;
  const agent = r.agent as unknown as { createBackend: typeof r.fac.factory };
  agent.createBackend = (id, o) => {
    const b = r.fac.factory(id, o) as unknown as { failOpen: string; availability: { ok: boolean; reason: string } };
    b.failOpen = 'spawn ENOENT';
    b.availability = { ok: false, reason: 'Claude Code is not installed. Install it and run `claude` once to sign in.' };
    return b as never;
  };
  r.agent.submit('summarise this document', 'typed');
  const s = await r.done();
  assert.equal(s.phase, 'error');
  assert.match(s.error!, /not installed/);
  await r.agent.dispose();
});

test('auto tier escalation after a failed step, then back to the configured tier', async () => {
  const r = rig({
    byTier: {
      fastest: ['click 999\ncheck', 'done fast again'],
      balanced: ['done Fixed it with the stronger model.'],
    },
  });
  r.agent.submit('fix the layout', 'typed');
  const s = await r.until((x) => x.reply === 'Fixed it with the stronger model.');
  assert.equal(s.phase, 'done');
  assert.equal(r.fac.created.length, 2);
  assert.equal(r.fac.created[1].opened[0].tier, 'balanced');
  assert.match(r.fac.created[1].inputs[0].text, /A faster model got stuck/);
  assert.ok(r.states.some((x) => /stronger model/.test(x.status ?? '')));
  await r.until(() => r.fac.created[1].closed > 0);
  r.agent.submit('next thing', 'typed');
  const s2 = await r.until((x) => x.reply === 'fast again');
  assert.equal(s2.phase, 'done');
  assert.equal(r.fac.created[0].inputs.length, 2, 'back on the fastest backend');
  assert.match(r.fac.created[1].inputs[0].text, /FAILED click 999/, 'the stronger model sees what failed');
  await r.agent.dispose();
});

test('elevated window: refuses plainly', async () => {
  const r = rig({ replies: ['key ctrl+s\ndone saved'] });
  r.helper.fgWindow()!.elevated = true;
  r.agent.submit('save the registry file', 'typed');
  const s = await r.done();
  assert.equal(s.reply, "That window runs as administrator, so I can't control it.");
  assert.equal(r.helper.steps.length, 0);
  await r.agent.dispose();
});

test('password field: invented text is refused, dictated text allowed and never echoed', async () => {
  const els: FakeEl[] = [{ role: 'edit', name: 'Password', flags: 'kvp' }];
  const r = rig({ els, replies: [(inp) => `type ${refIn(inp, 'edit', 'Password')} "letmein"\ndone in`, 'done Please tell me the password.'] });
  r.agent.submit('log me in', 'typed');
  const s = await r.done();
  assert.equal(s.reply, 'Please tell me the password.');
  assert.equal(r.helper.steps.length, 0);
  assert.match(r.sends()[1].text, /password field/);
  await r.agent.dispose();

  const ok = rig({ els, replies: [(inp) => `type ${refIn(inp, 'edit', 'Password')} "hunter2"\ndone Typed it.`] });
  ok.agent.submit('type my password hunter2 into the password box', 'typed');
  assert.equal((await ok.done()).reply, 'Typed it.');
  assert.ok(ok.helper.steps.some((x) => x.t === 'type' && x.text === 'hunter2'));
  assert.ok(!ok.states.some((x) => /hunter2/.test(x.status ?? '')));
  await ok.agent.dispose();
});

test('prose reply is shown as the answer instead of looping', async () => {
  const r = rig({ replies: ['Notepad and Outlook are open.'] });
  r.agent.submit('what apps are open?', 'typed');
  const s = await r.done();
  assert.equal(s.reply, 'Notepad and Outlook are open.');
  assert.equal(r.sends().length, 1);
  await r.agent.dispose();
});

test('speculation: tentative starts the model, actions held until submit confirms', async () => {
  const r = rig({ replies: ['type "hello there"\ndone Typed a greeting.'], ft: 120 });
  r.agent.activate();
  await sleep(20);
  r.agent.speechStarted();
  r.agent.speechTentative!('write a greeting in this note');
  await sleep(200); // model has answered by now
  assert.equal(r.helper.steps.length, 0, 'nothing executed before confirmation');
  assert.notEqual(r.agent.getState().phase, 'done');
  r.agent.submit('write a greeting in this note', 'voice');
  const s = await r.done();
  assert.equal(s.reply, 'Typed a greeting.');
  assert.equal(r.sends().length, 1);
  assert.ok((s.lastLatencyMs ?? 999) < 60, `latency from submit ${s.lastLatencyMs}`);
  assert.equal(r.agent.stats.specUsed, 1);
  assert.ok(r.agent.stats.specSavedMs >= 150);
  await r.agent.dispose();
});

test('speculation: different final text discards and tells the model to disregard', async () => {
  const r = rig({ replies: ['type "A"\ndone a', 'type "B"\ndone b'], ft: 80 });
  r.agent.speechStarted();
  r.agent.speechTentative!('write a in this note');
  await sleep(30);
  r.agent.submit('write b in this note', 'voice');
  const s = await r.until((x) => x.reply === 'b');
  assert.equal(s.phase, 'done');
  assert.deepEqual(r.helper.steps.filter((x) => x.t === 'type').map((x) => (x as { text: string }).text), ['B']);
  assert.match(r.sends()[1].text, /Disregard my previous unfinished message/);
  assert.equal(r.agent.stats.specDiscarded, 1);
  await r.agent.dispose();
});

test('speculation: speech continuing discards', async () => {
  const r = rig({ replies: ['type "A"\ndone a', 'done final'], ft: 50 });
  r.agent.speechTentative!('write a poem');
  await sleep(10);
  r.agent.speechPartial('write a poem about');
  await sleep(100);
  assert.equal(r.helper.steps.length, 0);
  assert.equal(r.agent.stats.specDiscarded, 1);
  r.agent.submit('write a poem about tea', 'voice');
  await r.until((x) => x.reply === 'final');
  await r.agent.dispose();
});

test('recipes: a successful model task replays with no model call; mismatch falls back and drops it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'groot-recipes-'));
  const replies: Reply[] = [
    'key ctrl+shift+s\ncheck Save as',
    (inp) => `set ${refIn(inp, 'edit', 'File name:')} "notes.txt"\nclick ${refIn(inp, 'button', 'Save')}\ndone Saved as notes.txt.`,
  ];
  const mk = () => {
    const r = rig({ replies, dir });
    r.helper.hooks.push((step, h) => {
      if (step.t === 'key' && step.chord === 'ctrl+shift+s') h.addWindow({ title: 'Save as', process: 'notepad.exe', els: SAVE_AS });
      if (step.t === 'clickEl' && h.fgWindow()?.title === 'Save as') {
        h.windows.shift();
        h.setFg(h.windows[0].hwnd);
      }
    });
    return r;
  };
  const r = mk();
  r.agent.submit('Save this as notes.txt', 'typed');
  await r.done();
  assert.equal(r.sends().length, 2);
  assert.equal(r.agent.recipes.size, 1);
  // same request again (different phrasing noise): replayed locally
  r.agent.submit('please save this as notes.txt!', 'typed');
  const s = await r.until((x) => x.reply === 'Saved as notes.txt.' && r.helper.steps.length === 6);
  assert.equal(s.phase, 'done');
  assert.equal(r.sends().length, 2, 'no new model call');
  assert.deepEqual(r.helper.steps.slice(3).map((x) => x.t), ['key', 'setValue', 'clickEl']);
  await r.agent.dispose();

  // persisted to disk: a new agent loads it
  const r2 = mk();
  SAVE_AS[1].name = 'Save file'; // UI changed: the recipe no longer matches
  r2.fac.created.length = 0;
  r2.agent.submit('save this as notes.txt', 'typed');
  await r2.until((x) => x.phase === 'done' && r2.sends().length >= 1, 4000);
  SAVE_AS[1].name = 'Save';
  assert.match(r2.sends()[0].text, /remembered sequence/);
  await r2.agent.dispose();
});

test('recipes: never stored when a password was typed or a failure happened', async () => {
  const els: FakeEl[] = [{ role: 'edit', name: 'Password', flags: 'kvp' }, { role: 'button', name: 'Sign in' }];
  const r = rig({ els, replies: [(inp) => `type ${refIn(inp, 'edit', 'Password')} "hunter2"\nclick ${refIn(inp, 'button', 'Sign in')}\ndone Signed in.`] });
  r.agent.submit('sign in with password hunter2', 'typed');
  await r.done();
  assert.equal(r.agent.recipes.size, 0);
  await r.agent.dispose();
});

test('fast-path history is given to the model next turn', async () => {
  const r = rig({ replies: ['key ctrl+b\ndone Made it bold.'] });
  r.agent.submit('select all', 'typed');
  await r.done();
  r.agent.submit('now make it bold', 'typed');
  const s = await r.until((x) => x.reply === 'Made it bold.');
  assert.equal(s.phase, 'done');
  assert.match(r.sends()[0].text, /handled locally: "select all" -> key ctrl\+a/);
  await r.agent.dispose();
});

test('helper crash -> error, then automatic recovery', async () => {
  const r = rig({ replies: ['wait 300\ndone x', 'done back'], tps: 1000 });
  r.agent.submit('wait a bit', 'typed');
  await r.until((s) => s.phase === 'acting');
  r.helper.emit({ event: 'exit', code: 1 });
  const e = await r.until((s) => s.phase === 'error');
  assert.match(e.error!, /helper stopped/);
  const startsBefore = r.helper.started;
  r.agent.submit('try again', 'typed');
  await r.until((s) => s.reply === 'back');
  assert.ok(r.helper.started > startsBefore, 'helper restarted');
  await r.agent.dispose();
});

test('live cache: submit reuses the cached tree when the frame is unchanged', async () => {
  const r = rig({ replies: ['done ok'] });
  r.agent.activate();
  await sleep(150);
  const treeSnapsBefore = r.helper.snapshots.filter((s) => s.tree).length;
  r.agent.submit('tell me something about this note', 'typed');
  await r.done();
  const treeSnapsAfter = r.helper.snapshots.filter((s) => s.tree).length;
  assert.equal(treeSnapsAfter, treeSnapsBefore, 'no new tree walk at submit');
  assert.ok(r.sends()[0].image, 'image from the check capture');
  await r.agent.dispose();
});

test('a rejected action line stops the rest of the reply (nothing typed into the wrong window)', async () => {
  const r = rig({ replies: ['open youtube and search for lo-fi beats in the search box\nwait YouTube\ntype "lo-fi beats" enter\ndone Playing.', 'done ok'] });
  r.agent.submit('play lo-fi beats on youtube', 'typed');
  await r.done();
  assert.deepEqual(r.helper.steps, [], 'no launch, no typing, no enter');
  const follow = r.sends()[1].text;
  assert.match(follow, /FAILED open youtube and search/);
  assert.match(follow, /not understood/);
  assert.doesNotMatch(follow, /had no action lines/);
  await r.agent.dispose();
});

test('open <listed id> double-clicks it; open <unlisted id> is rejected, never launched', async () => {
  const els: FakeEl[] = [{ role: 'listitem', name: 'Fonts' }];
  const r = rig({ els, title: 'Windows - File Explorer', process: 'explorer.exe', replies: [(inp) => `open ${refIn(inp, 'listitem', 'Fonts')}\ncheck`, 'done There are 3 fonts.'] });
  r.agent.submit('how many fonts are in the fonts folder?', 'typed');
  await r.done();
  assert.equal(r.helper.steps.length, 1);
  assert.deepEqual([r.helper.steps[0].t, (r.helper.steps[0] as { count?: number }).count], ['clickEl', 2]);
  await r.agent.dispose();

  const u = rig({ replies: ['open 30\ndone opened', 'done ok'] });
  u.agent.submit('open the thirtieth thing', 'typed');
  await u.done();
  assert.ok(!u.helper.steps.some((s) => s.t === 'launch'));
  assert.match(u.sends()[1].text, /FAILED open 30 \(element 30 was never listed\)/);
  await u.agent.dispose();
});

test('a model confirm stays pending across a fill step and is asked once, at the risky action', async () => {
  const els: FakeEl[] = [{ role: 'edit', name: 'Message', flags: 'kv' }, { role: 'button', name: 'Send' }];
  const r = rig({ els, title: '#design - Chat', process: 'chat.exe', replies: [(inp) => `confirm Send "The mockups are ready" to #design?\nset ${refIn(inp, 'edit', 'Message')} "The mockups are ready"\nclick ${refIn(inp, 'button', 'Send')}\ndone Posted.`] });
  r.agent.submit('tell #design the mockups are ready', 'typed');
  const c = await r.until((s) => s.phase === 'confirm');
  assert.equal(c.confirm!.prompt, 'Send "The mockups are ready" to #design?');
  assert.deepEqual(r.helper.steps.map((s) => s.t), ['setValue'], 'the fill ran before the prompt');
  r.agent.resolveConfirm(c.confirm!.id, true);
  const s = await r.done();
  assert.equal(s.reply, 'Posted.');
  assert.equal(r.states.filter((x) => x.phase === 'confirm').length, 1, 'asked exactly once');
  assert.deepEqual(r.helper.steps.map((x) => x.t), ['setValue', 'clickEl']);
  await r.agent.dispose();
});

test('type into an empty settable edit uses setValue; follow-ups restate the request', async () => {
  const els: FakeEl[] = [{ role: 'edit', name: 'Search', flags: 'kv' }, { role: 'button', name: 'Go' }];
  const r = rig({ els, title: 'Shop', process: 'shop.exe', replies: [(inp) => `type ${refIn(inp, 'edit', 'Search')} "cats"\ncheck`, 'done Searched.'] });
  r.agent.submit('search the shop for cats', 'typed');
  await r.done();
  assert.deepEqual(r.helper.steps.map((s) => s.t), ['setValue']);
  assert.match(r.sends()[1].text, /^Still working on: search the shop for cats$/m);
  await r.agent.dispose();
});

/* ---------------- open: focus running apps, verify every open ---------------- */

const DISCORD_APP = { name: 'Discord', target: String.raw`C:\Users\me\AppData\Local\Discord\Update.exe --processStart Discord.exe` };

test('open an app that is already running (minimized): restore + focus, no launch, truthful reply', async () => {
  const r = rig();
  r.helper.apps.push(DISCORD_APP);
  const d = r.helper.addWindow({ title: '#general-chat | Friends - Discord', process: 'discord.exe', minimized: true, els: [] }, false);
  r.helper.addWindow({ title: 'Program Manager', process: 'explorer.exe', els: [] });
  r.agent.activate();
  await sleep(30);
  r.agent.submit('Can you open my discord?', 'voice');
  const s = await r.done();
  assert.equal(s.reply, 'Brought Discord to the front.');
  assert.ok(!r.helper.steps.some((x) => x.t === 'launch'), 'no launch');
  assert.deepEqual(r.helper.steps.map((x) => x.t), ['windowOp', 'focusWindow']);
  assert.equal(r.helper.fg, d.hwnd);
  assert.equal(d.minimized, false);
  assert.equal(r.sends().length, 0);
  assert.match(r.agent.stats.lastLog, /open=Discord:focused-existing/);
  await r.agent.dispose();
});

test('open an app that is not running: launch, then verified in front', async () => {
  const r = rig();
  r.agent.submit('open calculator', 'typed');
  const s = await r.done();
  assert.equal(s.reply, 'Opened Calculator.');
  assert.deepEqual(r.helper.steps.map((x) => x.t), ['launch']);
  assert.match(r.helper.fgWindow()!.process, /calc/);
  assert.match(r.agent.stats.lastLog, /open=Calculator:launched/);
  await r.agent.dispose();
});

test('B: launch that stays pending and no window appears: no false success, no model detour, said plainly', async () => {
  const r = rig({ replies: ['done should not be asked'] });
  r.helper.launchMode = 'pending';
  r.agent.submit('open calculator', 'typed');
  const s = await r.until((x) => x.phase === 'done' && !(r.agent as unknown as { task: unknown }).task, 8000);
  assert.match(s.reply!, /no Calculator window appeared/);
  assert.ok(!r.states.some((x) => x.reply === 'Opened Calculator.'), 'never claimed it opened');
  assert.equal(r.sends().length, 0, 'no model call');
  assert.equal(r.helper.steps.filter((x) => x.t === 'launch').length, 1);
  assert.match(r.agent.stats.lastLog, /open=Calculator:unconfirmed .*openWait=[0-9]+/);
  await r.agent.dispose();
});

test('B: a slow app whose window appears after 4 s: one launch, no model call, finished when it is in front', async () => {
  const r = rig({ replies: ['done should not be asked'], openVerifyMs: 10000 });
  r.helper.launchMode = 'pending';
  r.helper.hooks.push((st, h) => {
    if (st.t === 'launch') setTimeout(() => h.addWindow({ title: 'Calculator', process: 'calc.exe', els: [] }), 4000);
    return undefined;
  });
  r.agent.submit('open calculator', 'typed');
  const s = await r.until((x) => x.phase === 'done' && !(r.agent as unknown as { task: unknown }).task, 9000);
  assert.equal(s.reply, 'Opened Calculator.');
  assert.equal(r.sends().length, 0);
  assert.equal(r.helper.steps.filter((x) => x.t === 'launch').length, 1);
  assert.match(r.agent.stats.lastLog, /open=Calculator:launched .*openWait=[0-9]+/);
  assert.ok(Number(/openWait=([0-9]+)/.exec(r.agent.stats.lastLog)![1]) >= 3900);
  await r.agent.dispose();
});

test('model path: an unconfirmed open is reported as failed in the next turn and nothing after it runs', async () => {
  const r = rig({ replies: ['open calculator\ntype "2+2" enter\ndone 4', 'done Calculator did not open.'] });
  r.helper.launchMode = 'pending';
  r.agent.submit('use the calculator to add 2 and 2', 'typed');
  const s = await r.until((x) => x.reply === 'Calculator did not open.', 8000);
  assert.equal(s.phase, 'done');
  assert.ok(!r.helper.steps.some((x) => x.t === 'type'));
  assert.match(r.sends()[1].text, /FAILED open calculator \(launched Calculator but no Calculator window came to the front/);
  await r.agent.dispose();
});

test('"open a new notepad window" launches even though Notepad is running', async () => {
  const r = rig();
  r.agent.submit('open a new notepad window', 'typed');
  const s = await r.done();
  assert.equal(s.reply, 'Opened Notepad.');
  assert.ok(r.helper.steps.some((x) => x.t === 'launch'));
  assert.equal(r.helper.windows.filter((w) => w.process === 'notepad.exe').length, 2);
  await r.agent.dispose();
});

test('open notepad while it is running just brings it forward', async () => {
  const r = rig();
  r.helper.addWindow({ title: 'Inbox - Outlook', process: 'outlook.exe', els: [] });
  r.agent.submit('open notepad', 'typed');
  const s = await r.done();
  assert.equal(s.reply, 'Brought Notepad to the front.');
  assert.deepEqual(r.helper.steps.map((x) => x.t), ['focusWindow']);
  await r.agent.dispose();
});

test('URL opens are unaffected: plain launch, no window matching', async () => {
  const r = rig({ replies: ['open https://example.com\ndone Opened example.com.'] });
  r.agent.submit('show me example dot com in the browser please', 'typed');
  const s = await r.done();
  assert.equal(s.reply, 'Opened example.com.');
  assert.deepEqual(r.helper.steps.map((x) => x.t), ['launch']);
  assert.equal((r.helper.steps[0] as { target: string }).target, 'https://example.com');
  await r.agent.dispose();
});
