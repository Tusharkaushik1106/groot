import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_PROMPT, approxTokens, buildSystemPrompt, formatElement, formatResults, formatState, isSparse, isVisualRequest, selectElements, shouldSendDelta } from './prompt';
import { ElementRefs, toImage, toScreen, viewFor } from './refs';
import { parseReply } from './language';
import type { Snapshot, UiElement, WindowInfo } from '../../shared/types';

const W = (hwnd: number, title: string, process: string, extra: Partial<WindowInfo> = {}): WindowInfo => ({ hwnd, title, process, pid: 9, rect: { x: 0, y: 0, w: 1920, h: 1040 }, minimized: false, foreground: false, elevated: false, ...extra });
const E = (id: number, role: string, name: string, extra: Partial<UiElement> = {}): UiElement => ({ id, role, name, flags: 'ki', hwnd: 1, rect: { x: 100 + id * 10, y: 200, w: 50, h: 20 }, ...extra });

function snap(elements: UiElement[], gen = 1, extra: Partial<Snapshot> = {}): Snapshot {
  return {
    gen,
    at: 0,
    screen: { rect: { x: 0, y: 0, w: 1920, h: 1080 }, scale: 1.25 },
    cursor: { x: 0, y: 0 },
    foreground: W(1, 'Untitled - Notepad', 'notepad.exe', { foreground: true }),
    windows: [W(1, 'Untitled - Notepad', 'notepad.exe', { foreground: true }), W(2, 'Inbox - Outlook', 'outlook.exe'), W(3, 'Admin tool', 'regedit.exe', { elevated: true }), W(4, 'Groot', 'electron.exe')],
    elements,
    treeComplete: true,
    timings: { captureMs: 0, encodeMs: 0, treeMs: 0, totalMs: 0 },
    ...extra,
  };
}

test('system prompt is constant, compact, and its examples parse', () => {
  assert.equal(buildSystemPrompt(''), SYSTEM_PROMPT);
  assert.equal(buildSystemPrompt('  '), SYSTEM_PROMPT);
  assert.ok(buildSystemPrompt('Prefer Edge.').startsWith(SYSTEM_PROMPT));
  const tokens = approxTokens(SYSTEM_PROMPT);
  assert.ok(tokens < 1400, `system prompt ~${tokens} tokens`);
  // Every example reply line must parse to a real action.
  const ex = SYSTEM_PROMPT.split('EXAMPLES')[1].split('\n').filter((l) => l && !l.startsWith('Request:') && !l.startsWith('('));
  const bad = parseReply(ex.join('\n')).filter((l) => l.op === 'bad');
  assert.deepEqual(bad, []);
  assert.doesNotMatch(SYSTEM_PROMPT, /\d{4}-\d{2}-\d{2}/); // no dates/timestamps
});

test('element lines are dense', () => {
  const r = new ElementRefs();
  const d = r.update(1, [E(1, 'button', 'Save'), E(2, 'edit', 'File name', { value: 'report.txt', flags: 'kfv' }), E(3, 'edit', 'Password', { flags: 'kvp', value: 'should-not-appear' })]);
  assert.equal(formatElement(d.list[0]), '1 button Save');
  assert.equal(formatElement(d.list[1]), '2 edit File name = report.txt [f]');
  assert.equal(formatElement(d.list[2]), '3 edit Password [p]');
  const v = viewFor(snap([], 1, { image: { base64: '', mime: 'image/jpeg', width: 1280, height: 720, region: { x: 0, y: 0, w: 1920, h: 1080 } } }));
  assert.match(formatElement(d.list[0], v), /^1 button Save @\d+,\d+$/);
  const long = r.update(2, [E(9, 'button', 'x'.repeat(200))]).list[0];
  assert.ok(formatElement(long).length < 80);
});

test('refs are stable across snapshots and never reused', () => {
  const r = new ElementRefs();
  const a = r.update(1, [E(1, 'button', 'Save'), E(2, 'button', 'Open')]);
  const b = r.update(2, [E(7, 'button', 'Open', { rect: a.list[1].el.rect }), E(8, 'menuitem', 'Save as')]);
  assert.equal(b.list[0].ref, a.list[1].ref); // same element, new helper id, same ref
  assert.equal(b.list[0].el.id, 7);
  assert.equal(b.list[0].gen, 2);
  assert.ok(b.list[1].ref > a.list[1].ref);
  assert.deepEqual(b.removed, [a.list[0].ref]);
  assert.equal(r.resolve(a.list[0].ref), null);
  assert.ok(r.issued(a.list[0].ref));
  assert.ok(!r.issued(999));
  // the gone element comes back: it gets a NEW ref (old one may still be in the model's history)
  const c = r.update(3, [E(1, 'button', 'Save')]);
  assert.notEqual(c.list[0].ref, a.list[0].ref);
});

test('value changes are reported as changed', () => {
  const r = new ElementRefs();
  r.update(1, [E(1, 'edit', 'Search', { value: '' })]);
  const d = r.update(2, [E(1, 'edit', 'Search', { value: 'cats' })]);
  assert.equal(d.changed.length, 1);
  assert.equal(d.added.length, 0);
});

