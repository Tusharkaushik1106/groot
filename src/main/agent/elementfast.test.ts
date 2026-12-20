import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchElementCommand, pickElement } from './elementfast';
import { ElementRefs, type RefEntry } from './refs';
import type { UiElement } from '../../shared/types';

let id = 0;
function el(role: string, name: string, flags = 'ki', value?: string, y = 0): UiElement {
  id++;
  return { id, role, name, value, flags, hwnd: 7, rect: { x: 10 * id, y: y || 20 * id, w: 60, h: 20 } };
}

function list(els: UiElement[]): RefEntry[] {
  const r = new ElementRefs();
  return r.update(1, els).list;
}

const mail = list([
  el('menuitem', 'File'),
  el('menuitem', 'Edit'),
  el('button', 'Save'),
  el('button', 'Save as'),
  el('button', 'Send'),
  el('button', 'Send feedback'),
  el('tabitem', 'Inbox'),
  el('tabitem', 'Sent Items'),
  el('edit', 'Search', 'kfv'),
  el('edit', 'To', 'kv'),
  el('edit', 'Password', 'kvp'),
  el('checkbox', 'Remember me', 'kt'),
  el('checkbox', 'Dark mode', 'ktc'),
  el('treeitem', 'Archive', 'ke'),
  el('button', 'OK'),
  el('button', 'OK'),
  el('button', 'Reply'),
  el('button', 'Reply all'),
  el('text', 'Settings'),
  el('button', 'Settings (Ctrl+,)'),
  el('listitem', 'Result one', 'kl', undefined, 300),
  el('listitem', 'Result two', 'kl', undefined, 340),
  el('button', 'Disabled thing', 'd'),
]);
const ref = (name: string, role?: string) => mail.find((e) => e.el.name === name && (!role || e.el.role === role))!.ref;

const TABLE: Array<[string, string | null]> = [
  ['click save', `click ${ref('Save')}`],
  ['click Save as', `click ${ref('Save as')}`],
  ['press the save button', `click ${ref('Save')}`],
  ['click send', `click ${ref('Send')}`],
  ['click send feedback', `click ${ref('Send feedback')}`],
  ['open the file menu', `click ${ref('File')}`],
  ['switch to the sent items tab', `click ${ref('Sent Items')}`],
  ['go to the inbox tab', `click ${ref('Inbox')}`],
  ['select inbox', `click ${ref('Inbox')}`],
  ['click reply', `click ${ref('Reply')}`],
  ['click reply all', `click ${ref('Reply all')}`],
  ['click settings', `click ${ref('Settings (Ctrl+,)')}`],
  ['double click archive', `dclick ${ref('Archive')}`],
  ['right click inbox', `rclick ${ref('Inbox')}`],
  ['check remember me', `click ${ref('Remember me')}`],
  ['uncheck remember me', ''],
  ['turn off dark mode', `click ${ref('Dark mode')}`],
  ['expand archive', `click ${ref('Archive')}`],
  ['collapse archive', ''],
  ['type hello into search', `type ${ref('Search')} "hello"`],
  ['type "Q3 numbers" in the To field', `type ${ref('To')} "Q3 numbers"`],
  ['clear the search box', `set ${ref('Search')} ""`],
  ['focus the search box', `click ${ref('Search')}`],
  ['click the second result', `click ${ref('Result two')}`],
  ['click the first result', `click ${ref('Result one')}`],
  ['click the last result', `click ${ref('Result two')}`],
  // near misses / ambiguity -> model
  ['click ok', null],
  ['click sav', null],
  ['click the button next to send', null],
  ['click it', null],
  ['click result', null],
  ['type secret into password', null],
  ['click disabled thing', null],
  ['click the blue icon', null],
  ['open the file menu and then save', null],
  ['click something that does not exist', null],
  ['press edit', `click ${ref('Edit')}`],
];

test(`element fast path table (${TABLE.length} cases)`, () => {
  const fails: string[] = [];
  for (const [phrase, want] of TABLE) {
    const got = matchElementCommand(phrase, mail);
    const g = got ? got.lines.join(' | ') : null;
    if (g !== want) fails.push(`${JSON.stringify(phrase)} -> ${g} (want ${want})`);
  }
  assert.deepEqual(fails, []);
});

test('margin: a near-tie between two names is ambiguous', () => {
  const l = list([el('button', 'Export report'), el('button', 'Export reports')]);
  assert.equal(pickElement(l, 'export'), null);
  const l2 = list([el('button', 'Export'), el('button', 'Export all data to a file')]);
  assert.equal(pickElement(l2, 'export')!.el.name, 'Export');
});

test('role words filter', () => {
  const l = list([el('menuitem', 'View'), el('button', 'View')]);
  assert.equal(pickElement(l, 'view'), null); // tie without a role word
  assert.equal(pickElement(l, 'view menu')!.el.role, 'menuitem');
  assert.equal(pickElement(l, 'view button')!.el.role, 'button');
});
