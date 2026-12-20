import type { OnboardingApi } from '../../preload/onboarding';
import type { BackendId, Settings } from '../../shared/types';
import type { CliStatus, CliStatusMap } from './channels';

const groot = (window as unknown as { groot: OnboardingApi }).groot;
const page = document.getElementById('page')!;
const stepsEl = document.getElementById('steps')!;
const whereEl = document.getElementById('where')!;
const backBtn = document.getElementById('back') as HTMLButtonElement;
const nextBtn = document.getElementById('next') as HTMLButtonElement;

const STEP_NAMES = ['Welcome', 'Connect', 'Permissions', 'How to use', 'Done'];
const ART = '../../assets/motion/';

let s: Settings;
let canTry = false;
let snap = false;
let step = 0;
let status: CliStatusMap | null = null;
let checking = false;
let statusWaiters: (() => void)[] = [];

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

/** "Control+Alt+Space" -> keycaps. */
function keys(accel: string): Node[] {
  const names: Record<string, string> = { control: 'Ctrl', commandorcontrol: 'Ctrl', cmdorctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', super: 'Win', meta: 'Win', space: 'Space', period: '.' };
  return accel
    .split('+')
    .filter(Boolean)
    .map((k) => h('kbd', {}, names[k.toLowerCase()] ?? k));
}

/* ------------------------------------------------------------------ CLI status */
async function recheck(): Promise<void> {
  if (checking) return;
  checking = true;
  if (step === 1) render();
  try {
    status = await groot.status();
  } catch {
    /* keep the last result */
  }
  checking = false;
  autoSelect();
  if (step === 1) render(false);
  const w = statusWaiters;
  statusWaiters = [];
  w.forEach((f) => f());
}

const ready = (id: BackendId) => status?.[id]?.state === 'ready';

/** Keep a Ready choice selected: the saved backend if Ready, else the only Ready one. */
function autoSelect(): void {
  if (!status) return;
  if (ready(s.backend)) return;
  const only = (['claude', 'codex'] as BackendId[]).filter(ready);
  if (only.length >= 1) void choose(only[0]);
}

async function choose(id: BackendId): Promise<void> {
  if (!ready(id)) return;
  s = { ...s, backend: id };
  if (step === 1) render(false);
  s = await groot.set({ backend: id });
}

const selectedReady = () => !!status && ready(s.backend);

/* ------------------------------------------------------------------ steps */
function welcome(): HTMLElement {
  return h(
    'div',
    { class: 'inner hero' },
    h('img', { class: 'logo', src: `${ART}states/idle.svg`, alt: 'Groot logo' }),
    h('h1', { tabindex: '-1' }, 'Meet Groot'),
    h('p', { class: 'lede' }, 'Say or type what you want done on your PC, and Groot does it for you with real clicks and keystrokes.'),
    h('p', { class: 'fine' }, 'Setup takes about a minute.'),
  );
}

const CLI_INFO: Record<BackendId, { name: string; what: string }> = {
  claude: { name: 'Claude', what: 'Claude Code, from Anthropic' },
  codex: { name: 'Codex', what: 'Codex CLI, from OpenAI' },
};

function stateText(st: CliStatus | undefined): { s: string; text: string } {
  if (!st || (checking && !status)) return { s: 'checking', text: 'Checking…' };
  if (st.state === 'ready') return { s: 'ready', text: 'Ready' };
  if (st.state === 'signedout') return { s: 'signedout', text: 'Installed, not signed in' };
  return { s: 'missing', text: 'Not installed' };
}

function cliCard(id: BackendId): HTMLElement {
  const st = status?.[id];
  const info = CLI_INFO[id];
  const { s: k, text } = stateText(st);
  const isReady = st?.state === 'ready';
  const picked = isReady && s.backend === id;
  const msg = h('span', { class: 'note', role: 'status' });

  const pick = h(
    'button',
    {
      type: 'button',
      class: 'pick',
      role: 'radio',
      'aria-checked': String(picked),
      'aria-disabled': String(!isReady),
      'data-id': id,
      'aria-label': `${info.name}: ${text}${isReady ? '' : '. Not selectable yet'}`,
    },
    h('span', { class: 'name' }, info.name, h('span', { class: 'radio', 'aria-hidden': 'true' })),
    h('span', { class: 'what' }, info.what),
    h(
      'span',
      { class: 'state', 'data-s': checking ? 'checking' : k },
      h('span', { class: 'dot' }),
      h('span', {}, checking && status ? `${text} · checking…` : text),
      st?.version && st.state !== 'missing' ? h('span', { class: 'ver' }, `v${st.version}`) : null,
    ),
    st?.note ? h('span', { class: 'note' }, st.note) : null,
  );
  pick.addEventListener('click', () => void choose(id));
  pick.addEventListener('keydown', (e) => {
    if (['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      const other: BackendId = id === 'claude' ? 'codex' : 'claude';
      (page.querySelector(`.pick[data-id='${other}']`) as HTMLElement | null)?.focus();
      void choose(other);
    }
  });

  const actions = h('div', { class: 'actions' });
  if (st && st.state === 'missing') {
    actions.append(h('button', { type: 'button', class: 'btn small', onclick: () => groot.openInstall(id) }, 'How to install'));
  }
  if (st && st.state === 'signedout') {
    actions.append(
      h(
        'button',
        {
          type: 'button',
          class: 'btn small',
          onclick: async () => {
            msg.textContent = 'Opening a terminal…';
            const r = await groot.signIn(id);
            msg.textContent = r.ok ? 'Finish signing in there, then come back.' : (r.reason ?? 'Could not open a terminal.');
          },
        },
        'Sign in',
      ),
    );
  }
  actions.append(h('button', { type: 'button', class: 'btn small', disabled: checking, onclick: () => void recheck() }, 'Check again'));

  const card = h('div', { class: `card${isReady ? ' pickable' : ''}${picked ? ' picked' : ''}`, 'data-id': id }, pick, actions, msg);
  return card;
}

function connect(): HTMLElement {
  const group = h('div', { class: 'cards', role: 'radiogroup', 'aria-label': 'Assistant' }, cliCard('claude'), cliCard('codex'));
  // Roving focus: only the selected (or first) choice is in the tab order.
  const picks = Array.from(group.querySelectorAll<HTMLElement>('.pick'));
  const sel = picks.find((p) => p.getAttribute('aria-checked') === 'true') ?? picks[0];
  picks.forEach((p) => (p.tabIndex = p === sel ? 0 : -1));

  let hint = 'Choose one that is Ready. Installed or signed in just now? Come back here; Groot checks again on its own.';
  if (status && !ready('claude') && !ready('codex')) {
    const anyInstalled = status.claude.state !== 'missing' || status.codex.state !== 'missing';
    hint = anyInstalled
      ? 'Press Sign in and finish in the terminal window that opens. Groot never sees your password.'
      : 'Install either one (you only need one), sign in, then come back here.';
  }
  return h(
    'div',
    { class: 'inner' },
    h('h1', { tabindex: '-1' }, 'Connect your assistant'),
    h('p', { class: 'lede' }, 'Groot works through the Claude or Codex subscription you already have. It has no account of its own.'),
    group,
    h('p', { class: 'hint' }, hint),
  );
}

function permissions(): HTMLElement {
  const options: { value: 'risky' | 'never'; name: string; what: string }[] = [
    { value: 'risky', name: 'Ask before risky actions', what: 'Groot checks with you before sending, deleting, paying or submitting.' },
    { value: 'never', name: 'Allow everything', what: 'Groot never asks. It sends, deletes and submits on its own. Esc twice or Ctrl+Alt+. still stops it.' },
  ];
  const current = () => (s.review === 'never' ? 'never' : 'risky');
  const group = h('div', { class: 'cards', role: 'radiogroup', 'aria-label': 'Permissions' });
  const cards = options.map((o) =>
    h(
      'div',
      { class: 'card pickable', role: 'radio', 'data-value': o.value },
      h('span', { class: 'name' }, o.name, h('span', { class: 'radio', 'aria-hidden': 'true' })),
      h('span', { class: 'what perm' }, o.what),
    ),
  );
  const sync = () => {
    for (const c of cards) {
      const on = c.dataset.value === current();
      c.setAttribute('aria-checked', String(on));
      c.tabIndex = on ? 0 : -1;
    }
  };
  const pick = (i: number, focus = false) => {
    const v = options[i].value;
    if (focus) cards[i].focus();
    if (current() === v) return;
    s = { ...s, review: v };
    sync();
    void groot.set({ review: v }).then((n) => (s = n));
  };
  cards.forEach((c, i) => {
    c.addEventListener('click', () => pick(i));
    c.addEventListener('keydown', (e) => {
      if (e.key === ' ') {
        e.preventDefault();
        pick(i);
      } else if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(e.key)) {
        e.preventDefault();
        pick((i + 1) % cards.length, true);
      }
    });
  });
  sync();
  group.append(...cards);
  return h(
    'div',
    { class: 'inner' },
    h('h1', { tabindex: '-1' }, 'How careful should Groot be?'),
    h('p', { class: 'lede' }, 'Pick what Groot may do without asking. You can change this any time in Settings.'),
    group,
  );
}

function howTo(): HTMLElement {
  const toggle = s.hotkeys?.toggle || 'Control+Alt+Space';
  const row = (k: Node[], label: string, help: string) => [
    h('dt', {}, ...k),
    h('dd', {}, h('span', { class: 'label' }, label), h('span', { class: 'help' }, help)),
  ];
  return h(
    'div',
    { class: 'inner' },
    h('h1', { tabindex: '-1' }, 'How to use it'),
    h('p', { class: 'lede howto-lede' }, 'Groot sits as a small logo at the top of your screen. Talking to it is the quickest way.'),
    h(
      'dl',
      { class: 'howto' },
      ...row([h('span', { class: 'tag' }, 'Click the logo')], 'Speak a request', 'Click to start or stop listening, then just talk. Groot gets going before you finish.'),
      ...row(keys('Control+Alt+T'), 'Type instead', 'Or double-click the logo. Type your request and press Enter.'),
      ...row(keys(toggle), 'Show or hide Groot', 'Puts the logo away, or brings it back.'),
      ...row([...keys('Control+Alt+Period'), h('span', { class: 'or' }, 'or'), h('kbd', {}, 'Esc'), h('kbd', {}, 'Esc')], 'Stop or pause', 'Stops the task. Moving the mouse or typing just pauses it.'),
      ...row([h('span', { class: 'tag' }, 'Right-click the logo')], 'Menu', 'Settings, this guide and Quit.'),
    ),
    h('p', { class: 'privacy' }, 'Speech is recognised on this PC; audio is never uploaded. The speech model (about 470 MB) downloads once, on first use.'),
  );
}

function done(): HTMLElement {
  const input = h('input', { type: 'text', id: 'first', value: 'Open Notepad', 'aria-label': 'Your first request', spellcheck: 'false' });
  const msg = h('div', { class: 'msg', role: 'status' });
  const tryBtn = h('button', { type: 'button', class: 'btn tall', id: 'try' }, 'Try it');
  const send = async () => {
    const t = input.value.trim();
    if (!t) {
      msg.dataset.kind = 'bad';
      msg.textContent = 'Type a request first.';
      return;
    }
    tryBtn.disabled = true;
    const r = await groot.tryIt(t);
    tryBtn.disabled = false;
    msg.dataset.kind = r.ok ? 'ok' : 'bad';
    msg.textContent = r.ok ? 'Sent. Watch the logo at the top of your screen.' : (r.reason ?? 'That did not go through.');
  };
  tryBtn.addEventListener('click', () => void send());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void send();
    }
  });
  if (!canTry) {
    tryBtn.disabled = true;
    msg.textContent = 'After you finish, click the logo and say this, or press Ctrl+Alt+T and type it.';
  }
  const who = CLI_INFO[s.backend]?.name ?? 'your assistant';
  return h(
    'div',
    { class: 'inner finish' },
    h('img', { class: 'logo', src: `${ART}states/done.svg`, alt: '' }),
    h(
      'div',
      {},
      h('h1', { tabindex: '-1' }, 'You’re set'),
      h('p', { class: 'lede' }, 'Try a first request here, or click the logo at the top of your screen and say it.'),
      h('div', { class: 'tryrow' }, input, tryBtn),
      msg,
      h(
        'p',
        { class: 'recap' },
        `Using ${who} · ${s.review === 'never' ? 'Allow everything' : 'Ask before risky actions'}. Change either in Settings.`,
      ),
    ),
  );
}

