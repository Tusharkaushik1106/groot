/**
 * Groot action language: one action per line, verb first, parsed line-by-line as the
 * model streams. No lookahead: a line is final the moment its newline arrives.
 *
 *   click 14 | click @512,300        dclick / rclick for double / right click
 *   type "text" [enter|tab]          type 14 "text" focuses element 14 first
 *   set 14 "text" [enter|tab]        replace a field's value
 *   key ctrl+s | key down*3 | key ctrl+a delete
 *   scroll [T] down [N]              T = id or @x,y
 *   drag A B
 *   open notepad | open https://...
 *   focus Outlook
 *   window min|max|restore|close|left|right [TITLE]
 *   wait | wait 500 | wait Save As
 *   box|circle|arrow T ["label"]     arrow A B ["label"]; label T "text"
 *   say TEXT | ask TEXT | confirm TEXT | look | check [TITLE] | done TEXT
 *
 * Unparseable lines become { op: 'bad' } and are never executed.
 */

export type Target = { kind: 'el'; ref: number } | { kind: 'pt'; x: number; y: number };

export type WindowOpName = 'minimize' | 'maximize' | 'restore' | 'close' | 'snapLeft' | 'snapRight';
export type MarkShape = 'box' | 'circle' | 'arrow' | 'label';

export type Action =
  | { op: 'click'; target: Target; button: 'left' | 'right' | 'middle'; count: 1 | 2 }
  | { op: 'type'; target?: Target; text: string; then?: 'enter' | 'tab' }
  | { op: 'set'; ref: number; text: string; then?: 'enter' | 'tab' }
  | { op: 'key'; chords: string[]; repeat: number }
  | { op: 'scroll'; dir: 'up' | 'down' | 'left' | 'right'; amount: number; target?: Target }
  | { op: 'drag'; from: Target; to: Target }
  | { op: 'open'; target: string }
  | { op: 'focus'; match: string }
  | { op: 'window'; win: WindowOpName; match?: string }
  | { op: 'wait'; title?: string; ms?: number }
  | { op: 'mark'; shape: MarkShape; target: Target; to?: Target; label?: string }
  | { op: 'say'; text: string }
  | { op: 'ask'; text: string }
  | { op: 'confirm'; text: string }
  | { op: 'look' }
  | { op: 'check'; title?: string }
  | { op: 'done'; text: string }
  /** `verb` is set when the line started with a known action verb but its arguments were rejected. */
  | { op: 'bad'; why: string; verb?: string };

/** A parsed line: the action plus the cleaned source line (for reporting back to the model). */
export type Line = Action & { src: string };

/** Verbs that end the model's turn. */
export const TERMINAL_OPS = new Set<Action['op']>(['done', 'ask', 'look', 'check']);
/** Ops that change the machine's state (everything that reaches helper.act, except waits). */
export const STATE_OPS = new Set<Action['op']>(['click', 'type', 'set', 'key', 'scroll', 'drag', 'open', 'focus', 'window']);

const VERB_ALIASES: Record<string, string> = {
  click: 'click',
  tap: 'click',
  lclick: 'click',
  dclick: 'dclick',
  doubleclick: 'dclick',
  dblclick: 'dclick',
  'double-click': 'dclick',
  rclick: 'rclick',
  rightclick: 'rclick',
  'right-click': 'rclick',
  mclick: 'mclick',
  type: 'type',
  write: 'type',
  set: 'set',
  setvalue: 'set',
  fill: 'set',
  key: 'key',
  keys: 'key',
  press: 'key',
  hotkey: 'key',
  scroll: 'scroll',
  drag: 'drag',
  open: 'open',
  launch: 'open',
  run: 'open',
  focus: 'focus',
  switch: 'focus',
  window: 'window',
  win: 'window',
  wait: 'wait',
  box: 'box',
  highlight: 'box',
  circle: 'circle',
  arrow: 'arrow',
  point: 'arrow',
  label: 'label',
  say: 'say',
  status: 'say',
  note: 'say',
  ask: 'ask',
  confirm: 'confirm',
  approve: 'confirm',
  look: 'look',
  screenshot: 'look',
  check: 'check',
  done: 'done',
  answer: 'done',
  reply: 'done',
  finish: 'done',
};

