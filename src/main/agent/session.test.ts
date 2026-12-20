/**
 * Replays of the user's first real voice session (qa/sessions/2026-12-20-user-session.log):
 * fragments, fillers, wake word, misheard names, dictation, small talk, markers, context.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, turnLogText } from './loop';
import { FakeHelper, scriptedFactory, sleep, type FakeEl, type Reply } from './testing/fakes';
import { DEFAULT_SETTINGS, type AgentEvent, type BarState, type Settings } from '../../shared/types';

const BRAVE_PAGE: FakeEl[] = [
  { role: 'edit', name: 'Address and search bar', flags: 'kv' },
  { role: 'link', name: 'GitHub' },
  { role: 'link', name: 'LinkedIn' },
];
const NOTEPAD: FakeEl[] = [
  { role: 'menuitem', name: 'File' },
  { role: 'document', name: 'Text editor', flags: 'kfv', value: '' },
];

function setup(o: { replies: Reply[]; els?: FakeEl[]; title?: string; process?: string; settings?: Partial<Settings>; tps?: number; ft?: number; contextBudget?: number; balanced?: Reply[] }) {
  const helper = new FakeHelper({ snapshotMs: 2, treeMs: 1, actMs: 2, waitMs: 2 });
  helper.apps.push({ name: 'Brave', target: 'brave' }, { name: 'Warp', target: 'warp' }, { name: 'Discord', target: 'discord' });
  helper.addWindow({ title: o.title ?? 'New Tab - Brave', process: o.process ?? 'brave.exe', els: o.els ?? BRAVE_PAGE });
  const fac = scriptedFactory({ fastest: o.replies, ...(o.balanced ? { balanced: o.balanced } : {}) }, { firstTokenMs: o.ft ?? 10, tokensPerSec: o.tps ?? 3000, charsPerToken: 4 });
  const logs: string[] = [];
  const log = { debug: (m: string, d?: unknown) => logs.push(`DBG ${m} ${d ? JSON.stringify(d) : ''}`), info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
  const agent = new Agent({ helper, createBackend: fac.factory, settings: { ...DEFAULT_SETTINGS, ...o.settings }, userDataDir: mkdtempSync(join(tmpdir(), 'groot-sess-')), ownPid: 1, log, contextBudget: o.contextBudget });
  const events: AgentEvent[] = [];
  agent.on((e) => events.push(e));
  const busy = () => !!(agent as unknown as { task: unknown }).task;
  const until = async (pred: (s: BarState) => boolean, ms = 4000) => {
    const t0 = Date.now();
    for (;;) {
      const s = agent.getState();
      if (pred(s)) return s;
      if (Date.now() - t0 > ms) throw new Error(`timeout; state=${JSON.stringify(s)}`);
      await sleep(2);
    }
  };
  const idle = async () => {
    await (agent as unknown as { chain: Promise<void> }).chain;
    return until((s) => ['done', 'error', 'idle', 'paused'].includes(s.phase) && !busy());
  };
  /** Speak: speech starts, then the final transcript arrives `durMs` later. */
  const say = async (text: string, durMs = 20) => {
    agent.speechStarted();
    await sleep(durMs);
    agent.submit(text, 'voice');
    await (agent as unknown as { chain: Promise<void> }).chain;
  };
  const sends = () => fac.created.flatMap((b) => b.inputs);
  const taskLogs = () => logs.filter((l) => l.startsWith('[agent] #'));
  return { agent, helper, fac, events, logs, until, idle, say, sends, taskLogs };
}

test('B: speech during a running task does not pause it; "and go to my hub?" queues behind it', async () => {
  const s = setup({ replies: ['open brave\nwait 300\nkey ctrl+l\ndone x', 'click 2\ndone Opened GitHub.'], tps: 400 });
  await s.say('Hey Grute open my brave browser');
  await s.until(() => s.helper.steps.length >= 1); // Brave is being opened
  await sleep(10);
  s.agent.speechStarted();
  s.agent.speechPartial('and go to');
  const before = s.helper.steps.length;
  await sleep(450);
  assert.ok(s.helper.steps.length > before, 'the running task kept acting while the user spoke');
  s.agent.submit('and go to my hub?', 'voice');
  await s.idle();
  assert.equal(s.sends().length, 2);
  assert.match(s.sends()[1].text, /Request: and go to my hub\?/);
  assert.ok(s.helper.steps.some((x) => x.t === 'key'), 'the first reply ran to the end');
  assert.equal(s.agent.getState().reply, 'Opened GitHub.');
  assert.ok(!s.logs.some((l) => /barge-in|hold/.test(l)));
  await s.agent.dispose();
});

