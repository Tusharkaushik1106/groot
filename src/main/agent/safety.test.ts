import { test } from 'node:test';
import assert from 'node:assert/strict';
import { elementRisk, isNoUtterance, isStopUtterance, isYesUtterance, keyRisk, launchRisk, matchRisk, passwordTextAllowed } from './safety';

const RISKY = [
  'Send', 'Send now', 'Post', 'Post comment', 'Publish', 'Tweet', 'Reply all', 'Submit', 'Submit order', 'Delete', 'Delete permanently',
  'Remove account', 'Discard', "Don't save", 'Empty Recycle Bin', 'Format', 'Uninstall', 'Install', 'Pay now', 'Buy now', 'Purchase',
  'Place order', 'Place your order', 'Checkout', 'Check out', 'Confirm payment', 'Transfer', 'Send money', 'Sign out everywhere',
  'Shut down', 'Restart', 'Subscribe', 'Clear browsing data', 'Factory reset', 'I agree', 'DELETE', 'send',
];
const SAFE = [
  'Send feedback', 'Sender', 'Sent Items', 'Postal code', 'Posts', 'Deleted Items', 'Format Painter', 'Format cells', 'Payment methods',
  'PayPal', 'Remove formatting', 'Undo delete', 'Installed apps', 'Save', 'Open', 'Reply', 'Search', 'Transfer files', 'Submit feedback',
  'Formatting', 'Inbox', 'Settings', 'Publisher', 'Paste', 'Display', 'Buying guide',
];

test('risk table: risky names', () => {
  const miss = RISKY.filter((n) => !matchRisk(n));
  assert.deepEqual(miss, []);
});

test('risk table: obvious false positives excluded', () => {
  const hit = SAFE.filter((n) => matchRisk(n));
  assert.deepEqual(hit, []);
});

test('elementRisk: roles matter', () => {
  assert.ok(elementRisk({ role: 'button', name: 'Send', flags: 'ki' }));
  assert.ok(elementRisk({ role: 'menuitem', name: 'Delete', flags: 'ki' }));
  assert.equal(elementRisk({ role: 'edit', name: 'Delete reason', flags: 'kv' }), null);
  assert.equal(elementRisk({ role: 'document', name: 'Send', flags: '' }), null);
  // a long link that merely contains the word is content, not a command
  assert.equal(elementRisk({ role: 'link', name: 'How to delete your browsing history safely', flags: 'ki' }), null);
  assert.ok(elementRisk({ role: 'link', name: 'Delete', flags: 'ki' }));
});

test('keyRisk', () => {
  const chat = [{ role: 'button', name: 'Send', flags: 'ki' }, { role: 'edit', name: 'Message', flags: 'kfv' }];
  const notepad = [{ role: 'document', name: 'Text editor', flags: 'kfv' }];
  assert.ok(keyRisk('enter', { focused: chat[1], windowElements: chat }));
  assert.ok(keyRisk('ctrl+enter', { focused: chat[1], windowElements: chat }));
  assert.equal(keyRisk('enter', { focused: notepad[0], windowElements: notepad }), null);
  assert.equal(keyRisk('delete', { focused: notepad[0], windowElements: notepad }), null);
  assert.equal(keyRisk('backspace', { focused: chat[1], windowElements: chat }), null);
  assert.ok(keyRisk('win+l', { windowElements: [] }));
  assert.ok(keyRisk('shift+delete', { focused: null, windowElements: [] }));
  assert.equal(keyRisk('shift+delete', { focused: notepad[0], windowElements: notepad }), null);
  // a disabled Send button does not make Enter risky
  assert.equal(keyRisk('enter', { focused: chat[1], windowElements: [{ role: 'button', name: 'Send', flags: 'd' }] }), null);
  // "Send feedback" does not make Enter risky
  assert.equal(keyRisk('enter', { focused: chat[1], windowElements: [{ role: 'button', name: 'Send feedback', flags: 'ki' }] }), null);
  // Enter on a focused risky button
  assert.ok(keyRisk('enter', { focused: { role: 'button', name: 'Delete', flags: 'kf' }, windowElements: [] }));
});

test('launchRisk', () => {
  assert.ok(launchRisk('C:\\Downloads\\setup.exe'));
  assert.ok(launchRisk('installer.msi'));
  assert.ok(launchRisk('script.ps1'));
  assert.equal(launchRisk('notepad'), null);
  assert.equal(launchRisk('https://example.com'), null);
});

test('password text must be literally from the user', () => {
  assert.ok(passwordTextAllowed('hunter2', ['log in with password hunter2']));
  assert.ok(!passwordTextAllowed('hunter3', ['log in with password hunter2']));
  assert.ok(!passwordTextAllowed('', ['x']));
});

test('utterance intents', () => {
  for (const s of ['stop', 'Stop!', 'cancel', 'never mind', 'nevermind', 'hey groot stop', 'forget it']) assert.ok(isStopUtterance(s), s);
  for (const s of ['stop the music', 'cancel my meeting', 'stop sharing']) assert.ok(!isStopUtterance(s), s);
  for (const s of ['yes', 'Yes, go ahead.', 'ok', 'do it', 'send it', 'sure']) assert.ok(isYesUtterance(s), s);
  for (const s of ['no', 'nope', "don't", 'cancel', 'wait']) assert.ok(isNoUtterance(s), s);
  assert.ok(!isYesUtterance('yes but change the subject first'));
});

test('risk checks are synchronous and fast', () => {
  const t0 = performance.now();
  for (let i = 0; i < 2000; i++) {
    matchRisk('Place your order now');
    keyRisk('enter', { focused: null, windowElements: [{ role: 'button', name: 'Send', flags: 'ki' }] });
  }
  const per = (performance.now() - t0) / 2000;
  assert.ok(per < 0.2, `per check ${per} ms`);
});