const MODS = new Set(['ctrl', 'alt', 'shift', 'win']);
const MOD_ALIASES: Record<string, string> = {
  control: 'ctrl',
  ctl: 'ctrl',
  strg: 'ctrl',
  windows: 'win',
  super: 'win',
  meta: 'win',
  cmd: 'win',
  option: 'alt',
};
const KEY_ALIASES: Record<string, string> = {
  escape: 'esc',
  return: 'enter',
  del: 'delete',
  bksp: 'backspace',
  backspace: 'backspace',
  pgup: 'pageup',
  pgdn: 'pagedown',
  pgdown: 'pagedown',
  ins: 'insert',
  prtsc: 'printscreen',
  printscr: 'printscreen',
  arrowleft: 'left',
  arrowright: 'right',
  arrowup: 'up',
  arrowdown: 'down',
  spacebar: 'space',
  plus: '=',
  equals: '=',
  minus: '-',
  dash: '-',
  comma: ',',
  period: '.',
  dot: '.',
  slash: '/',
  backslash: '\\',
  semicolon: ';',
  quote: "'",
  backtick: '`',
  contextmenu: 'apps',
  menu: 'apps',
  mute: 'volumemute',
  play: 'playpause',
  pause: 'playpause',
  next: 'nexttrack',
  prev: 'prevtrack',
  previous: 'prevtrack',
};
const NAMED_KEYS = new Set([
  'enter', 'tab', 'esc', 'space', 'backspace', 'delete', 'home', 'end', 'pageup', 'pagedown',
  'left', 'right', 'up', 'down', 'insert', 'printscreen', 'apps', 'capslock',
  'volumeup', 'volumedown', 'volumemute', 'playpause', 'nexttrack', 'prevtrack', 'mediastop',
]);
const PUNCT_KEYS = new Set(['-', '=', '[', ']', '\\', ';', "'", ',', '.', '/', '`']);

/** Normalises a single key name ("Escape" -> "esc", "Control" -> "ctrl"). Returns null when unknown. */
export function normKey(k: string): string | null {
  let s = k.trim().toLowerCase();
  if (!s) return null;
  if (PUNCT_KEYS.has(s)) return s;
  s = s.replace(/[\s_]/g, '');
  if (MOD_ALIASES[s]) return MOD_ALIASES[s];
  if (MODS.has(s)) return s;
  if (KEY_ALIASES[s]) return KEY_ALIASES[s];
  if (NAMED_KEYS.has(s)) return s;
  if (/^[a-z0-9]$/.test(s)) return s;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(s)) return s;
  return null;
}

/** Normalises a chord like "Ctrl+Shift+T" to "ctrl+shift+t". Returns null if any part is unknown. */
export function normChord(chord: string): string | null {
  let c = chord.trim();
  if (!c) return null;
  // "ctrl++" / "ctrl+-" : trailing punctuation key after a '+'.
  let tail: string | null = null;
  if (c.length > 1 && c.endsWith('++')) {
    tail = '=';
    c = c.slice(0, -2);
  }
  const parts = c.split('+');
  if (tail) parts.push(tail);
  const mods: string[] = [];
  let key: string | null = null;
  for (const raw of parts) {
    const k = raw === '=' ? '=' : normKey(raw);
    if (!k) return null;
    if (MODS.has(k)) {
      if (!mods.includes(k)) mods.push(k);
    } else {
      if (key) return null; // two non-modifier keys
      key = k;
    }
  }
  const order = ['ctrl', 'alt', 'shift', 'win'];
  mods.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  if (!key) {
    // A bare modifier is only meaningful for win (Start menu).
    if (mods.length === 1 && mods[0] === 'win') return 'win';
    return null;
  }
  return [...mods, key].join('+');
}

/* ----------------------------- tokenizer ------------------------------------ */

type Tok = { s: string; quoted: boolean };

const OPEN_QUOTES = new Set(['"', '\u201c']);
const CLOSE_FOR: Record<string, string> = { '"': '"', '\u201c': '\u201d' };