test('B: a retraction opener holds the running task until the utterance is understood', async () => {
  const s = setup({ replies: ['key ctrl+a\nwait 200\nkey ctrl+l\ndone a', 'done Opened Discord.'], tps: 400 });
  await s.say('Go to my first post');
  await s.until(() => s.helper.steps.length >= 1);
  s.agent.speechStarted();
  s.agent.speechPartial('No no');
  s.agent.speechPartial('No no just');
  assert.ok(s.logs.some((l) => /hold \(retraction\)/.test(l)));
  await sleep(350);
  const ctrlL = () => s.helper.steps.some((x) => x.t === 'key' && (x as { chord?: string }).chord === 'ctrl+l');
  assert.ok(!ctrlL(), 'nothing ran while held');
  s.agent.submit('No, no, just open my discord', 'voice');
  await s.idle();
  assert.ok(!ctrlL());
  assert.equal(s.agent.getState().reply, 'Opened Discord.');
  await s.agent.dispose();
});

test('C: a dangling fragment never reaches the model ("Yeah and I" then the real sentence)', async () => {
  const s = setup({ replies: ['done Opened the Activity panel.'] });
  s.agent.activate();
  await sleep(30);
  await s.say('Yeah and I');
  await s.idle();
  assert.equal(s.sends().length, 0, 'no model call for the fragment');
  assert.equal(s.taskLogs().length, 0, 'no task for the fragment');
  await s.say('And go to the Activity panel');
  await s.idle();
  assert.equal(s.sends().length, 1);
  assert.match(s.sends()[0].text, /Request: And go to the Activity panel/);
  assert.doesNotMatch(s.sends()[0].text, /and I/i);
  assert.match(s.taskLogs().pop()!, /merged=1/);
  await s.agent.dispose();
});

test('C: a fragment with content is the start of the next utterance ("open" + "notepad")', async () => {
  const s = setup({ replies: ['done ?'] });
  s.agent.activate();
  await sleep(30);
  await s.say('open');
  await s.idle();
  assert.equal(s.taskLogs().length, 0);
  await s.say('notepad');
  await s.idle();
  assert.equal(s.sends().length, 0, 'fast path');
  assert.match(s.taskLogs().pop()!, /fast "open notepad"/);
  await s.agent.dispose();
});

test('a clear new command or a correction replaces; it does not merge', async () => {
  const s = setup({ replies: ['wait 300\ndone a', 'done Opened Discord.'], tps: 400 });
  await s.say('Go to my first post');
  await s.until((x) => x.phase === 'acting' || x.phase === 'thinking');
  await sleep(20);
  await s.say('No, no, just open my discord');
  await s.idle();
  assert.doesNotMatch(s.sends().pop()!.text, /first post/);
  await s.agent.dispose();
});

test('fillers: "Yeah" during a task does not cancel it; "Dear" alone makes no model call', async () => {
  const s = setup({ replies: ['key ctrl+l\nwait 150\nkey ctrl+c\ndone Copied the address.'], tps: 300 });
  await s.say('copy the address of this page');
  await s.until(() => s.helper.steps.length >= 1);
  await s.say('Yeah');
  await s.idle();
  assert.equal(s.agent.getState().reply, 'Copied the address.');
  assert.equal(s.helper.steps.filter((x) => x.t === 'key').length, 2, 'the task carried on');
  assert.equal(s.sends().length, 1);
  await s.say('Dear');
  await s.say('Hmm');
  await s.say('Hey grut'); // wake phrase alone
  await sleep(30);
  assert.equal(s.sends().length, 1, 'no model call for fillers or the wake phrase');
  await s.agent.dispose();
});

