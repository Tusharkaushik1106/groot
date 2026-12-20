import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchFastPath, spokenChord, stripFillers, findApp, shortcutAllowed, spokenPunctuation, notInstalledReply, type FastContext } from './fastpath';
import type { AppEntry, WindowInfo } from '../../shared/types';

const apps: AppEntry[] = [
  { name: 'Notepad', target: 'notepad' },
  { name: 'Google Chrome', target: 'C:\\Chrome\\chrome.exe' },
  { name: 'Word', target: 'winword' },
  { name: 'WordPad', target: 'wordpad' },
  { name: 'Spotify', target: 'spotify:' },
  { name: 'Visual Studio Code', target: 'code' },
  { name: 'Uninstall Spotify', target: 'unins.exe' },
  { name: 'Calculator', target: 'calc' },
];
const win = (hwnd: number, title: string, process: string): WindowInfo => ({ hwnd, title, process, pid: 1, rect: { x: 0, y: 0, w: 800, h: 600 }, minimized: false, foreground: false, elevated: false });
const windows = [win(1, 'Inbox - Outlook', 'outlook.exe'), win(2, 'Untitled - Notepad', 'notepad.exe'), win(3, 'GitHub - Google Chrome', 'chrome.exe')];
const inBrowser: FastContext = { apps, windows, fgProcess: 'chrome.exe' };
const inNotepad: FastContext = { apps, windows, fgProcess: 'notepad.exe' };
const inUnknown: FastContext = { apps, windows, fgProcess: 'someapp.exe' };

