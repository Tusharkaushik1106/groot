import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LineStream, isRejectedAction, normChord, parseLine, parseReply, quote, type Line } from './language';

const SAMPLE = [
  '```',
  '1. say Opening the report',
  '- click 14',
  'type "Q3 \\"final\\" summary\\nline two" enter',
  '* key ctrl+s',
  '',
  'wait Save As',
  'set 41 "C:\\Users\\me\\notes.txt"',
  'scroll 12 down 3',
  'drag 5 @640,360',
  'box 23 "Wi-Fi"',
  'This line is prose and must be ignored.',
  'confirm Send the email to maria@example.com?',
  'check Save as',
  '```',
  'done Saved it.',
].join('\n');

function strip(ls: Line[]) {
  return ls.map((l) => JSON.stringify(l));
}

test('whole sample parses to the expected actions', () => {
  const ls = parseReply(SAMPLE);
  const ops = ls.map((l) => l.op);
  assert.deepEqual(ops, ['say', 'click', 'type', 'key', 'wait', 'set', 'scroll', 'drag', 'mark', 'bad', 'confirm', 'check', 'done']);
  const type = ls[2] as Extract<Line, { op: 'type' }>;
  assert.equal(type.text, 'Q3 "final" summary\nline two');
  assert.equal(type.then, 'enter');
  const set = ls[5] as Extract<Line, { op: 'set' }>;
  assert.equal(set.text, 'C:\\Users\\me\\notes.txt');
  const sc = ls[6] as Extract<Line, { op: 'scroll' }>;
  assert.deepEqual([sc.dir, sc.amount, sc.target], ['down', 3, { kind: 'el', ref: 12 }]);
  const dr = ls[7] as Extract<Line, { op: 'drag' }>;
  assert.deepEqual(dr.to, { kind: 'pt', x: 640, y: 360 });
  assert.equal((ls[11] as Extract<Line, { op: 'check' }>).title, 'Save as');
});

test('chunk boundaries at every byte position give identical results', () => {
  const ref = strip(parseReply(SAMPLE));
  for (let i = 0; i <= SAMPLE.length; i++) {
    const s = new LineStream();
    const got = [...s.push(SAMPLE.slice(0, i)), ...s.push(SAMPLE.slice(i)), ...s.end()];
    assert.deepEqual(strip(got), ref, `split at ${i}`);
  }
  // three-way splits at a stride, and single characters
  for (let i = 0; i < SAMPLE.length; i += 7) {
    for (let j = i; j < SAMPLE.length; j += 11) {
      const s = new LineStream();
      const got = [...s.push(SAMPLE.slice(0, i)), ...s.push(SAMPLE.slice(i, j)), ...s.push(SAMPLE.slice(j)), ...s.end()];
      assert.deepEqual(strip(got), ref, `split at ${i},${j}`);
    }
  }
  const s = new LineStream();
  const got: Line[] = [];
  for (const ch of SAMPLE) got.push(...s.push(ch));
  got.push(...s.end());
  assert.deepEqual(strip(got), ref);
});

test('lines are emitted as soon as their newline arrives', () => {
  const s = new LineStream();
  assert.equal(s.push('click 1').length, 0);
  const a = s.push('4\ntype "x');
  assert.equal(a.length, 1);
  assert.deepEqual((a[0] as Extract<Line, { op: 'click' }>).target, { kind: 'el', ref: 14 });
  assert.equal(s.push('"').length, 0);
  assert.equal(s.end()[0].op, 'type');
});

test('CRLF and whitespace tolerated', () => {
  const ls = parseReply('click 3\r\n\r\n   key enter  \r\ndone ok\r\n');
  assert.deepEqual(ls.map((l) => l.op), ['click', 'key', 'done']);
});

test('click variants', () => {
  const c = (s: string) => parseLine(s) as Extract<Line, { op: 'click' }>;
  assert.deepEqual([c('click 7').button, c('click 7').count], ['left', 1]);
  assert.deepEqual([c('dclick 7').count], [2]);
  assert.deepEqual([c('rclick 7').button], ['right']);
  assert.deepEqual([c('click 7 right').button], ['right']);
  assert.deepEqual(c('click #7').target, { kind: 'el', ref: 7 });
  assert.deepEqual(c('click [7]').target, { kind: 'el', ref: 7 });
  assert.deepEqual(c('click @10,20').target, { kind: 'pt', x: 10, y: 20 });
  assert.deepEqual(c('click @ 10, 20').target, { kind: 'pt', x: 10, y: 20 });
  assert.deepEqual(c('click (10,20)').target, { kind: 'pt', x: 10, y: 20 });
  assert.deepEqual(c('Click: 7').target, { kind: 'el', ref: 7 });
  assert.equal(c('double-click 7').count, 2);
  assert.equal(c('click 7 "Save"').op, 'click'); // label tolerated
  assert.equal(parseLine('click the Save button')!.op, 'bad');
  assert.equal(parseLine('click')!.op, 'bad');
  assert.equal(parseLine('click 7 now')!.op, 'bad');
});

