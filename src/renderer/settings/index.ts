import type { SettingsApi } from '../../preload/settings';
import type { BackendAvailability, BackendId, ModelChoice, Settings } from '../../shared/types';

const groot = (window as unknown as { groot: SettingsApi }).groot;
const root = document.getElementById('root')!;

let s: Settings;

/* ------------------------------------------------------------------ tiny DOM helper */
type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | ((e: Event) => void)> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === 'function') n.addEventListener(k.replace(/^on/, ''), v);
    else if (v === true) n.setAttribute(k, '');
    else if (v !== false) n.setAttribute(k, v);
  }
  for (const c of children) if (c) n.append(c);
  return n;
}

/** Renders text with `code` spans. */
function rich(text: string): DocumentFragment {
  const f = document.createDocumentFragment();
  text.split(/(`[^`]+`)/).forEach((part) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) f.append(h('code', {}, part.slice(1, -1)));
    else if (part) f.append(part);
  });
  return f;
}

async function save(patch: Partial<Settings>): Promise<void> {
  s = await groot.set(patch);
}

function labelBlock(label: string, help?: string): HTMLElement {
  return h('div', {}, h('span', { class: 'label' }, label), help ? h('span', { class: 'help' }, help) : null);
}

/* ------------------------------------------------------------------ controls */
type BoolKey = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];

function toggle(key: BoolKey, label: string, help: string): HTMLElement {
  const id = `t-${key}`;
  const input = h('input', { type: 'checkbox', id, role: 'switch' });
  input.checked = s[key];
  input.addEventListener('change', () => void save({ [key]: input.checked } as Partial<Settings>));
  const row = h('div', { class: 'row' }, h('label', { for: id }, labelBlock(label, help)), h('span', { class: 'switch' }, input, h('span')));
  row.dataset.key = key;
  return row;
}

function segmented<T extends string>(
  current: T,
  options: { value: T; label: string }[],
  onPick: (v: T) => void,
  ariaLabel: string,
): HTMLElement {
  const wrap = h('div', { class: 'seg', role: 'group', 'aria-label': ariaLabel });
  const buttons = options.map((o) => {
    const b = h('button', { type: 'button', 'aria-pressed': String(o.value === current) }, o.label);
    b.addEventListener('click', () => {
      buttons.forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      onPick(o.value);
    });
    return b;
  });
  wrap.append(...buttons);
  return wrap;
}

function choiceRow<K extends 'tier' | 'review' | 'actionPace' | 'vision' | 'captions'>(
  key: K,
  label: string,
  options: { value: Settings[K]; label: string; help: string }[],
): HTMLElement {
  const help = h('span', { class: 'help' });
  const setHelp = (v: Settings[K]) => (help.textContent = options.find((o) => o.value === v)?.help ?? '');
  setHelp(s[key]);
  const seg = segmented(
    s[key] as string,
    options.map((o) => ({ value: o.value as string, label: o.label })),
    (v) => {
      setHelp(v as Settings[K]);
      void save({ [key]: v } as Partial<Settings>);
    },
    label,
  );
  return h('div', { class: 'row' }, h('div', {}, h('span', { class: 'label' }, label), help), seg);
}

/* ------------------------------------------------------------------ backends */
const BACKENDS: { id: BackendId; name: string; what: string; fix: string }[] = [
  {
    id: 'claude',
    name: 'Claude',
    what: 'Uses your Claude plan through the Claude Code app on this PC.',
    fix: 'Install Claude Code, then run `claude` once in a terminal to sign in.',
  },
  {
    id: 'codex',
    name: 'Codex',
    what: 'Uses your ChatGPT plan through the Codex app on this PC.',
    fix: 'Install the Codex CLI, then run `codex login` in a terminal to sign in.',
  },
];

function describe(a: BackendAvailability | null, fix: string): { kind: 'wait' | 'ok' | 'bad'; text: string } {
  if (!a) return { kind: 'wait', text: 'Checking…' };
  if (a.ok) {
    const how = a.auth === 'subscription' ? 'Signed in with your plan' : a.auth === 'apiKey' ? 'Using an API key from your environment' : 'Ready';
    return { kind: 'ok', text: `${how}${a.version ? `, version ${a.version}` : ''}.` };
  }
  return { kind: 'bad', text: a.reason || fix };
}

function backendSection(): HTMLElement {
  const cards: HTMLButtonElement[] = [];
  const models = h('select', { 'aria-label': 'Model' });
  const modelHelp = h('span', { class: 'help' });

  async function loadModels(): Promise<void> {
    models.replaceChildren(h('option', { value: '' }, 'Loading models…'));
    let list: ModelChoice[] = [];
    try {
      list = await groot.backendModels(s.backend);
    } catch {
      list = [];
    }
    const chosen = s.models[s.backend] ?? '';
    models.replaceChildren(
      h('option', { value: '' }, 'Pick for me based on speed'),
      ...list.map((m) => h('option', { value: m.id }, `${m.label} (${m.tier === 'fastest' ? 'fastest' : m.tier === 'balanced' ? 'balanced' : 'smartest'})`)),
    );
    if (chosen && !list.some((m) => m.id === chosen)) models.append(h('option', { value: chosen }, chosen));
    models.value = chosen;
    modelHelp.textContent = list.length
      ? 'Leave this on automatic unless you need a specific model.'
      : 'The model list is not available right now; Groot picks one from the speed setting.';
  }
  models.addEventListener('change', () => {
    const next = { ...s.models };
    if (models.value) next[s.backend] = models.value;
    else delete next[s.backend];
    void save({ models: next });
  });

  for (const b of BACKENDS) {
    const state = h('div', { class: 'state', 'data-s': 'wait' }, h('span', { class: 'dot' }), h('span', {}, 'Checking…'));
    const recheck = h('button', { type: 'button', class: 'btn small recheck', hidden: true }, 'Check again');
    const card = h(
      'button',
      { type: 'button', class: 'card', 'aria-pressed': String(s.backend === b.id) },
      h('span', { class: 'name' }, b.name),
      h('span', { class: 'what' }, b.what),
      state,
    );
    const check = async () => {
      const set = (a: BackendAvailability | null) => {
        const d = describe(a, b.fix);
        state.dataset.s = d.kind;
        (state.lastChild as HTMLElement).replaceChildren(rich(d.text));
        recheck.hidden = d.kind !== 'bad';
      };
      set(null);
      try {
        set(await groot.backendStatus(b.id));
      } catch (err) {
        set({ ok: false, reason: String(err) });
      }
    };
    recheck.addEventListener('click', (e) => {
      e.stopPropagation();
      void check();
    });
    card.append(recheck);
    card.addEventListener('click', () => {
      if (s.backend === b.id) return;
      cards.forEach((c) => c.setAttribute('aria-pressed', String(c === card)));
      void save({ backend: b.id }).then(loadModels);
    });
    cards.push(card);
    void check();
  }
  void loadModels();

  return h(
    'section',
    {},
    h('h2', {}, 'AI model'),
    h('div', { class: 'row stack' }, labelBlock('Which account Groot uses', 'Groot runs on your own subscription through the app you already have installed.'), h('div', { class: 'backends' }, ...cards)),
    choiceRow('tier', 'Speed', [
      { value: 'fastest', label: 'Fastest', help: 'The quickest model. Best for everyday clicks and typing.' },
      { value: 'balanced', label: 'Balanced', help: 'A bit slower, better at multi-step tasks.' },
      { value: 'smartest', label: 'Smartest', help: 'The most capable model. Noticeably slower to respond.' },
    ]),
    h('div', { class: 'row' }, h('div', {}, h('span', { class: 'label' }, 'Model'), modelHelp), models),
  );
}

/* ------------------------------------------------------------------ hotkeys */
const CODE_KEYS: Record<string, string> = {
  Space: 'Space', Enter: 'Enter', Tab: 'Tab', Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', ArrowUp: 'Up', ArrowDown: 'Down',
  ArrowLeft: 'Left', ArrowRight: 'Right', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  Insert: 'Insert', Delete: 'Delete', Backspace: 'Backspace', Pause: 'Pause',
};
function keyFromCode(code: string): string | null {
  let m: RegExpMatchArray | null;
  if ((m = code.match(/^Key([A-Z])$/))) return m[1];
  if ((m = code.match(/^Digit(\d)$/))) return m[1];
  if ((m = code.match(/^Numpad(\d)$/))) return `num${m[1]}`;
  if ((m = code.match(/^F(\d{1,2})$/))) return `F${m[1]}`;
  return CODE_KEYS[code] ?? null;
}
const pretty = (acc: string) => (acc ? acc.replace(/Control/g, 'Ctrl').replace(/Super/g, 'Win').replace(/\+/g, ' + ') : 'Not set');

function hotkeyRow(which: 'toggle' | 'pushToTalk', label: string, help: string): HTMLElement {
  const cap = h('button', { type: 'button', class: 'keycap' }, pretty(s.hotkeys[which]));
  const clear = which === 'pushToTalk' ? h('button', { type: 'button', class: 'btn small' }, 'Turn off') : null;
  const msg = h('div', { class: 'msg', role: 'status' });
  let capturing = false;

  const stop = () => {
    if (!capturing) return;
    capturing = false;
    cap.dataset.capturing = '0';
    cap.textContent = pretty(s.hotkeys[which]);
    window.removeEventListener('keydown', onKey, true);
    groot.capture(false);
  };
  const onKey = async (e: KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) return stop();
    const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super'].filter(Boolean) as string[];
    cap.textContent = mods.length ? pretty(mods.join('+')) + ' + …' : 'Press the keys…';
    const key = keyFromCode(e.code);
    if (!key) return; // modifier only so far
    const isF = /^F\d+$/.test(key);
    if (!isF && !mods.some((m) => m !== 'Shift')) {
      msg.dataset.kind = 'bad';
      msg.textContent = 'Use Ctrl, Alt or Win with another key, so the shortcut does not clash with normal typing.';
      return;
    }
    const acc = [...mods, key].join('+');
    const other = which === 'toggle' ? s.hotkeys.pushToTalk : s.hotkeys.toggle;
    if (acc === other) {
      msg.dataset.kind = 'bad';
      msg.textContent = 'That combination is already used by the other Groot shortcut.';
      return;
    }
    const r = await groot.testHotkey(acc);
    if (!r.ok) {
      msg.dataset.kind = 'bad';
      msg.textContent = r.reason ?? 'That combination cannot be used.';
      return;
    }
    stop();
    await save({ hotkeys: { ...s.hotkeys, [which]: acc } });
    cap.textContent = pretty(acc);
    msg.dataset.kind = 'ok';
    msg.textContent = `Saved. ${pretty(acc)} now works everywhere.`;
  };
  cap.addEventListener('click', () => {
    if (capturing) return stop();
    capturing = true;
    msg.textContent = '';
    cap.dataset.capturing = '1';
    cap.textContent = 'Press the keys…';
    groot.capture(true);
    window.addEventListener('keydown', onKey, true);
  });
  cap.addEventListener('blur', stop);
  clear?.addEventListener('click', async () => {
    await save({ hotkeys: { ...s.hotkeys, pushToTalk: '' } });
    cap.textContent = pretty('');
    msg.dataset.kind = 'ok';
    msg.textContent = 'Talk shortcut turned off.';
  });
  return h('div', { class: 'row' }, labelBlock(label, help), h('div', { class: 'keys' }, clear, cap), msg);
}

/* ------------------------------------------------------------------ page */
const LANGS: [string, string][] = [
  ['auto', 'Detect automatically'],
  ['en-US', 'English (US)'],
  ['en-GB', 'English (UK)'],
  ['en-IN', 'English (India)'],
  ['hi-IN', 'Hindi'],
  ['es-ES', 'Spanish'],
  ['fr-FR', 'French'],
  ['de-DE', 'German'],
  ['pt-BR', 'Portuguese (Brazil)'],
  ['ja-JP', 'Japanese'],
  ['zh-CN', 'Chinese (Simplified)'],
];

function languageRow(): HTMLElement {
  const sel = h('select', { 'aria-label': 'Language' });
  for (const [v, l] of LANGS) sel.append(h('option', { value: v }, l));
  if (!LANGS.some(([v]) => v === s.language)) sel.append(h('option', { value: s.language }, s.language));
  sel.value = s.language;
  sel.addEventListener('change', () => void save({ language: sel.value }));
  return h('div', { class: 'row' }, labelBlock('Language you speak', 'Automatic works for most people. Pick one if Groot mishears you.'), sel);
}

function instructionsRow(): HTMLElement {
  const ta = h('textarea', { placeholder: 'For example: I use Firefox, not Edge. Keep replies to one sentence.', 'aria-label': 'Custom instructions' });
  ta.value = s.customInstructions;
  let t = 0;
  const flush = () => {
    clearTimeout(t);
    if (ta.value !== s.customInstructions) void save({ customInstructions: ta.value });
  };
  ta.addEventListener('input', () => {
    clearTimeout(t);
    t = window.setTimeout(flush, 600);
  });
  ta.addEventListener('blur', flush);
  return h('div', { class: 'row stack' }, labelBlock('Things Groot should know', 'Added to every request. Keep it short; long notes slow Groot down.'), ta);
}

/**
 * Permissions: two selectable panels with radio behaviour (click, Space/Enter, arrow keys).
 * The stored 'always' (no longer offered) shows as the first panel and is saved back as 'risky'.
 */
function permissionRow(): HTMLElement {
  const options: { value: 'risky' | 'never'; name: string; what: string }[] = [
    { value: 'risky', name: 'Ask before risky actions', what: 'Groot checks with you before sending, deleting, paying or submitting.' },
    { value: 'never', name: 'Allow everything', what: 'Groot never asks. It sends, deletes and submits on its own. Esc twice or Ctrl+Alt+. still stops it.' },
  ];
  if (s.review === 'always') void save({ review: 'risky' });
  const current = () => (s.review === 'never' ? 'never' : 'risky');
  const group = h('div', { class: 'backends', role: 'radiogroup', 'aria-label': 'Permissions' });
  const cards = options.map((o) =>
    h(
      'div',
      { class: 'card', role: 'radio', 'data-value': o.value },
      h('span', { class: 'name' }, o.name),
      h('span', { class: 'what perm' }, o.what),
    ),
  );
  const sync = () => {
    for (const c of cards) {
      const on = c.dataset.value === current();
      c.setAttribute('aria-checked', String(on));
      c.setAttribute('aria-pressed', String(on)); // shares the selected look of the account cards
      c.tabIndex = on ? 0 : -1;
    }
  };
  const pick = (i: number, focus = false) => {
    const v = options[i].value;
    if (focus) cards[i].focus();
    if (current() === v) return;
    s = { ...s, review: v };
    sync();
    void save({ review: v });
  };
  cards.forEach((c, i) => {
    c.addEventListener('click', () => pick(i));
    c.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        pick(i);
      } else if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(e.key)) {
        e.preventDefault();
        const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
        pick((i + step + cards.length) % cards.length, true);
      }
    });
  });
  group.append(...cards);
  sync();
  // Menus (tray / right-click) can change it too: keep the panels in step.
  groot.onChanged((next) => {
    s = next;
    sync();
  });
  return h('div', { class: 'row stack' }, labelBlock('Permissions', 'Choose whether Groot stops to ask before actions that cannot be undone.'), group);
}

/** "My words": names and terms the speech recogniser should expect. Comma or newline separated; main validates. */
function vocabularyRow(): HTMLElement {
  const ta = h('textarea', { placeholder: 'For example: Kartik, Priya, Project Atlas, #design-review', 'aria-label': 'My words', rows: '3' });
  ta.value = s.vocabulary.join(', ');
  let t = 0;
  const parse = (v: string) => v.split(/[,\n]/).map((w) => w.trim()).filter(Boolean);
  const flush = () => {
    clearTimeout(t);
    const next = parse(ta.value);
    if (JSON.stringify(next) !== JSON.stringify(s.vocabulary)) void save({ vocabulary: next });
  };
  ta.addEventListener('input', () => {
    clearTimeout(t);
    t = window.setTimeout(flush, 700);
  });
  ta.addEventListener('blur', () => {
    flush();
    ta.value = s.vocabulary.join(', '); // show what was kept (trimmed, de-duplicated)
  });
  return h(
    'div',
    { class: 'row stack' },
    labelBlock('My words', 'Names and words Groot should recognise when you say them: people, projects, channels.'),
    ta,
  );
}

function recipesRow(): HTMLElement {
  const row = toggle('recipes', 'Remember how I did repeated tasks', 'Repeats run instantly without the AI model.');
  const forget = h('button', { type: 'button', class: 'btn small' }, 'Forget remembered tasks');
  const msg = h('div', { class: 'msg', role: 'status' });
  forget.addEventListener('click', async () => {
    forget.disabled = true;
    const r = await groot.clearRecipes().catch((err) => ({ ok: false, reason: String(err) }));
    forget.disabled = false;
    msg.dataset.kind = r.ok ? 'ok' : 'bad';
    msg.textContent = r.ok ? 'Forgotten. Groot will work out repeated tasks from scratch.' : r.reason ?? 'Could not forget remembered tasks.';
  });
  const sw = row.lastElementChild!;
  const wrap = h('div', { class: 'keys' });
  row.replaceChild(wrap, sw);
  wrap.append(forget, sw);
  row.append(msg);
  return row;
}

async function renderPage(): Promise<void> {
  s = await groot.get();
  const info = await groot.appInfo().catch(() => ({ version: '?', mock: false }));
  const page = h(
    'div',
    { class: 'inner' },
    h('h1', {}, 'Settings'),
    h('p', { class: 'lede' }, 'Changes apply right away.'),
    backendSection(),
    h(
      'section',
      {},
      h('h2', {}, 'How Groot works on your screen'),
      permissionRow(),
      choiceRow('actionPace', 'Pointer speed', [
        { value: 'instant', label: 'Instant', help: 'Actions happen immediately; the pointer animation never holds them up.' },
        { value: 'normal', label: 'Normal', help: 'The pointer moves at a pace you can follow.' },
        { value: 'careful', label: 'Careful', help: 'Groot waits for each pointer move to finish, so you can see every step.' },
      ]),
      choiceRow('vision', 'Screenshots', [
        { value: 'auto', label: 'When needed', help: 'Groot reads the screen as text and sends a picture only when that is not enough. Faster.' },
        { value: 'always', label: 'Every step', help: 'Groot sends a picture of the screen with every step. Slower, sometimes more accurate.' },
      ]),
      toggle('pauseOnUserInput', 'Pause when I use the mouse or keyboard', 'If you move the mouse or type during a task, Groot stops and waits for you.'),
      toggle('showActions', "Show Groot's pointer and click markers", 'Off: nothing is drawn while Groot works. Things you ask to be shown still appear.'),
      choiceRow('captions', 'Text next to the logo', [
        { value: 'minimal', label: 'Only when needed', help: 'Words appear only for approvals, answers and problems. The logo shows the rest with light.' },
        { value: 'full', label: 'Show progress', help: 'Also shows what Groot heard and the step it is on.' },
      ]),
    ),
    h(
      'section',
      {},
      h('h2', {}, 'Speed'),
      toggle('speculate', 'Start thinking before I finish speaking', 'Responds sooner; uses a little more of your plan.'),
      toggle('eager', "Start acting while I'm still speaking", 'Groot begins on the first part of a long request before you finish. Risky steps still wait until you stop.'),
      recipesRow(),
    ),
    h(
      'section',
      {},
      h('h2', {}, 'Voice'),
      toggle('voiceEnabled', 'Talk to Groot', 'Uses your microphone. Speech is turned into text on this PC.'),
      toggle('autoListen', 'Listen as soon as Groot opens', 'Start speaking right after the shortcut; no click needed.'),
      toggle('speakReplies', 'Read replies aloud', 'Groot says its answers with a Windows voice.'),
      languageRow(),
      vocabularyRow(),
    ),
    h('section', {}, h('h2', {}, 'Your preferences'), instructionsRow()),
    h(
      'section',
      {},
      h('h2', {}, 'Shortcuts'),
      hotkeyRow('toggle', 'Show or hide the Groot logo', 'Works from any app. Click the box, then press the new keys.'),
      hotkeyRow('pushToTalk', 'Talk', 'Starts listening; it stops when you stop speaking. Clicking the logo does the same.'),
      h(
        'div',
        { class: 'row' },
        labelBlock('Type a request', 'Opens a text box next to the logo. You can also double-click the logo.'),
        h('span', { class: 'keycap fixed' }, 'Ctrl + Alt + T'),
      ),
      h(
        'div',
        { class: 'row' },
        labelBlock('Stop a running task', 'Works from any app while Groot is busy. Clicking the logo also stops it.'),
        h('span', { class: 'keycap fixed' }, 'Ctrl + Alt + .'),
      ),
    ),
    h('section', {}, h('h2', {}, 'Startup'), toggle('launchAtLogin', 'Start Groot when I sign in to Windows', 'Groot waits in the system tray until you need it.')),
    h(
      'footer',
      {},
      h('span', {}, `Groot ${info.version}${info.mock ? ' (mock mode)' : ''}`),
      h('button', { type: 'button', class: 'btn small', onclick: () => groot.openLogs() }, 'Open log folder'),
    ),
  );
  root.replaceChildren(page);
  root.removeAttribute('aria-busy');
}

groot.onChanged((next) => {
  s = next;
});
renderPage().catch((err) => {
  console.error('settings page failed to render', err instanceof Error ? err.stack : String(err));
  root.replaceChildren(h('p', { class: 'lede' }, 'Settings could not load. Close this window and open it again; details are in the log.'));
});