/** [phrase, expected lines joined by " | " or null for no match, context] */
const TABLE: Array<[string, string | null, FastContext?]> = [
  // open / launch
  ['open notepad', 'open "Notepad"'],
  ['Hey Groot, please open Notepad.', 'open "Notepad"'],
  ['can you launch chrome for me', 'open "Google Chrome"'],
  ['start word', 'open "Word"'],
  ['open wordpad', 'open "WordPad"'],
  ['open vs code', 'open "Visual Studio Code"'],
  ['open spotify', 'open "Spotify"'],
  ['open notpad', 'open "Notepad"'],
  ['open calculator', 'open "Calculator"'],
  ['open youtube', 'open https://www.youtube.com'],
  ['go to github.com', 'open https://github.com'],
  ['open https://example.com/path', 'open https://example.com/path'],
  ['open settings', 'open ms-settings:'],
  ['open display settings', 'open ms-settings:display'],
  ['open settings > bluetooth', 'open ms-settings:bluetooth'],
  ['go to the sound settings', 'open ms-settings:sound'],
  ['open downloads', 'open shell:Downloads'],
  ['open my documents folder', 'open shell:Personal'],
  ['open taskmgr.exe', 'open taskmgr.exe'],
  ['open it', null],
  ['open the report I was working on', null],
  ['open the first one', null],
  ['open zorblax', null],
  ['open notes.txt', null],
  ['start a timer for 5 minutes', null],
  // switch / focus
  ['switch to outlook', 'focus "Inbox - Outlook"'],
  ['go back to chrome', 'focus "GitHub - Google Chrome"'],
  ['switch to notepad', 'focus "Untitled - Notepad"'],
  ['switch to calculator', 'open "Calculator"'],
  ['switch to the other window', null],
  ['switch to the inbox tab', null],
  // window ops
  ['close this window', 'window close'],
  ['close notepad', 'window close "Untitled - Notepad"'],
  ['minimize', 'window min'],
  ['maximize this window', 'window max'],
  ['snap this window to the left', 'window left'],
  ['move it to the right half', 'window right'],
  ['close', null],
  ['close the door', null],
  // scroll
  ['scroll down', 'scroll down 5'],
  ['scroll up a lot', 'scroll up 15'],
  ['scroll down a little', 'scroll down 2'],
  ['scroll down 3 times', 'scroll down 15'],
  ['scroll to the top', 'key ctrl+home'],
  ['go to the bottom of the page', 'key ctrl+end'],
  ['page down', 'key pagedown'],
  ['scroll down a page', 'key pagedown'],
  // keys
  ['press ctrl shift t', 'key ctrl+shift+t'],
  ['hit enter', 'key enter'],
  ['press control plus s', 'key ctrl+s'],
  ['press alt f4', 'key alt+f4'],
  ['press the windows key', 'key win'],
  ['press down 3 times', 'key down*3'],
  ['press escape twice', 'key esc*2'],
  ['press page down', 'key pagedown'],
  ['press the save button', null],
  // universal shortcuts
  ['undo', 'key ctrl+z', inUnknown],
  ['copy that', 'key ctrl+c', inUnknown],
  ['paste', 'key ctrl+v', inUnknown],
  ['select all', 'key ctrl+a', inUnknown],
  // app-aware shortcuts: browser vs not
  ['new tab', 'key ctrl+t', inBrowser],
  ['new tab', null, inUnknown],
  ['close tab', 'key ctrl+w', inBrowser],
  ['reopen closed tab', 'key ctrl+shift+t', inBrowser],
  ['reopen closed tab', null, inNotepad],
  ['go back', 'key alt+left', inBrowser],
  ['go back', null, inNotepad],
  ['refresh the page', 'key f5', inBrowser],
  ['refresh', null, inUnknown],
  ['zoom in', 'key ctrl+=', inBrowser],
  ['zoom in', null, inNotepad],
  ['find', 'key ctrl+f', inNotepad],
  ['find on page', 'key ctrl+f', inBrowser],
  ['find', null, inUnknown],
  ['go to the address bar', 'key ctrl+l', inBrowser],
  ['go to the address bar', null, inUnknown],
  ['save', 'key ctrl+s', inNotepad],
  ['save it', null, inBrowser],
  ['save', null, { apps, windows, fgProcess: '' }],
  // system
  ['show desktop', 'key win+d'],
  ['take a screenshot', 'key win+shift+s'],
  ['lock the computer', 'confirm Lock the PC? | key win+l'],
  ['open task manager', 'key ctrl+shift+esc'],
  ['volume up', 'key volumeup*5'],
  ['turn the volume down', 'key volumedown*5'],
  ['mute', 'key volumemute'],
  ['pause the music', 'key playpause'],
  ['next song', 'key nexttrack'],
  ['previous track', 'key prevtrack'],
  // type
  ['type hello world', 'type "hello world"'],
  ['type hello from groot', 'type "hello from groot"'],
  ['hey groot, type thanks please', 'type "thanks please"'],
  ['type "Hello, World!"', 'type "Hello, World!"'],
  ['dictate Dear Sam, thanks for the update', 'type "Dear Sam, thanks for the update"'],
  ['type hello and press enter', 'type "hello" enter'],
  ['type salt and pepper', 'type "salt and pepper"'],
  ['type a poem about cats', null],
  ['type hello into the search box', null],
  ['type my password', 'type "my password"'],
  // web search
  ['google best pizza near me', 'open https://www.google.com/search?q=best+pizza+near+me'],
  ['search the web for Rust lifetimes', 'open https://www.google.com/search?q=Rust+lifetimes'],
  // compound
  ['open notepad and type hello', 'open "Notepad" | wait "Notepad" | type "hello"'],
  ['open chrome then new tab', 'open "Google Chrome" | wait "Chrome" | key ctrl+t', inBrowser],
  ['scroll down and then copy', 'scroll down 5 | key ctrl+c', inUnknown],
  ['open notepad and write a poem', null],
  ['open notepad and type hello and close it', 'open "Notepad" | wait "Notepad" | type "hello and close it"'],
  // model territory
  ['click the save button', null],
  ['if there is an update, install it', null],
  ['what apps are open?', null],
  ['reply to the last email', null],
  ['make it bold', null],
  ['now make it bold', null],
  ['send the email', null],
];

test(`fast path table (${TABLE.length} phrases)`, () => {
  const fails: string[] = [];
  for (const [phrase, want, ctx] of TABLE) {
    const got = matchFastPath(phrase, ctx ?? inNotepad);
    const g = got ? got.lines.join(' | ') : null;
    if (g !== want) fails.push(`${JSON.stringify(phrase)} [${(ctx ?? inNotepad).fgProcess}] -> ${g} (want ${want})`);
  }
  assert.deepEqual(fails, []);
  assert.ok(TABLE.length >= 60);
});