const STEPS = [welcome, connect, permissions, howTo, done];

/* ------------------------------------------------------------------ frame */
function renderSteps(): void {
  stepsEl.replaceChildren(
    ...STEP_NAMES.map((n, i) => {
      const li = h('li', {}, n);
      if (i === step) li.setAttribute('aria-current', 'step');
      else if (i < step) li.dataset.s = 'done';
      return li;
    }),
  );
  whereEl.textContent = `Step ${step + 1} of ${STEP_NAMES.length}`;
  backBtn.hidden = step === 0;
  nextBtn.textContent = step === 0 ? 'Get started' : step === STEPS.length - 1 ? 'Finish' : 'Continue';
  nextBtn.disabled = step === 1 && !selectedReady();
}

/** Re-renders the current step. focus=true moves focus to the step's natural first control. */
function render(focus = true): void {
  const had = document.activeElement as HTMLElement | null;
  const hadKey = had?.dataset?.id ?? had?.textContent ?? '';
  const hadInPage = !!had && page.contains(had);
  const view = STEPS[step]();
  if (!focus) view.style.animation = 'none';
  page.replaceChildren(view);
  page.setAttribute('aria-busy', 'false');
  renderSteps();
  if (focus) focusStep();
  else if (hadInPage) {
    // keep focus on the "same" control after a status refresh
    const same = Array.from(page.querySelectorAll<HTMLElement>('button')).find((b) => (b.dataset.id ?? b.textContent ?? '') === hadKey);
    same?.focus();
  }
}