/** Unescapes a quoted string body: \" \\ \n \t \r. Unknown escapes keep the backslash (Windows paths). */
function readQuoted(s: string, start: number): { text: string; end: number; closed: boolean } {
  const open = s[start];
  const close = CLOSE_FOR[open] ?? '"';
  let out = '';
  let i = start + 1;
  // Windows paths ("C:\notes", "\\server\share"): backslashes are literal except \\ and \".
  const pathMode = /^(?:[A-Za-z]:\\|\\\\\w)/.test(s.slice(i));
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      const n = s[i + 1];
      if (pathMode && n !== '\\' && n !== '"') {
        out += ch;
        i++;
        continue;
      }
      if (n === 'n') out += '\n';
      else if (n === 't') out += '\t';
      else if (n === 'r') out += '';
      else if (n === '"' || n === '\\' || n === '\u201d') out += n;
      else out += '\\' + n;
      i += 2;
      continue;
    }
    if (ch === close || (close === '\u201d' && ch === '"')) return { text: out, end: i + 1, closed: true };
    out += ch;
    i++;
  }
  return { text: out, end: s.length, closed: false };
}

function tokenize(s: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    if (OPEN_QUOTES.has(ch)) {
      const q = readQuoted(s, i);
      toks.push({ s: q.text, quoted: true });
      i = q.end;
      continue;
    }
    let j = i;
    while (j < s.length && s[j] !== ' ' && s[j] !== '\t' && !OPEN_QUOTES.has(s[j])) j++;
    toks.push({ s: s.slice(i, j), quoted: false });
    i = j;
  }
  return toks;
}

/* ----------------------------- line cleanup --------------------------------- */

/** Strips markdown noise around an action line. Returns '' for lines to skip silently. */
export function cleanLine(raw: string): string {
  let s = raw.replace(/\r/g, '').trim();
  if (!s) return '';
  if (s.startsWith('```') || s.startsWith('~~~')) return '';
  // Leading bullets / numbering / quote markers, possibly repeated ("> - 1. click 3").
  for (let k = 0; k < 3; k++) {
    const m = /^(?:[-*+]\s+|[\u2022>]\s*|\d{1,3}[.)]\s*|\(\d{1,3}\)\s*|\[\d{1,3}\]\s+)/.exec(s);
    if (!m || m[0].length === 0) break;
    // Do not strip a leading number that is the whole line or followed by nothing.
    const rest = s.slice(m[0].length);
    if (!rest) break;
    s = rest.trimStart();
  }
  // Inline code / bold wrapping the whole line.
  if (s.length > 1 && s.startsWith('`') && s.endsWith('`')) s = s.replace(/^`+|`+$/g, '').trim();
  s = s.replace(/^\*\*([^*]+)\*\*:?/, '$1').trim();
  return s;
}

/* ----------------------------- target parsing ------------------------------- */

const ID_RE = /^[#\[]?(\d{1,6})\]?[,.;:]?$/;

function parseTargetTok(toks: Tok[], i: number): { t: Target; next: number } | null {
  const tk = toks[i];
  if (!tk || tk.quoted) return null;
  const m = ID_RE.exec(tk.s);
  if (m) return { t: { kind: 'el', ref: Number(m[1]) }, next: i + 1 };
  // @x,y  |  @x, y  |  @ x,y  |  (x,y)
  let s = tk.s;
  let next = i + 1;
  if (s === '@' && toks[next] && !toks[next].quoted) {
    s = '@' + toks[next].s;
    next++;
  }
  if (s.startsWith('@') || s.startsWith('(')) {
    // Allow a split "@512," "300"
    if (/[,]$/.test(s) && toks[next] && !toks[next].quoted && /^\d/.test(toks[next].s)) {
      s += toks[next].s;
      next++;
    }
    const p = /^[@(]\s*(-?\d{1,5}(?:\.\d+)?)\s*,\s*(-?\d{1,5}(?:\.\d+)?)\)?[,.;:]?$/.exec(s);
    if (p) return { t: { kind: 'pt', x: Math.round(Number(p[1])), y: Math.round(Number(p[2])) }, next };
  }
  return null;
}

/** Joins remaining tokens back into free text (quoted tokens unwrapped). */
function restText(toks: Tok[], i: number): string {
  return toks
    .slice(i)
    .map((t) => t.s)
    .join(' ')
    .trim();
}

function stripTrailingPunct(s: string): string {
  return s.replace(/[.!]+$/, '').trim();
}

function bad(src: string, why: string): Line {
  return { op: 'bad', why, src };
}

/** Free text after a verb, from the raw line (keeps the model's spacing). Strips ':' and outer quotes. */
function freeText(afterVerb: string): string {
  let s = afterVerb.replace(/^[\s:\-\u2014!,.]+/, '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"') && !s.slice(1, -1).includes('"')) s = s.slice(1, -1);
  return s;
}