test('state: full and delta', () => {
  const r = new ElementRefs();
  const own = (h: number) => h === 4;
  const s1 = snap([E(1, 'menuitem', 'File'), E(2, 'document', 'Text editor', { value: 'hello', flags: 'kfv' })]);
  const sel = selectElements(s1, own);
  const d1 = r.update(1, sel.elements);
  const full = formatState({ snap: s1, fg: s1.foreground, isOwnHwnd: own, diff: d1, full: true, truncated: false });
  assert.match(full, /^Foreground: "Untitled - Notepad" \(notepad.exe\)/);
  assert.match(full, /Other windows: "Inbox - Outlook" \(outlook.exe\); "Admin tool" \(regedit.exe, admin\)/);
  assert.doesNotMatch(full, /Groot/);
  assert.match(full, /Elements:\n1 menuitem File\n2 document Text editor = hello \[f\]/);
  const s2 = snap([E(1, 'menuitem', 'File'), E(2, 'document', 'Text editor', { value: 'hello', flags: 'kfv' }), E(5, 'menuitem', 'Save as')], 2);
  const d2 = r.update(2, selectElements(s2, own).elements);
  assert.ok(shouldSendDelta(1, 1, d2, false, false));
  const delta = formatState({ snap: s2, fg: s2.foreground, isOwnHwnd: own, diff: d2, full: false, truncated: false });
  assert.match(delta, /changed since the last list/);
  assert.match(delta, /3 menuitem Save as/);
  assert.doesNotMatch(delta, /1 menuitem File/);
  assert.ok(!shouldSendDelta(1, 2, d2, false, false), 'new window -> full');
  assert.ok(!shouldSendDelta(null, 1, d2, false, false), 'nothing sent yet -> full');
  const unchanged = r.update(3, selectElements(s2, own).elements);
  assert.match(formatState({ snap: s2, fg: s2.foreground, isOwnHwnd: own, diff: unchanged, full: false, truncated: false }), /Elements: unchanged\./);
});

test('selection drops noise and caps', () => {
  const els = [E(1, 'pane', ''), E(2, 'group', ''), E(3, 'button', ''), E(4, 'edit', ''), E(5, 'button', 'OK'), E(6, 'button', 'Zero', { rect: { x: 0, y: 0, w: 0, h: 0 } }), E(7, 'button', 'Mine', { hwnd: 4 })];
  const sel = selectElements(snap(els), (h) => h === 4);
  assert.deepEqual(sel.elements.map((e) => e.id), [4, 5]);
  const many = Array.from({ length: 300 }, (_, i) => E(i + 1, 'button', `B${i}`));
  const capped = selectElements(snap(many), () => false, 160);
  assert.equal(capped.elements.length, 160);
  assert.ok(capped.truncated);
});

test('view transform round-trips', () => {
  const v = { region: { x: -1920, y: 0, w: 1920, h: 1080 }, width: 1280, height: 720 };
  const p = toScreen({ x: 640, y: 360 }, v);
  assert.deepEqual(p, { x: -960, y: 540 });
  assert.deepEqual(toImage(p, v), { x: 640, y: 360 });
  const dv = viewFor(snap([]));
  assert.deepEqual([dv.width, dv.height], [1280, 720]);
});

test('results formatting', () => {
  const t = formatResults([{ src: 'click 3', ok: true }, { src: 'click 9', ok: false, note: 'stale_element: gone' }], ['type "x"']);
  assert.equal(t, 'Results:\nok click 3\nFAILED click 9 (stale_element: gone)\nnot run: type "x"');
});

test('vision heuristics', () => {
  assert.ok(isVisualRequest("what's on my screen"));
  assert.ok(isVisualRequest('click the red button'));
  assert.ok(!isVisualRequest('open notepad and type hello'));
  const fg = W(1, 'Remote', 'mstsc.exe');
  assert.ok(isSparse(snap([]), [], fg));
  const rich = Array.from({ length: 10 }, (_, i) => E(i, 'button', `b${i}`));
  assert.ok(!isSparse(snap(rich), rich, W(1, 'x', 'notepad.exe')));
});

test('v2 prompt rules are present and examples stay valid', () => {
  for (const s of ['answers and explanations go only in done or ask', 'never an ID. To search a site', 'ask which one', 'focus them, do not open them again', 'A window marked admin cannot be controlled', 'Every request is new', 'Answer immediately; do not deliberate', 'Request: what number is on the display?']) {
    assert.ok(SYSTEM_PROMPT.includes(s), s);
  }
});

test('zero readable elements with a screenshot says so', () => {
  const r = new ElementRefs();
  const s = snap([]);
  const v = viewFor(s);
  const t = formatState({ snap: s, fg: s.foreground, isOwnHwnd: () => false, diff: r.update(1, []), full: true, truncated: false, coords: v });
  assert.match(t, /none readable in this window; work from the screenshot/);
});