test('a leading wake phrase and acknowledgement are stripped', async () => {
  const s = setup({ replies: ['done ok'] });
  await s.say('Yeah, hey groot, summarize this page');
  await s.idle();
  assert.match(s.sends()[0].text, /Request: summarize this page/);
  await s.agent.dispose();
});

test('misheard app names are corrected before the fast path ("open my notebad")', async () => {
  const s = setup({ replies: ['done x'] });
  s.agent.activate();
  await sleep(30);
  await s.say('Hello Grute, open my notebad');
  await s.idle();
  assert.equal(s.sends().length, 0, 'fast path, no model');
  assert.equal(s.agent.getState().reply, 'Opened Notepad.');
  assert.match(s.taskLogs().pop()!, /corrected="notebad→Notepad"/);
  await s.agent.dispose();
});

test('"journal chat" with #general-chat on screen: corrected, then clicked locally', async () => {
  const s = setup({ title: 'General | Friends - Discord', process: 'discord.exe', els: [{ role: 'treeitem', name: 'general-chat' }, { role: 'treeitem', name: 'memes' }], replies: ['done SHOULD NOT BE CALLED'] });
  s.agent.activate();
  await sleep(30);
  await s.say('go to the journal chat');
  await s.idle();
  assert.equal(s.sends().length, 0);
  assert.equal(s.helper.steps[0].t, 'clickEl');
  assert.match(s.taskLogs().pop()!, /element .*corrected="journal chat→general-chat"/);
  await s.agent.dispose();
});

test('a corrected request that needs the model tells it what was heard', async () => {
  const s = setup({ title: 'General | Friends - Discord', process: 'discord.exe', els: [{ role: 'treeitem', name: 'general-chat' }], replies: ['done ok'] });
  s.agent.activate();
  await sleep(30);
  await s.say('summarize the journal chat');
  await s.idle();
  assert.match(s.sends()[0].text, /Request: summarize the general-chat \(heard as: "summarize the journal chat"\)/);
  await s.agent.dispose();
});

test('dictation: Groot asked what to write -> the answer is typed, and the next fragment too (no chat)', async () => {
  const s = setup({ title: 'focus.txt - Notepad', process: 'notepad.exe', els: NOTEPAD, replies: ['ask What should the message say?', 'done SHOULD NOT BE CALLED'] });
  s.agent.activate();
  await sleep(30);
  await s.say('Write a message to Purov');
  await s.idle();
  assert.equal(s.agent.getState().reply, 'What should the message say?');
  await s.say('Hi Burdov');
  await s.idle();
  await s.say('How you doing?');
  await s.idle();
  const typed = s.helper.steps.filter((x) => x.t === 'type').map((x) => (x as { text: string }).text);
  assert.deepEqual(typed, ['Hi Burdov', ' How you doing?']);
  assert.equal(s.sends().length, 1, 'answers went to the editor, not to the model');
  await s.agent.dispose();
});

test('an answer to a non-content question goes back to the model with the question', async () => {
  const s = setup({ replies: ['ask Which LinkedIn profile, yours or Sam\'s?', 'done Opened yours.'] });
  await s.say('open the linkedin profile');
  await s.idle();
  await s.say('mine');
  await s.idle();
  const t = s.sends()[1].text;
  assert.match(t, /Request: open the linkedin profile/);
  assert.match(t, /You asked: "Which LinkedIn profile, yours or Sam's\?". The user answered: "mine"/);
  await s.agent.dispose();
});

test('small talk with nothing pending: a tiny local reply, no model call', async () => {
  const s = setup({ replies: ['done x'] });
  await s.say('How you doing?');
  await s.idle();
  assert.equal(s.agent.getState().reply, 'All good.');
  assert.equal(s.sends().length, 0);
  await s.agent.dispose();
});