function focusStep(): void {
  if (snap) return;
  if (step === 0 || step === 3) nextBtn.focus();
  else if (step === 1) (page.querySelector<HTMLElement>(".pick[tabindex='0']") ?? page.querySelector<HTMLElement>('h1'))?.focus();
  else if (step === 2) page.querySelector<HTMLElement>(".card[tabindex='0']")?.focus();
  else if (step === 4) {
    const i = page.querySelector<HTMLInputElement>('#first');
    i?.focus();
    i?.select();
  }
}

function go(n: number): void {
  step = Math.max(0, Math.min(STEPS.length - 1, n));
  render();
  if (step === 1 && !status && !checking) void recheck();
}

nextBtn.addEventListener('click', () => {
  if (nextBtn.disabled) return;
  if (step === STEPS.length - 1) {
    nextBtn.disabled = true;
    groot.finish();
    return;
  }
  go(step + 1);
});
backBtn.addEventListener('click', () => go(step - 1));

// Keyboard: Alt+Left / Alt+Right move between steps; Enter on a non-control continues.
document.addEventListener('keydown', (e) => {
  if (e.altKey && e.key === 'ArrowLeft' && step > 0) {
    e.preventDefault();
    go(step - 1);
  } else if (e.altKey && e.key === 'ArrowRight' && !nextBtn.disabled && step < STEPS.length - 1) {
    e.preventDefault();
    nextBtn.click();
  } else if (e.key === 'Enter' && !e.altKey && !e.ctrlKey) {
    const t = e.target as HTMLElement;
    if (t.tagName !== 'BUTTON' && t.tagName !== 'INPUT') {
      e.preventDefault();
      if (!nextBtn.disabled) nextBtn.click();
    }
  }
});

groot.onFocused(() => {
  if (step === 1) void recheck();
});

let initDone: () => void = () => undefined;
const inited = new Promise<void>((r) => (initDone = r));

groot.onSnapGoto(async (n) => {
  await inited;
  go(n);
  const painted = () => requestAnimationFrame(() => requestAnimationFrame(() => groot.snapReady(n)));
  if (n === 1 && (checking || !status)) statusWaiters.push(painted);
  else painted();
});

void (async () => {
  const init = await groot.init();
  s = init.settings;
  canTry = init.canTry;
  snap = init.snap;
  if (snap) document.body.classList.add('snap');
  render();
  initDone();
  void recheck(); // start detecting while the user reads the welcome screen
})();