test('type requires quoted text and never executes prose', () => {
  assert.equal(parseLine('Type the password in the field.')!.op, 'bad');
  assert.equal(parseLine('type hello')!.op, 'bad');
  const t = parseLine('type 9 "hi" tab') as Extract<Line, { op: 'type' }>;
  assert.deepEqual([t.target, t.text, t.then], [{ kind: 'el', ref: 9 }, 'hi', 'tab']);
  const u = parseLine('type "unterminated') as Extract<Line, { op: 'type' }>;
  assert.equal(u.text, 'unterminated');
  const sm = parseLine('type \u201csmart quotes\u201d') as Extract<Line, { op: 'type' }>;
  assert.equal(sm.text, 'smart quotes');
  assert.equal(parseLine('type "a" enter now')!.op, 'bad');
  const into = parseLine('type 4 into "x"') as Extract<Line, { op: 'type' }>;
  assert.equal(into.text, 'x');
  const esc = parseLine('type "tab\\there \\\\ back"') as Extract<Line, { op: 'type' }>;
  assert.equal(esc.text, 'tab\there \\ back');
});

test('quote round-trips', () => {
  for (const s of ['plain', 'with "quotes"', 'back\\slash', 'multi\nline', 'C:\\Users\\x', 'tab\tx', '']) {
    const l = parseLine(`type ${quote(s)}`) as Extract<Line, { op: 'type' }>;
    assert.equal(l.op, 'type');
    assert.equal(l.text, s);
  }
});

test('key chords', () => {
  const k = (s: string) => parseLine(s) as Extract<Line, { op: 'key' }>;
  assert.deepEqual(k('key ctrl+s').chords, ['ctrl+s']);
  assert.deepEqual(k('key Control+Shift+T').chords, ['ctrl+shift+t']);
  assert.deepEqual([k('key down*3').chords, k('key down*3').repeat], [['down'], 3]);
  assert.deepEqual([k('key tab x4').repeat], [4]);
  assert.deepEqual([k('key down 3').chords, k('key down 3').repeat], [['down'], 3]);
  assert.deepEqual(k('key ctrl+a delete').chords, ['ctrl+a', 'delete']);
  assert.deepEqual(k('press Escape').chords, ['esc']);
  assert.deepEqual(k('key win').chords, ['win']);
  assert.deepEqual(k('key ctrl++').chords, ['ctrl+=']);
  assert.deepEqual(k('key alt+F4').chords, ['alt+f4']);
  assert.deepEqual(k('key 1').chords, ['1']);
  assert.equal(parseLine('key the save button')!.op, 'bad');
  assert.equal(parseLine('Press the Save button')!.op, 'bad');
  assert.equal(parseLine('key "hello"')!.op, 'bad');
  assert.equal(parseLine('key ctrl')!.op, 'bad');
  assert.equal(normChord('shift+ctrl+t'), 'ctrl+shift+t');
  assert.equal(normChord('a+b'), null);
});