test('markers off by default: no pointer/ripple/highlight; drawings only for "show me where", and they clear', async () => {
  const s = setup({ replies: ['click 2\nbox 2 "here"\ndone Opened GitHub.', 'box 2 "GitHub"\ndone It is the GitHub link.', 'done ok'] });
  await s.say('open github');
  await s.idle();
  const kinds = s.events.filter((e) => e.event === 'overlay').map((e) => (e as { cmd: { t: string } }).cmd.t);
  assert.ok(!kinds.some((k) => k === 'pointer' || k === 'click' || k === 'highlight' || k === 'pointerVisible'), kinds.join(','));
  assert.ok(!kinds.includes('annotate'), 'not a show-me request: no drawing');
  await s.say('show me where the github link is');
  await s.idle();
  assert.ok(s.events.some((e) => e.event === 'overlay' && e.cmd.t === 'annotate'));
  const n = s.events.length;
  s.agent.stop();
  assert.ok(s.events.slice(n).some((e) => e.event === 'overlay' && e.cmd.t === 'clear' && e.cmd.what === 'annotations'), 'stop clears drawings');
  const m = s.events.length;
  await s.say('scroll the page a bit with the model');
  await s.idle();
  assert.ok(s.events.slice(m).some((e) => e.event === 'overlay' && e.cmd.t === 'clear' && e.cmd.what === 'annotations'), 'next request clears drawings');
  await s.agent.dispose();
});

test('hints: vocabulary event with Groot, windows and on-screen names, only when it changes', async () => {
  const s = setup({ replies: ['done x'] });
  s.agent.activate();
  await sleep(700);
  const hints = s.events.filter((e) => e.event === 'hints') as Array<{ event: 'hints'; phrases: string[] }>;
  assert.equal(hints.length, 1);
  const p = hints[0].phrases;
  assert.equal(p[0], 'Groot');
  for (const w of ['brave', 'GitHub', 'LinkedIn', 'Warp', 'Discord']) assert.ok(p.includes(w), `${w} in ${p.join('|')}`);
  assert.ok(p.length <= 300);
  await sleep(3500); // idle refresh: same screen -> no new event
  assert.equal(s.events.filter((e) => e.event === 'hints').length, 1);
  await s.agent.dispose();
});

test('context budget: past it, the next request starts a fresh conversation with a compact memory', async () => {
  const s = setup({ replies: ['done one', 'done two', 'done three'], contextBudget: 50 });
  await s.say('what is on this page');
  await s.idle();
  await s.say('what else is on this page');
  await s.idle();
  const b = s.fac.created[0];
  assert.ok(b.resets >= 1);
  assert.match(s.sends()[1].text, /Recent requests, for context only: 1\) "what is on this page" -> one/);
  assert.match(s.taskLogs().pop()!, /reset=yes/);
  await s.agent.dispose();
});

test('reasoning: round 3 of a task runs on the balanced tier', async () => {
  const s = setup({ replies: ['scroll down\ncheck', 'scroll down\ncheck', 'done fast again'], balanced: ['done Found the first post.'] });
  await s.say('go to my first post');
  await s.idle();
  assert.equal(s.agent.getState().reply, 'Found the first post.');
  assert.equal(s.fac.created.length, 2);
  assert.equal(s.fac.created[1].opened[0].tier, 'balanced');
  assert.equal(s.fac.created[0].inputs.length, 2);
  await s.agent.dispose();
});

test('debug turn log keeps screen text out by default', () => {
  const t = 'Request: open github\nForeground: "Inbox - private"\nElements:\n1 link Secret thing\n2 button Send';
  const out = turnLogText(t, true);
  assert.match(out, /^Request: open github \[elements=2 results=0 image=yes\]$/);
  assert.doesNotMatch(out, /Secret|Inbox/);
});

/* ---------------- replay-sandbox findings ---------------- */

test('A2: rapid independent commands queue instead of cancelling; typing needs a focused text field', async () => {
  const s = setup({ replies: ['done SHOULD NOT BE CALLED'] });
  // Notepad launches with a focused document.
  s.helper.hooks.push((step, h) => {
    if (step.t === 'launch' && /notepad/i.test(step.target)) h.fgWindow()!.els = [{ role: 'document', name: 'Text editor', flags: 'kfv', value: '' }];
  });
  await s.say('open notepad');
  await sleep(5);
  await s.say('type hello'); // 0.7 s later in the scenario: still opening
  await sleep(5);
  await s.say('press enter');
  await s.idle();
  await sleep(50);
  await s.idle();
  const kinds = s.helper.steps.map((x) => x.t);
  assert.deepEqual(kinds, ['launch', 'type', 'key'], kinds.join(','));
  assert.equal(s.helper.fgWindow()!.process, 'notepad.exe');
  assert.equal(s.sends().length, 0, 'all local');
  assert.ok(!s.taskLogs().some((l) => /cancelled=redirect/.test(l)), 'nothing was cancelled');
  await s.agent.dispose();
});