test('fast path replies are short sentences', () => {
  assert.equal(matchFastPath('open notepad', inNotepad)!.reply, 'Opened Notepad.');
  assert.equal(matchFastPath('press ctrl s', inNotepad)!.reply, 'Pressed Ctrl+S.');
  assert.match(matchFastPath('open notepad and type hello', inNotepad)!.reply, /Opened Notepad, then typed it/);
});

test('stripFillers keeps case', () => {
  assert.equal(stripFillers('Hey Groot, could you please type Hello World'), 'type Hello World');
  assert.equal(stripFillers('ok groot open chrome now.'), 'open chrome');
  assert.equal(stripFillers('open chrome, groot'), 'open chrome');
  assert.equal(stripFillers('type hello from groot'), 'type hello from groot');
});

test('spokenChord', () => {
  assert.equal(spokenChord('ctrl shift t'), 'ctrl+shift+t');
  assert.equal(spokenChord('control-c'), 'ctrl+c');
  assert.equal(spokenChord('f 5'), 'f5');
  assert.equal(spokenChord('up arrow'), 'up');
  assert.equal(spokenChord('the thing'), null);
});

test('findApp prefers exact and avoids uninstallers', () => {
  assert.equal(findApp('word', apps)!.target, 'winword');
  assert.equal(findApp('spotify', apps)!.target, 'spotify:');
  assert.equal(findApp('notepad', [])!.target, 'notepad');
  assert.equal(findApp('nothing here', apps), null);
});

test('shortcut app table', () => {
  assert.ok(shortcutAllowed('browser', 'msedge.exe'));
  assert.ok(shortcutAllowed('browser', 'ARC.EXE'));
  assert.ok(!shortcutAllowed('browser', 'notepad.exe'));
  assert.ok(shortcutAllowed('any', ''));
  assert.ok(!shortcutAllowed('docs', ''));
  assert.ok(shortcutAllowed('nav', 'explorer.exe'));
});

test('compound requests with a second action go to the model', () => {
  const ctx = { apps, windows, fgProcess: 'chrome.exe' };
  assert.equal(matchFastPath('search the web for best pizza in Pune and open the first result', ctx), null);
  assert.equal(matchFastPath('google cats then click the first link', ctx), null);
  assert.equal(matchFastPath('open notepad, then write a poem', ctx), null);
  assert.ok(matchFastPath('google rock and roll', ctx), 'a query containing "and" is still one search');
  assert.equal(matchFastPath('open notepad and type hi', ctx)!.lines.join(' | '), 'open "Notepad" | wait "Notepad" | type "hi"');
});

test('spoken punctuation, long dictation and "not installed"', () => {
  assert.equal(spokenPunctuation('dear team comma new line the release moves to friday period'), 'dear team,\nthe release moves to friday.');
  assert.equal(spokenPunctuation('is it done question mark'), 'is it done?');
  const long = 'type hi team just a quick update we finished the onboarding flow and the payment screens are in review today the only open risk is the translation work which should land by thursday thanks for all the help this week';
  assert.match(matchFastPath(long, inNotepad)!.lines[0], /^type "hi team .*in review today.*translation work.*this week"$/);
  assert.equal(matchFastPath('type hello into search', inNotepad), null, 'a target field still goes elsewhere');
  const many = { apps: [...apps, ...['Photos', 'Paint', 'Outlook', 'Teams', 'Excel'].map((n) => ({ name: n, target: n }))], windows, fgProcess: 'notepad.exe' };
  assert.match(notInstalledReply('open photoshop', many)!, /^Photoshop isn't installed/);
  assert.equal(notInstalledReply('open notepad', many), null);
  assert.equal(notInstalledReply('open the file menu', many), null);
  assert.equal(notInstalledReply('open youtube', many), null);
  assert.equal(notInstalledReply('open photoshop', { apps, windows }), null, 'app list too small to be sure');
  assert.equal(notInstalledReply('open spotfy', many), null, 'one letter off: the fast path opens Spotify');
  assert.match(notInstalledReply('open sputafy', many)!, /Did you mean Spotify\?/);
});
