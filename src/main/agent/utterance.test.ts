import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanUtterance, isAckOnly, isContinuation, isCorrection, isShowRequest, isWakeOnly, mergeUtterances, promisesMore, smallTalkReply, stripWake } from './utterance';
import { buildVocab, cleanName, correctTargets, correctTranscript, soundKey } from './correct';

test('wake phrase, including misheard forms from the real session', () => {
  assert.equal(stripWake('Hey Grute open my brave browser'), 'open my brave browser');
  assert.equal(stripWake('Hello Grute, open my brave browser'), 'open my brave browser');
  assert.equal(stripWake('hey groot, what time is it'), 'what time is it');
  assert.equal(stripWake('Hey root open notepad'), 'open notepad');
  assert.equal(stripWake('group these files'), 'group these files', 'bare "group" is a word, not the wake phrase');
  assert.ok(isWakeOnly('Hey grut'));
  assert.ok(isWakeOnly('Hello Grute'));
  assert.ok(isWakeOnly('Groot!'));
  assert.ok(!isWakeOnly('Hey grut open notepad'));
});

test('acknowledgements', () => {
  for (const s of ['Yeah', 'Yep.', 'Okay', 'Hmm', 'Dear', 'yeah okay', 'Mhm']) assert.ok(isAckOnly(s), s);
  for (const s of ['Yeah, now go to GitHub', 'okay open notepad', 'profile']) assert.ok(!isAckOnly(s), s);
  assert.equal(cleanUtterance('Yeah, now go to GitHub'), 'now go to GitHub');
  assert.equal(cleanUtterance('Yep and scroll down'), 'and scroll down');
  assert.equal(cleanUtterance('Right click the file'), 'Right click the file');
  assert.equal(cleanUtterance('Yeah, hey grute, open it'), 'open it');
});

test('continuations and corrections (utterance pairs from the real session)', () => {
  assert.ok(isContinuation('Hey Grute open my brave browser', 'and go to my hub?'));
  assert.ok(isContinuation('and go to my hub?', 'Yeah and search for my gitub'));
  assert.ok(isContinuation('Yeah and search for my gitub', 'profile'));
  assert.ok(isContinuation('Yep, never mind go to my wrap, open my wrap browser', 'where the code is running'));
  assert.ok(isContinuation('And search for', "Let's go to my profile first"), 'previous ended on an open word');
  assert.ok(isContinuation('Open Notepad and write a message for', 'Porov'));
  assert.ok(!isContinuation('Open my brave browser', 'Open LinkedIn'), 'a new command');
  assert.ok(!isContinuation('Go to my first post', 'No, no, just go back and show me my experience, Paige'));
  assert.ok(!isContinuation('go to github', 'Rather than that can you just go to my GitHub and my profile?'));
  assert.ok(isCorrection('never mind, open discord'));
  assert.equal(mergeUtterances('Hey Grute open my brave browser', 'and go to my hub?'), 'open my brave browser and go to my hub?');
  assert.equal(mergeUtterances('Yeah and search for my gitub', 'profile'), 'and search for my gitub profile');
});

test('small talk gets a tiny local reply', () => {
  assert.equal(smallTalkReply('How you doing?'), 'All good.');
  assert.equal(smallTalkReply('Hi'), 'Hi.');
  assert.equal(smallTalkReply('thanks groot'), "You're welcome.");
  assert.equal(smallTalkReply('Hi Burdov'), null);
  assert.equal(smallTalkReply('open notepad'), null);
});

test('show requests', () => {
  assert.ok(isShowRequest('show me where the wifi setting is'));
  assert.ok(isShowRequest('where is the save button?'));
  assert.ok(!isShowRequest('show me my experience page'));
  assert.ok(!isShowRequest('open notepad'));
});