const SHORT_TITLE_WORDS = 8;

function titleArg(s: string): string | null {
  let t = s.trim();
  if (t.startsWith('"')) {
    const q = readQuoted(t, 0);
    if (q.closed && t.slice(q.end).trim() === '') return q.text.trim() || null; // quoted: any length
    t = q.text;
  } else {
    t = t.replace(/^(?:for|until|on)\s+/i, '');
    t = stripTrailingPunct(t);
  }
  t = t.trim();
  if (!t) return null;
  if (t.split(/\s+/).length > SHORT_TITLE_WORDS) return null; // prose, not a title
  return t;
}

/* ----------------------------- line parser ---------------------------------- */

/** Parses one cleaned line. Returns null for lines to skip silently (blank / fence). */
export function parseLine(raw: string): Line | null {
  const l = parseLineInner(raw);
  if (l && l.op === 'bad') {
    const vm = /^([A-Za-z][A-Za-z-]*)/.exec(l.src);
    const verb = vm ? VERB_ALIASES[vm[1].toLowerCase()] : undefined;
    if (verb && (/^[\s:!.,]/.test(l.src.slice(vm![1].length)) || l.src.length === vm![1].length)) l.verb = verb;
  }
  return l;
}

/** A rejected line that named an action (not prose with an unknown first word): the rest of the reply must not run. */
export function isRejectedAction(l: Line): boolean {
  return l.op === 'bad' && !!l.verb && l.verb !== 'say';
}