test('A2: fast-path "type" with no focused text field hands over to the model instead of claiming success', async () => {
  const s = setup({ replies: ['done There is no text box in front to type into.'] });
  await s.say('type hello');
  await s.idle();
  assert.ok(!s.helper.steps.some((x) => x.t === 'type'));
  assert.notEqual(s.agent.getState().reply, 'Typed it.');
  assert.match(s.sends()[0].text, /no text field has keyboard focus/);
  await s.agent.dispose();
});

test('A3: "How you doing?" right after dictated "Hi Burdov" is typed, not answered', async () => {
  const s = setup({ title: 'focus.txt - Notepad', process: 'notepad.exe', els: NOTEPAD, replies: ['type "Hi Porov, quick note."\ndone Wrote a message to Porov.', 'done SHOULD NOT BE CALLED'], tps: 2000 });
  s.agent.activate();
  await sleep(30);
  await s.say('Write a message to Purov'); // the model composes and types (no question)
  await s.idle();
  await s.say('Hi Burdov');
  await sleep(2); // 0.6 s later in the session: the first may still be typing
  await s.say('How you doing?');
  await s.idle();
  await sleep(30);
  await s.idle();
  const typed = s.helper.steps.filter((x) => x.t === 'type').map((x) => (x as { text: string }).text);
  assert.deepEqual(typed, ['Hi Porov, quick note.', ' Hi Burdov', ' How you doing?']);
  assert.ok(!/doing (well|great|good|fine)|all good/i.test(s.agent.getState().reply ?? ''));
  assert.equal(s.sends().length, 1);
  await s.agent.dispose();
});

test('A4: "open budget-2024" on a file double-clicks it and says it opened', async () => {
  const s = setup({ title: 'Documents - File Explorer', process: 'explorer.exe', els: [{ role: 'listitem', name: 'budget-2024.xlsx' }, { role: 'listitem', name: 'budget-old.xlsx' }], replies: ['done x'] });
  s.agent.activate();
  await sleep(30);
  await s.say('open budget 2024');
  await s.idle();
  assert.equal(s.helper.steps[0].t, 'clickEl');
  assert.equal((s.helper.steps[0] as { count?: number }).count, 2);
  assert.equal(s.agent.getState().reply, 'Opened budget-2024.xlsx.');
  assert.equal(s.sends().length, 0);
  await s.agent.dispose();
});