test('misheard names: corrected against apps, windows and on-screen names', () => {
  const vocab = buildVocab(
    ['Notepad', 'Brave', 'Warp', 'Discord', 'LinkedIn', 'Google Chrome', 'Word'],
    [
      { title: 'General | SANJAY CHUR CHUR - Discord', process: 'discord.exe' },
      { title: '✳ morluto/rea skill download', process: 'warp.exe' },
      { title: '(1) Feed | LinkedIn - Brave', process: 'brave.exe' },
    ],
    ['general-chat', 'GitHub', 'Experience', 'Inbox'],
  );
  const c = (s: string) => correctTranscript(s, vocab).text;
  assert.equal(c('open my notebad and write a message'), 'open my Notepad and write a message');
  assert.match(c('open my wrap browser'), /^open my warp browser$/i);
  assert.equal(c('search for my gitub profile'), 'search for my GitHub profile');
  assert.equal(c('go to the journal chat'), 'go to the general-chat');
  assert.equal(c('search linked in here'), 'search LinkedIn here');
  // no false corrections
  assert.equal(c('open notepad'), 'open notepad');
  assert.equal(c('go to my profile'), 'go to my profile');
  assert.equal(c('open word'), 'open word');
  assert.equal(c('write a message for Porov'), 'write a message for Porov');
  assert.equal(c('scroll down a bit'), 'scroll down a bit');
  const r = correctTranscript('open my notebad', vocab);
  assert.deepEqual(r.corrections, [{ from: 'notebad', to: 'Notepad' }]);
  assert.equal(soundKey('notebad'), soundKey('notepad'));
});

test('A1: correction only touches target names, never verbs, everyday words or dictated text', () => {
  const vocab = buildVocab(
    ['Notepad', 'Brave', 'Warp', 'Discord', 'Close', 'Search'],
    [{ title: 'Untitled - Notepad', process: 'notepad.exe' }, { title: 'GitHub - Brave', process: 'brave.exe' }],
    ['Search', 'Close', 'GitHub', 'Release notes'],
  );
  const c = (s: string) => correctTargets(s, vocab).text;
  // the three corruptions observed in the sandbox
  assert.equal(c('type dear team the release moves to friday'), 'type dear team the release moves to friday');
  assert.equal(c('type the only open risk is the translation work'), 'type the only open risk is the translation work');
  assert.equal(c('switch to notepad'), 'switch to notepad');
  // targets still corrected
  assert.match(c('open my notebad and write a message for Porov'), /^open my notepad and write a message for Porov$/i);
  assert.equal(c('go to my gitub profile'), 'go to my GitHub profile');
  assert.match(c('open my wrap browser'), /^open my warp browser$/i);
  // query text after "search" is not a target; the site after "on" is
  assert.equal(c('search for my gitub profile'), 'search for my gitub profile');
  assert.equal(c('search lo-fi beats on brve'), 'search lo-fi beats on brave');
  // quoted / dictated content
  assert.equal(c('write "the release moves"'), 'write "the release moves"');
  assert.equal(c('say the release moves'), 'say the release moves');
});

test('A5: channel names with decorations are matched ("journal chat" -> general-chat)', () => {
  assert.equal(cleanName('general-chat (text channel)'), 'general-chat');
  assert.equal(cleanName('#general-chat'), 'general-chat');
  assert.equal(cleanName('Inbox (3 unread)'), 'Inbox');
  const vocab = buildVocab([], [{ title: '#announcements | Friends - Discord', process: 'discord.exe' }], ['general-chat (text channel)', 'memes (text channel)', 'Lounge (voice channel)']);
  assert.equal(correctTargets('and go to the journal chat?', vocab).text, 'and go to the general-chat?');
  assert.equal(correctTargets('General Jart', vocab).text, 'general-chat');
});

test('B4: a done that promises a further step', () => {
  assert.ok(promisesMore("Opened your profile. I'll click Experience next."));
  assert.ok(promisesMore('Scrolled down; next I will open the first post.'));
  assert.ok(!promisesMore('Opened your profile.'));
  assert.ok(!promisesMore('Done. Let me know if you need anything else.'));
  assert.ok(!promisesMore('Let me know.'));
});