function parseLineInner(raw: string): Line | null {
  const src = cleanLine(raw);
  if (!src) return null;
  const vm = /^([A-Za-z][A-Za-z-]*)/.exec(src);
  if (!vm) return bad(src, 'no verb');
  const verbRaw = vm[1].toLowerCase();
  const verb = VERB_ALIASES[verbRaw];
  if (!verb) return bad(src, `unknown verb "${verbRaw}"`);
  let after = src.slice(vm[1].length);
  if (after.startsWith(':')) after = after.slice(1);
  if (after && !/^[\s:!.,]/.test(after)) return bad(src, `unknown verb "${verbRaw}${after.split(/\s/)[0]}"`);
  const toks = tokenize(after);

  switch (verb) {
    case 'click':
    case 'dclick':
    case 'rclick':
    case 'mclick': {
      const tg = parseTargetTok(toks, 0);
      if (!tg) return bad(src, 'click needs an element id or @x,y');
      let button: 'left' | 'right' | 'middle' = verb === 'rclick' ? 'right' : verb === 'mclick' ? 'middle' : 'left';
      let count: 1 | 2 = verb === 'dclick' ? 2 : 1;
      for (const t of toks.slice(tg.next)) {
        const w = t.s.toLowerCase();
        if (w === 'right') button = 'right';
        else if (w === 'middle') button = 'middle';
        else if (w === 'double' || w === 'twice' || w === 'x2') count = 2;
        else if (w === 'left' || w === 'once') continue;
        else if (t.quoted) continue; // a label the model added
        else return bad(src, `unexpected "${t.s}" after click target`);
      }
      return { op: 'click', target: tg.t, button, count, src };
    }
    case 'type': {
      let i = 0;
      let target: Target | undefined;
      const tg = parseTargetTok(toks, 0);
      if (tg) {
        target = tg.t;
        i = tg.next;
        if (toks[i] && !toks[i].quoted && /^(into|in)$/i.test(toks[i].s)) i++;
      }
      const tk = toks[i];
      if (!tk || !tk.quoted) return bad(src, 'type needs quoted text: type "text"');
      const then = parseThen(toks, i + 1);
      if (then === false) return bad(src, `unexpected "${restText(toks, i + 1)}" after text`);
      return { op: 'type', target, text: tk.s, then, src };
    }
    case 'set': {
      const tg = parseTargetTok(toks, 0);
      if (!tg || tg.t.kind !== 'el') return bad(src, 'set needs an element id: set 14 "text"');
      let i = tg.next;
      if (toks[i] && !toks[i].quoted && /^(to|=)$/i.test(toks[i].s)) i++;
      const tk = toks[i];
      if (!tk || !tk.quoted) return bad(src, 'set needs quoted text: set 14 "text"');
      const then = parseThen(toks, i + 1);
      if (then === false) return bad(src, `unexpected "${restText(toks, i + 1)}" after text`);
      return { op: 'set', ref: tg.t.ref, text: tk.s, then, src };
    }
    case 'key': {
      const chords: string[] = [];
      let repeat = 1;
      for (const t of toks) {
        if (t.quoted) return bad(src, 'key takes chords like ctrl+s, not text');
        let s = t.s.replace(/[,;]$/, '');
        if (!s) continue;
        const rep = /^(?:\*|x|×)(\d{1,2})$/i.exec(s) ?? (chords.length ? /^(\d{1,2})x?$/i.exec(s) : null);
        if (rep && chords.length) {
          const n = Number(rep[1]);
          if (n >= 1 && n <= 50) {
            repeat = n;
            continue;
          }
        }
        const star = /^(.+?)\*(\d{1,2})$/.exec(s);
        if (star) {
          s = star[1];
          repeat = Math.max(1, Math.min(50, Number(star[2])));
        }
        const c = normChord(s);
        if (!c) return bad(src, `unknown key "${t.s}"`);
        chords.push(c);
      }
      if (!chords.length) return bad(src, 'key needs a chord');
      return { op: 'key', chords, repeat, src };
    }
    case 'scroll': {
      let i = 0;
      let target: Target | undefined;
      const tg = parseTargetTok(toks, 0);
      if (tg) {
        target = tg.t;
        i = tg.next;
      }
      const d = toks[i]?.s.toLowerCase();
      if (d !== 'up' && d !== 'down' && d !== 'left' && d !== 'right') return bad(src, 'scroll needs up/down/left/right');
      i++;
      let amount = 5;
      if (toks[i] && /^\d{1,3}$/.test(toks[i].s)) {
        amount = Math.max(1, Math.min(50, Number(toks[i].s)));
        i++;
      }
      if (toks[i] && /^(at|in|on|over)$/i.test(toks[i].s)) i++;
      if (toks[i]) {
        const tg2 = parseTargetTok(toks, i);
        if (!tg2) return bad(src, `unexpected "${toks[i].s}" in scroll`);
        target = tg2.t;
        i = tg2.next;
      }
      if (toks[i]) return bad(src, `unexpected "${toks[i].s}" in scroll`);
      return { op: 'scroll', dir: d, amount, target, src };
    }
    case 'drag': {
      const a = parseTargetTok(toks, 0);
      if (!a) return bad(src, 'drag needs two targets');
      let i = a.next;
      if (toks[i] && /^(to|->|onto)$/i.test(toks[i].s)) i++;
      const b = parseTargetTok(toks, i);
      if (!b) return bad(src, 'drag needs two targets');
      return { op: 'drag', from: a.t, to: b.t, src };
    }
    case 'open': {
      let t = freeText(after);
      if (toks.length === 1 && toks[0].quoted) t = toks[0].s;
      t = t.replace(/[.!]+$/, (m) => (/\.[a-z]{2,}$/i.test(t) ? m : '')).trim();
      if (!t) return bad(src, 'open needs an app, path or URL');
      // "open 30": an element id, not an app called "30". Opening a listed item = double-click it.
      const idm = /^[#\[]?(\d{1,6})\]?$/.exec(t);
      if (idm) return { op: 'click', target: { kind: 'el', ref: Number(idm[1]) }, button: 'left', count: 2, src };
      const isUrlish = /^[a-z][a-z0-9+.-]*:|^[\\/]|^[a-z]:\\|\.[a-z]{2,}(\/|$)/i.test(t);
      if (!isUrlish && t.split(/\s+/).length > 5) return bad(src, 'open target looks like prose');
      return { op: 'open', target: t, src };
    }
    case 'focus': {
      const t = titleArg(after);
      if (!t) return bad(src, 'focus needs a window title');
      return { op: 'focus', match: t, src };
    }
    case 'window': {
      const w = toks[0]?.s.toLowerCase();
      const map: Record<string, WindowOpName> = {
        min: 'minimize', minimize: 'minimize', minimise: 'minimize',
        max: 'maximize', maximize: 'maximize', maximise: 'maximize',
        restore: 'restore', close: 'close',
        left: 'snapLeft', snapleft: 'snapLeft', right: 'snapRight', snapright: 'snapRight',
      };
      const win = w ? map[w] : undefined;
      if (!win) return bad(src, 'window needs min|max|restore|close|left|right');
      let match: string | undefined;
      if (toks.length === 2 && toks[1].quoted) match = toks[1].s.trim() || undefined;
      else if (toks.length > 1) {
        const m = titleArg(restText(toks, 1));
        if (!m) return bad(src, 'window title looks like prose');
        match = m;
      }
      return { op: 'window', win, match, src };
    }
    case 'wait': {
      const rest = after.trim();
      if (!rest) return { op: 'wait', src };
      const ms = /^(\d{1,5}(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?)?\.?$/i.exec(rest);
      if (ms) {
        const n = Number(ms[1]);
        const unit = (ms[2] ?? '').toLowerCase();
        const v = unit && unit !== 'ms' ? n * 1000 : unit === 'ms' || n > 20 ? n : n * 1000;
        return { op: 'wait', ms: Math.max(0, Math.min(5000, Math.round(v))), src };
      }
      const t = titleArg(rest);
      if (!t) return bad(src, 'wait takes a window title, a duration, or nothing');
      return { op: 'wait', title: t, src };
    }
    case 'box':
    case 'circle':
    case 'arrow':
    case 'label': {
      const a = parseTargetTok(toks, 0);
      if (!a) return bad(src, `${verb} needs an element id or @x,y`);
      let i = a.next;
      let to: Target | undefined;
      if (verb === 'arrow') {
        if (toks[i] && /^(to|->)$/i.test(toks[i].s)) i++;
        const b = parseTargetTok(toks, i);
        if (b) {
          to = b.t;
          i = b.next;
        }
      }
      const label = restText(toks, i) || undefined;
      if (verb === 'label' && !label) return bad(src, 'label needs text');
      return { op: 'mark', shape: verb, target: a.t, to, label, src };
    }
    case 'say':
    case 'ask':
    case 'confirm':
    case 'done': {
      const text = freeText(after);
      if (!text && verb !== 'done') return bad(src, `${verb} needs text`);
      return { op: verb, text, src };
    }
    case 'look':
      return { op: 'look', src };
    case 'check': {
      const rest = after.trim();
      const title = rest ? titleArg(rest) ?? undefined : undefined;
      return { op: 'check', title, src };
    }
  }
  return bad(src, 'unhandled');
}

function parseThen(toks: Tok[], i: number): 'enter' | 'tab' | undefined | false {
  if (i >= toks.length) return undefined;
  if (toks.length - i > 1) return false;
  const w = toks[i].s.toLowerCase().replace(/[.,;]$/, '');
  if (w === 'enter' || w === 'return') return 'enter';
  if (w === 'tab') return 'tab';
  return false;
}

/* ----------------------------- streaming ------------------------------------ */

/** Turns streamed text chunks into parsed lines as each line completes. */
export class LineStream {
  private buf = '';
  private ended = false;

  /** Feed a chunk; returns the lines completed by it (blank/fence lines skipped). */
  push(chunk: string): Line[] {
    if (this.ended) return [];
    this.buf += chunk;
    const out: Line[] = [];
    let nl = this.buf.indexOf('\n');
    while (nl >= 0) {
      const raw = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      const l = parseLine(raw);
      if (l) out.push(l);
      nl = this.buf.indexOf('\n');
    }
    return out;
  }

  /** Flushes the final unterminated line. */
  end(): Line[] {
    if (this.ended) return [];
    this.ended = true;
    const raw = this.buf;
    this.buf = '';
    const l = parseLine(raw);
    return l ? [l] : [];
  }

  /** The partial line not yet terminated (for display only). */
  get pending(): string {
    return this.buf;
  }
}

/** The op a partial line will become, as soon as its verb is complete ("type \"Hel" -> 'type'). */
export function peekVerb(partial: string): string | null {
  const m = /^\s*(?:[-*+]\s+|\d{1,3}[.)]\s*)?`?([A-Za-z][A-Za-z-]*)[\s:]/.exec(partial);
  if (!m) return null;
  return VERB_ALIASES[m[1].toLowerCase()] ?? null;
}

/** Parses a whole reply at once (tests, history). */
export function parseReply(text: string): Line[] {
  const s = new LineStream();
  return [...s.push(text), ...s.end()];
}

/** Quotes text for the action language (used in examples and fast-path history). */
export function quote(text: string): string {
  return '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + '"';
}