test('A6: "open photoshop" when it is not installed: answered locally, no false claim', async () => {
  const s = setup({ replies: ['done SHOULD NOT BE CALLED'] });
  for (const n of ['Calculator', 'Paint', 'Photos', 'Settings', 'Spotify', 'Teams', 'Outlook', 'Excel']) s.helper.apps.push({ name: n, target: n.toLowerCase() });
  s.agent.activate();
  await sleep(30);
  await s.say('open photoshop');
  await s.idle();
  assert.match(s.agent.getState().reply!, /Photoshop isn't installed/);
  assert.equal(s.sends().length, 0);
  assert.ok(!s.helper.steps.some((x) => x.t === 'launch'));
  await s.agent.dispose();
});

test('A7: no conversation reset inside a task below the task cap', async () => {
  const s = setup({ replies: ['scroll down\ncheck', 'scroll down\ncheck', 'scroll down\ncheck', 'done found it'], balanced: ['scroll down\ncheck', 'scroll down\ncheck', 'done found it'], contextBudget: 50 });
  await s.say('find the download link on this page');
  await s.idle();
  const all = s.sends().map((x) => x.text).join('\n');
  assert.doesNotMatch(all, /Continuing this request in a fresh conversation/);
  await s.agent.dispose();
});

test('B4: a done that promises a further step continues instead of finishing', async () => {
  const s = setup({ replies: ["click 2\ndone Opened your profile. I'll click Experience next.", 'done Showing your experience.'] });
  await s.say('show me my experience on my profile');
  await s.idle();
  assert.equal(s.agent.getState().reply, 'Showing your experience.');
  assert.equal(s.sends().length, 2);
  await s.agent.dispose();
});

test('B3: recently named things are passed so "open it" resolves', async () => {
  const s = setup({ title: 'Documents - File Explorer', process: 'explorer.exe', els: [{ role: 'listitem', name: 'budget-2024.xlsx' }, { role: 'listitem', name: 'notes.txt' }], replies: ['done x', 'done Opened it.'] });
  s.agent.activate();
  await sleep(30);
  await s.say('select budget 2024');
  await s.idle();
  await s.say('now rename it to final');
  await s.idle();
  assert.match(s.sends()[0].text, /Recently mentioned: "budget-2024.xlsx"/);
  await s.agent.dispose();
});

test('dictated punctuation is converted for spoken "type ..."', async () => {
  const s = setup({ title: 'Untitled - Notepad', process: 'notepad.exe', els: NOTEPAD, replies: ['done x'] });
  s.agent.activate();
  await sleep(30);
  await s.say('type dear team comma new line the release moves to friday period please review the checklist period');
  await s.idle();
  const typed = s.helper.steps.filter((x) => x.t === 'type').map((x) => (x as { text: string }).text);
  assert.deepEqual(typed, ['dear team,\nthe release moves to friday. please review the checklist.']);
  await s.agent.dispose();
});

test('A3/B2: plain speech while a write request is still thinking is the content, typed as said', async () => {
  const s = setup({ title: 'focus.txt - Notepad', process: 'notepad.exe', els: NOTEPAD, replies: ['wait 400\ntype "Hey Porov, hope you are well!"\ndone Wrote it.', 'done SHOULD NOT BE CALLED'], tps: 300 });
  s.agent.activate();
  await sleep(30);
  await s.say('Write a message to Purov');
  await sleep(40);
  await s.say('Hi Burdov');
  await sleep(2);
  await s.say('How you doing?');
  await s.idle();
  await sleep(30);
  await s.idle();
  const typed = s.helper.steps.filter((x) => x.t === 'type').map((x) => (x as { text: string }).text);
  assert.deepEqual(typed, ['Hi Burdov', ' How you doing?']);
  await s.agent.dispose();
});

/* ----------------------------- eager clauses ------------------------------- */

/** Streams a sentence word by word as partials (no frozen prefix), then submits the final. */
async function stream(s: ReturnType<typeof setup>, text: string, perWordMs = 60, final = text): Promise<{ submittedAt: number }> {
  s.agent.speechStarted();
  const w = text.split(' ');
  for (let i = 1; i <= w.length; i++) {
    await sleep(perWordMs);
    s.agent.speechPartial(w.slice(0, i).join(' '));
  }
  await sleep(150);
  const submittedAt = Date.now();
  s.agent.submit(final, 'voice');
  return { submittedAt };
}

test('A: "open slack and go to general and write hello team": Slack opens before the user stops speaking', async () => {
  // "go to general" runs on the element fast path; only "write hello team" needs the model.
  const s = setup({ replies: ['type "hello team"\ndone Wrote it.'], els: [{ role: 'listitem', name: 'general' }, { role: 'edit', name: 'Message general', flags: 'kfv', value: '' }], title: 'Acme - Slack', process: 'slack.exe' });
  s.helper.apps.push({ name: 'Slack', target: 'slack' });
  s.helper.launchMode = 'pending';
  s.agent.activate();
  await sleep(30);
  const launchedAt: number[] = [];
  s.helper.hooks.push((st) => {
    if (st.t === 'focusWindow' || st.t === 'launch') launchedAt.push(Date.now());
    return undefined;
  });
  const { submittedAt } = await stream(s, 'open slack and go to general and write hello team');
  await s.idle();
  assert.ok(launchedAt.length && launchedAt[0] < submittedAt, 'Slack was brought up before the final transcript');
  const reqs = s.sends().map((x) => /^Request: (.*)$/m.exec(x.text)?.[1]);
  assert.ok(!reqs.some((r) => /open slack/i.test(r ?? '')), 'the dispatched clause never went to the model again');
  assert.ok(reqs.some((r) => r === 'write hello team'), reqs.join(' | '));
  const typed = s.helper.steps.filter((x) => x.t === 'type');
  assert.equal(typed.length, 1, 'nothing ran twice');
  assert.equal(s.helper.steps.filter((x) => x.t === 'clickEl').length, 1, 'general clicked once');
  assert.match(s.sends()[0].text, /rest of a longer spoken request/);
  assert.match(s.taskLogs()[0], /eager=recognition/, 'open slack started the moment it was heard');
  assert.equal(s.taskLogs().filter((l) => /eager=(clause|recognition)/.test(l)).length, 2);
  await s.agent.dispose();
});

test('A: eager off: nothing runs before the final', async () => {
  const s = setup({ replies: ['done ok', 'done ok'], settings: { eager: false } });
  s.helper.apps.push({ name: 'Slack', target: 'slack' });
  let first = 0;
  s.helper.hooks.push(() => {
    first ||= Date.now();
    return undefined;
  });
  const { submittedAt } = await stream(s, 'open slack and go to general');
  await s.idle();
  assert.ok(!first || first >= submittedAt);
  await s.agent.dispose();
});

test('A: a retraction mid-sentence: nothing is dispatched early', async () => {
  const s = setup({ replies: ['done Opened Slack.'] });
  s.helper.apps.push({ name: 'Slack', target: 'slack' });
  let first = 0;
  s.helper.hooks.push(() => {
    first ||= Date.now();
    return undefined;
  });
  const { submittedAt } = await stream(s, 'open notepad no wait open slack and go to general');
  await s.idle();
  assert.ok(!first || first >= submittedAt, 'Notepad was not opened while the user was retracting');
  assert.ok(!s.logs.some((l) => /eager clause/.test(l)));
  await s.agent.dispose();
});

test('A: a dispatched clause revised before it acted is cancelled; the final runs once', async () => {
  const s = setup({ replies: ['scroll down\ndone a', 'scroll up\ndone b'], ft: 250 });
  await stream(s, 'click the blue thing and go to', 40, 'click the red thing and go to general');
  await s.idle();
  assert.ok(s.logs.some((l) => /revised before it acted: cancelled/.test(l)), s.logs.join('\n'));
  const reqs = s.sends().map((x) => /^Request: (.*)$/m.exec(x.text)?.[1]);
  assert.equal(reqs[reqs.length - 1], 'click the red thing and go to general');
  assert.equal(s.helper.steps.filter((x) => x.t === 'scroll').length, 1, 'only the final request acted');
  await s.agent.dispose();
});

test('A: a risky clause waits for the end of the utterance, in every review mode', async () => {
  const MAIL: FakeEl[] = [{ role: 'edit', name: 'To', flags: 'kv', value: 'maria@example.com' }, { role: 'button', name: 'Send' }];
  for (const review of ['never', 'risky'] as const) {
    const s = setup({ replies: ['done ok'], els: MAIL, title: 'Draft - Mail', process: 'olk.exe', settings: { review } });
    s.agent.activate();
    await sleep(30);
    let clicked = 0;
    s.helper.hooks.push((st) => {
      if (st.t === 'clickEl') clicked = Date.now();
      return undefined;
    });
    const { submittedAt } = await stream(s, 'click send and open notepad', 60);
    if (review === 'risky') {
      const c = await s.until((x) => x.phase === 'confirm');
      assert.ok(!clicked);
      s.agent.resolveConfirm(c.confirm!.id, true);
    }
    await s.idle();
    assert.ok(s.logs.some((l) => /risky step waits for the end of the utterance/.test(l)), review);
    assert.ok(clicked >= submittedAt, `${review}: the send click waited for the final`);
    await s.agent.dispose();
  }
});

test('D: "Don\'t send it" during a pending approval rejects it locally; "send it" approves', async () => {
  const MAIL: FakeEl[] = [{ role: 'edit', name: 'To', flags: 'kv', value: 'maria@example.com' }, { role: 'button', name: 'Send' }];
  for (const [answer, ok] of [["Don't send it", false], ['send it', true]] as const) {
    const s = setup({ replies: ['confirm Send the email?\nclick 2\ndone Sent.', 'done ok'], els: MAIL, title: 'Draft - Mail', process: 'olk.exe' });
    s.agent.submit('send the email', 'typed');
    await s.until((x) => x.phase === 'confirm');
    s.agent.speechStarted();
    s.agent.speechPartial(answer);
    s.agent.submit(answer, 'voice');
    await s.idle();
    assert.equal(s.helper.steps.some((x) => x.t === 'clickEl'), ok, answer);
    assert.ok(!s.logs.some((l) => /queued/.test(l)), 'answered at once, never queued');
    if (!ok) assert.match(s.agent.getState().reply ?? '', /cancel/i);
    await s.agent.dispose();
  }
});

test('E: review = never: no approval asked, the model is told everything is pre-approved; changing it restarts the session', async () => {
  const MAIL: FakeEl[] = [{ role: 'edit', name: 'To', flags: 'kv', value: 'maria@example.com' }, { role: 'button', name: 'Send' }];
  const s = setup({ replies: ['confirm Send the email?\nclick 2\ndone Sent.', 'done ok'], els: MAIL, title: 'Draft - Mail', process: 'olk.exe', settings: { review: 'never' } });
  s.agent.activate();
  s.agent.submit('send the email', 'typed');
  await s.idle();
  assert.equal(s.agent.getState().reply, 'Sent.');
  assert.ok(s.helper.steps.some((x) => x.t === 'clickEl'));
  const opened = s.fac.created[0].opened[0];
  assert.match(opened.system, /pre-approved every action/);
  s.agent.applySettings({ ...DEFAULT_SETTINGS, review: 'risky' });
  await sleep(30);
  assert.equal(s.fac.created.length, 2, 'new session with the normal prompt');
  assert.doesNotMatch(s.fac.created[1].opened[0].system, /pre-approved/);
  await s.agent.dispose();
});

test('A: recognition: "groot open discord" then a pause starts Discord at once; a retraction opener never fires', async () => {
  const s = setup({ replies: ['done ok'] });
  s.agent.activate();
  await sleep(40);
  s.agent.speechStarted();
  s.agent.speechPartial('groot open');
  await sleep(20);
  s.agent.speechPartial('groot open discord');
  await s.until(() => s.helper.steps.some((x) => x.t === 'launch'), 1000);
  assert.ok(s.logs.some((l) => /eager recognition 1 "open discord"/.test(l)));
  await sleep(300);
  s.agent.submit('Groot, open Discord.', 'voice');
  await s.idle();
  assert.equal(s.helper.steps.filter((x) => x.t === 'launch').length, 1, 'the final did not run it again');
  assert.equal(s.sends().length, 0);
  // a retraction opener holds
  s.agent.speechStarted();
  s.agent.speechPartial('no wait open warp');
  await sleep(100);
  assert.ok(!s.logs.some((l) => /eager recognition 1 "open warp"/.test(l)));
  s.agent.speechDiscarded();
  await s.agent.dispose();
});

test('C: a follow-up waits for the just-opened window to list its elements before its first turn', async () => {
  const s = setup({ replies: ['click 1\ndone ok'] });
  s.helper.launchMode = 'pending';
  s.agent.activate();
  await sleep(40);
  // Discord opens as a splash (2 elements), the real window (14 elements) replaces it 800 ms later.
  s.helper.hooks.push((st, h) => {
    if (st.t === 'launch') {
      const w = h.addWindow({ title: 'Discord', process: 'discord.exe', els: [{ role: 'text', name: 'Starting' }, { role: 'image', name: 'logo' }] });
      setTimeout(() => {
        w.els = Array.from({ length: 14 }, (_, i) => ({ role: 'link', name: `channel ${i}` }));
        h.change();
      }, 800);
    }
    return undefined;
  });
  await s.say('open discord');
  await s.say('and go to channel 3');
  await s.idle();
  // It saw the real window (not the splash): "channel 3" was found and clicked locally, no model turn.
  assert.equal(s.sends().length, 0);
  assert.ok(s.helper.steps.some((x) => x.t === 'clickEl'));
  assert.ok(s.logs.some((l) => /waited \d+ms for the opened window to become usable/.test(l)));
  await s.agent.dispose();
});