test('scroll, drag, open, focus, window, wait', () => {
  const sc = parseLine('scroll down') as Extract<Line, { op: 'scroll' }>;
  assert.deepEqual([sc.dir, sc.amount, sc.target], ['down', 5, undefined]);
  const sc2 = parseLine('scroll up 10 at @100,200') as Extract<Line, { op: 'scroll' }>;
  assert.deepEqual([sc2.dir, sc2.amount, sc2.target], ['up', 10, { kind: 'pt', x: 100, y: 200 }]);
  assert.equal(parseLine('scroll sideways')!.op, 'bad');
  assert.equal((parseLine('drag 3 to 4') as Extract<Line, { op: 'drag' }>).op, 'drag');
  assert.equal((parseLine('open notepad') as Extract<Line, { op: 'open' }>).target, 'notepad');
  assert.equal((parseLine('open https://example.com/a.b') as Extract<Line, { op: 'open' }>).target, 'https://example.com/a.b');
  assert.equal((parseLine('open example.com.') as Extract<Line, { op: 'open' }>).target, 'example.com');
  assert.equal((parseLine('launch "Google Chrome"') as Extract<Line, { op: 'open' }>).target, 'Google Chrome');
  assert.equal(parseLine('Open the File menu to find Save and then pick a folder.')!.op, 'bad');
  assert.equal((parseLine('focus Outlook') as Extract<Line, { op: 'focus' }>).match, 'Outlook');
  assert.equal((parseLine('focus "How to make pancakes in ten minutes - Google Search - Google Chrome"') as Extract<Line, { op: 'focus' }>).op, 'focus');
  const w = parseLine('window max') as Extract<Line, { op: 'window' }>;
  assert.deepEqual([w.win, w.match], ['maximize', undefined]);
  assert.equal((parseLine('window left "Untitled - Notepad"') as Extract<Line, { op: 'window' }>).match, 'Untitled - Notepad');
  assert.equal(parseLine('window explode')!.op, 'bad');
  assert.deepEqual(parseLine('wait') && (parseLine('wait') as Extract<Line, { op: 'wait' }>).title, undefined);
  assert.equal((parseLine('wait 500') as Extract<Line, { op: 'wait' }>).ms, 500);
  assert.equal((parseLine('wait 2s') as Extract<Line, { op: 'wait' }>).ms, 2000);
  assert.equal((parseLine('wait 1.5') as Extract<Line, { op: 'wait' }>).ms, 1500);
  assert.equal((parseLine('wait 99999') as Extract<Line, { op: 'wait' }>).ms, 5000);
  assert.equal((parseLine('wait for Save As') as Extract<Line, { op: 'wait' }>).title, 'Save As');
  assert.equal(parseLine('wait for the dialog to finally appear on the screen and then continue')!.op, 'bad');
});

test('marks and control lines', () => {
  const b = parseLine('box 3 "Here"') as Extract<Line, { op: 'mark' }>;
  assert.deepEqual([b.shape, b.label], ['box', 'Here']);
  const a = parseLine('arrow @1,2 5 "from here"') as Extract<Line, { op: 'mark' }>;
  assert.deepEqual([a.shape, a.to, a.label], ['arrow', { kind: 'el', ref: 5 }, 'from here']);
  assert.equal(parseLine('label 3')!.op, 'bad');
  assert.equal((parseLine('done: Saved it.') as Extract<Line, { op: 'done' }>).text, 'Saved it.');
  assert.equal((parseLine('Done! Opened it') as Extract<Line, { op: 'done' }>).text, 'Opened it');
  assert.equal((parseLine('done') as Extract<Line, { op: 'done' }>).text, '');
  assert.equal(parseLine('ask')!.op, 'bad');
  assert.equal(parseLine('look')!.op, 'look');
  assert.equal(parseLine('**done** finished')!.op, 'done');
  assert.equal(parseLine('`click 4`')!.op, 'click');
  assert.equal(parseLine('> 2) click 4')!.op, 'click');
  assert.equal(parseLine('clicked 4')!.op, 'bad');
  assert.equal(parseLine('42')!.op, 'bad');
  assert.equal(parseLine('```text'), null);
});

test('malformed lines never become another action', () => {
  const junk = ['I will now click the button.', 'Sure! Here are the steps:', '1.', 'click4', 'keyctrl+s', 'opennotepad', 'set "x"', 'set 4 x', 'drag 4', 'scroll', 'focus', 'window', 'type', 'say'];
  for (const j of junk) {
    const l = parseLine(j);
    assert.ok(l === null || l.op === 'bad', `${j} -> ${l?.op}`);
  }
});

test('open <id> is a double-click on that element, never a launch', () => {
  const l = parseLine('open 30') as Extract<Line, { op: 'click' }>;
  assert.deepEqual([l.op, l.count, l.target], ['click', 2, { kind: 'el', ref: 30 }]);
  assert.equal(parseLine('open #7')!.op, 'click');
  assert.equal((parseLine('open 7zip') as Extract<Line, { op: 'open' }>).op, 'open');
});

test('rejected action lines are marked so the rest of the reply can be stopped', () => {
  const r = parseLine('open youtube and search for lo-fi beats in the box') as Extract<Line, { op: 'bad' }>;
  assert.equal(r.op, 'bad');
  assert.equal(r.verb, 'open');
  assert.ok(isRejectedAction(r));
  assert.ok(isRejectedAction(parseLine('click the Save button')!));
  assert.ok(isRejectedAction(parseLine('type hello')!));
  assert.ok(!isRejectedAction(parseLine('The display reads 0.')!), 'prose is not an action');
  assert.ok(!isRejectedAction(parseLine('clicked 4')!));
});
