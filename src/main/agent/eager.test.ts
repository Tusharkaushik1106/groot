import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recognizedCommand, confirmAnswer, isContentFree, isDangling, matchDispatched, normWords, opensWithRetraction, readyClauses, splitClauses, stableWordCount, textFromClause } from './eager';
import { buildVocab, correctTargets } from './correct';

test('A: clauses split only where the next clause starts with a command', () => {
  assert.deepEqual(splitClauses('open slack and go to general and write hello team').map((c) => c.text), ['open slack', 'go to general', 'write hello team']);
  assert.deepEqual(splitClauses('Open Slack, then go to general.').map((c) => c.text), ['Open Slack', 'go to general.']);
  assert.deepEqual(splitClauses('open notepad and then type hi').map((c) => c.text), ['open notepad', 'type hi']);
  assert.deepEqual(splitClauses('open slack after that go to general').map((c) => c.text), ['open slack', 'go to general']);
  assert.deepEqual(splitClauses('search for salt and pepper').map((c) => c.text), ['search for salt and pepper']);
  assert.deepEqual(splitClauses('open the black and white photo').map((c) => c.text), ['open the black and white photo']);
});

test('A: a leading clause is ready only when complete, stable, not content and not retracted', () => {
  const s = 'open slack and go to general and write hello team';
  // "go" is the newest word: not stable yet
  assert.equal(readyClauses('open slack and go', 3, 0).length, 0);
  assert.deepEqual(readyClauses('open slack and go to', 4, 0).map((c) => c.text), ['open slack']);
  assert.deepEqual(readyClauses(s, 10, 0).map((c) => c.text), ['open slack', 'go to general']);
  assert.deepEqual(readyClauses(s, 10, 1).map((c) => c.text), ['go to general']);
  // content clauses (and everything after them) wait for the final
  assert.equal(readyClauses('write hello team and open notepad', 7, 0).length, 0);
  assert.equal(readyClauses('message kartik and open notepad', 6, 0).length, 0);
  // a retraction anywhere after it
  assert.equal(readyClauses('open slack and go to general no wait', 8, 0).length, 0);
  assert.equal(readyClauses('open slack and go to general actually', 7, 0).length, 0);
  assert.equal(readyClauses('open slack and go to general I mean', 8, 0).length, 0);
});

test('A: stable words from the frozen prefix, or identical leading words in two partials', () => {
  assert.equal(stableWordCount('open sla', 'open slack and', undefined), 1);
  assert.equal(stableWordCount('open slack and', 'open slack and go', undefined), 3);
  assert.equal(stableWordCount('open slack', 'open snack and', undefined), 1);
  assert.equal(stableWordCount('', 'open slack and go to', 'open slack and '.length), 3);
  assert.equal(stableWordCount('', 'open slack and go to', 'open slack an'.length), 2);
});

test('A: the final transcript minus the dispatched clauses, matched on words', () => {
  const d = [normWords('open slack'), normWords('go to general')];
  const f = 'Open Slack, and go to General, and write hello team.';
  const m = matchDispatched(f, d);
  assert.equal(m.matched, 2);
  assert.equal(textFromClause(f, m.clauses, m.matched), 'write hello team.');
  const r = matchDispatched('open snack and go to general', [normWords('open slack')]);
  assert.equal(r.matched, 0);
  assert.equal(textFromClause('open slack and go to general', matchDispatched('open slack and go to general', d).clauses, 2), '');
});

test('C: dangling fragments', () => {
  for (const s of ['and I', 'Yeah and I', 'open', 'go to', 'open my', 'and then', 'so the', 'search for', 'I want to', 'um']) assert.ok(isDangling(s), s);
  for (const s of ['send it', 'open notepad', 'show me where the github link is', 'text her', 'turn it on', 'play', 'close', 'go back']) assert.ok(!isDangling(s), s);
  assert.ok(isContentFree('and I'));
  assert.ok(!isContentFree('open notepad and'));
});

test('D: spoken answers to a pending approval', () => {
  for (const s of ['no', "Don't send it", 'dont', 'cancel', 'stop', 'never mind', 'nope', 'do not']) assert.equal(confirmAnswer(s), false, s);
  for (const s of ['yes', 'yeah', 'send it', 'go ahead', 'do it', 'okay', 'ok go ahead', 'yes please', 'sure']) assert.equal(confirmAnswer(s), true, s);
  for (const s of ['open notepad', 'what is it sending', 'yes and also open notepad']) assert.equal(confirmAnswer(s), null, s);
});

test('B: only a stop or retraction opener holds a running task', () => {
  for (const s of ['no', 'wait', 'stop', 'actually', 'never mind', "don't"]) assert.ok(opensWithRetraction(s), s);
  for (const s of ['open slack', 'and go to general', 'notepad']) assert.ok(!opensWithRetraction(s), s);
});

test('F: name correction leaves ordinary words alone (cases from the real session)', () => {
  const vocab = buildVocab(
    ['Paint', 'Slack', 'Notepad', 'Warp', 'Star Citizen'],
    [{ title: 'general (Channel) - Acme - Slack', process: 'slack.exe' }],
    ['Activity', 'Star channel', 'Home', 'DMs', 'general'],
  );
  const c = (s: string) => correctTargets(s, vocab).text;
  assert.equal(c("Don't send it"), "Don't send it");
  assert.equal(c('And go to the Activity panel'), 'And go to the Activity panel');
  assert.equal(c('go to the channel'), 'go to the channel');
  assert.equal(c('Activity panel'), 'Activity panel');
  // installed apps only after open / launch / start / switch to
  assert.equal(c('click paynt'), 'click paynt');
  assert.match(c('open paynt'), /^open Paint$/);
  // first sound must match
  assert.equal(c('open faint'), 'open faint');
  // real mishearings still corrected
  assert.equal(c('open my notebad'), 'open my Notepad');
  assert.match(c('switch to slak'), /^switch to slack$/i);
});

test('A: recognition: complete commands fire without a following word', () => {
  const names = ['Discord', 'Visual Studio Code', 'Notepad', 'Notepad++', 'Slack', 'Google Chrome'];
  assert.ok(recognizedCommand('open discord', names));
  assert.ok(recognizedCommand('switch to slack', names));
  assert.ok(recognizedCommand('please open my Slack', names));
  assert.ok(recognizedCommand('open visual studio code', names));
  assert.ok(!recognizedCommand('open visual', names), 'a longer installed name starts with it');
  assert.ok(!recognizedCommand('open visual studio', names));
  assert.ok(!recognizedCommand('open google', names));
  assert.ok(!recognizedCommand('open disc', names));
  assert.ok(!recognizedCommand('no wait open discord', names), 'retraction');
  assert.ok(recognizedCommand('scroll down', names));
  assert.ok(recognizedCommand('go back', names));
  assert.ok(recognizedCommand('new tab', names));
  assert.ok(recognizedCommand('close this window', names));
  assert.ok(!recognizedCommand('type hello', names));
  assert.ok(!recognizedCommand('delete this file', names));
});
