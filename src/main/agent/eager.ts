/**
 * Eager clause execution: split a live transcript into clauses ("open slack and go to general
 * and write hello team") and decide which leading clauses are safe to start before the user
 * has finished speaking. Pure functions, unit-tested.
 */

/** Words that start a command clause (a boundary only splits when the next clause starts with one). */
const COMMAND_START = new Set([
  'open', 'launch', 'start', 'run', 'close', 'quit', 'exit', 'go', 'navigate', 'visit', 'switch', 'focus', 'bring', 'show',
  'click', 'press', 'hit', 'tap', 'select', 'choose', 'pick', 'type', 'write', 'say', 'message', 'text', 'tell', 'reply',
  'send', 'search', 'google', 'find', 'look', 'scroll', 'play', 'pause', 'stop', 'mute', 'unmute', 'save', 'copy', 'paste',
  'undo', 'redo', 'delete', 'remove', 'move', 'drag', 'minimize', 'minimise', 'maximize', 'maximise', 'snap', 'zoom',
  'refresh', 'reload', 'turn', 'set', 'make', 'create', 'add', 'check', 'uncheck', 'toggle', 'expand', 'collapse', 'call',
  'email', 'post', 'share', 'download', 'upload', 'print', 'lock', 'take', 'put', 'fill', 'enter', 'submit', 'dictate',
  'compose', 'draft', 'note', 'comment', 'read', 'join', 'leave', 'accept', 'decline', 'answer', 'pin', 'star',
]);

/** Clauses whose content is open-ended: never dispatched before the final transcript. */
const CONTENT_START = /^(type|write|say|message|text|tell|reply|send|search|google|dictate|compose|draft|note|comment|email|post|enter|fill|answer|call)\b/i;

/** Retraction words: a clause followed by one of these is not ready. */
const RETRACTION = /\b(no|nope|wait|actually|not that|i mean|sorry|scratch that|never ?mind|instead|rather|hold on|cancel|stop)\b/i;

/** Lower-case words without punctuation, for matching across revisions. */
export function normWords(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[’]/g, "'")
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}#@]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean);
}

export interface Clause {
  /** Raw text of the clause (no boundary words). */
  text: string;
  /** Word index range [start, end) in the raw word list. */
  start: number;
  end: number;
  /** Index of the first word of the next clause (after any boundary words), or -1. */
  next: number;
}

const BOUNDARY = new Set(['and', 'then', 'next']);

/**
 * Splits at "and" / "then" / "and then" / "after that" / "next" / comma / sentence end, but only
 * where the following words start a command ("open slack and go to general" splits; "salt and
 * pepper" does not).
 */
export function splitClauses(text: string): Clause[] {
  const raw = text.split(/\s+/).filter(Boolean);
  const words = raw.map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, ''));
  const clauses: Clause[] = [];
  let start = 0;
  let i = 0;
  while (i < raw.length) {
    // Boundary candidates after word i: punctuation at its end, or connective words at i+1.
    const punct = /[,.;!?]$/.test(raw[i]);
    let j = i + 1;
    let connective = false;
    while (j < raw.length && (BOUNDARY.has(words[j]) || (words[j] === 'after' && words[j + 1] === 'that') || words[j] === 'that')) {
      if (words[j] === 'that' && words[j - 1] !== 'after') break;
      connective = true;
      j++;
    }
    if ((punct || connective) && j < raw.length && COMMAND_START.has(words[j]) && i + 1 > start) {
      clauses.push({ text: raw.slice(start, i + 1).join(' ').replace(/[,;]$/, ''), start, end: i + 1, next: j });
      start = j;
      i = j;
      continue;
    }
    i++;
  }
  if (start < raw.length) clauses.push({ text: raw.slice(start).join(' '), start, end: raw.length, next: -1 });
  return clauses;
}

export function isContentClause(text: string): boolean {
  return CONTENT_START.test(text.trim());
}

/** Leading words of `cur` that also appear, identically, in `prev` (the voice engine's frozen prefix stand-in). */
export function stableWordCount(prev: string, cur: string, stableChars?: number): number {
  const cw = cur.split(/\s+/).filter(Boolean);
  if (stableChars !== undefined && stableChars >= 0) {
    const pre = cur.slice(0, stableChars);
    // Only whole words inside the frozen prefix count.
    const n = pre.split(/\s+/).filter(Boolean).length;
    return /\s$/.test(pre) || stableChars >= cur.length ? n : Math.max(0, n - 1);
  }
  const pw = prev.split(/\s+/).filter(Boolean);
  let n = 0;
  // The last word of the previous partial may still have been growing ("sla" -> "slack").
  while (n < pw.length - 1 && n < cw.length && pw[n] === cw[n]) n++;
  if (n === pw.length - 1 && pw.length && cw.length > n && cw[n] === pw[n] && cw.length > pw.length) n++;
  return n;
}

/**
 * Clauses (beyond `already`) that are ready to run now: complete (a boundary and at least one word
 * of the next clause follow, all within the stable words), not open-ended content, not dangling,
 * and not followed by a retraction anywhere later in the partial.
 */
export function readyClauses(text: string, stableWords: number, already: number): Clause[] {
  const clauses = splitClauses(text);
  const out: Clause[] = [];
  for (let k = already; k < clauses.length - 1; k++) {
    const c = clauses[k];
    if (c.next < 0 || c.next + 1 > stableWords) break; // the next clause's first word must be stable too
    if (isContentClause(c.text)) break; // content and everything after it waits for the final
    if (RETRACTION.test(c.text)) break; // "open notepad no wait open slack": the final decides
    const after = text.split(/\s+/).filter(Boolean).slice(c.end).join(' ');
    if (RETRACTION.test(after)) break;
    if (isDangling(c.text)) break;
    out.push(c);
  }
  return out;
}

/* ----------------------------- dangling fragments ---------------------------- */

const DANGLING_END = new Set([
  'and', 'or', 'but', 'so', 'then', 'also', 'i', 'we', 'he', 'she', 'they', 'my', 'your', 'our', 'their', 'the', 'a', 'an',
  'to', 'for', 'of', 'with', 'from', 'into', 'onto', 'at', 'um', 'uh', 'umm', 'uhh',
]);
const BARE_VERB = /^(?:(?:please|can you|could you|now|just|and|then|so)\s+)*(open|go|go to|switch|switch to|click|click on|type|write|search|search for|message|tell|launch|navigate to|visit|bring up|show me|let's|let me|i want to|i need to|i'd like to)$/i;

/**
 * An utterance that cannot be a request on its own: it ends on a conjunction, pronoun, article,
 * preposition or auxiliary ("and I", "open my"), or is a bare verb ("open", "go to").
 */
export function isDangling(cleaned: string): boolean {
  const w = normWords(cleaned);
  if (!w.length) return false;
  if (BARE_VERB.test(w.join(' '))) return true;
  return DANGLING_END.has(w[w.length - 1]);
}

/* ----------------------------- confirm answers ------------------------------- */

const CONFIRM_NO = /^(no|nope|nah|don't|dont|do not|cancel|stop|never ?mind|abort|not now|no thanks|wait|hold on|don't do (it|that))\b/i;
const CONFIRM_YES = /^(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|send it|post it|confirm|approve|approved|proceed|go for it)\b[\s,.!]*(?:(?:please|go ahead|do it|send it|thanks)[\s,.!]*)*$/i;

/** A spoken answer to a pending approval: true / false, or null when it is something else. */
export function confirmAnswer(cleaned: string): boolean | null {
  const t = cleaned.trim().toLowerCase().replace(/[’]/g, "'");
  if (!t) return null;
  if (CONFIRM_NO.test(t)) return false;
  if (CONFIRM_YES.test(t)) return true;
  return null;
}

/** Opens with a stop or retraction word: the running task should hold while the user goes on. */
export function opensWithRetraction(cleaned: string): boolean {
  return /^(no|nope|stop|wait|cancel|never ?mind|actually|hold on|not that|don't|dont|do not|scratch that|instead)\b/i.test(cleaned.trim());
}

const CONTENT_FREE = new Set([...DANGLING_END, 'yeah', 'yes', 'okay', 'ok', 'hmm', 'mm', 'oh', 'ah', 'well', 'right', 'hey', 'groot', 'now', 'want', 'need', 'gonna', "i'm", 'im', 'lets', "let's", 'me']);

/** A fragment that carries nothing ("and I", "um so the"): dropped when the next utterance is a full command. */
export function isContentFree(s: string): boolean {
  const w = normWords(s);
  return w.every((x) => CONTENT_FREE.has(x));
}

/** "You know what?", "okay so", "hey": a lead-in before the first command of an utterance. */
export function isPreamble(s: string): boolean {
  return /^(?:(?:you know what|so|okay|ok|alright|all right|hey|hi|hello|um+|uh+|well|right|listen|look|now|yeah|groot|hey groot)[\s,.!?]*)+$/i.test(s.trim());
}

/** Starts with a command word, optionally after "please" / "can you" / "now" / "just". */
export function startsWithCommandWord(s: string): boolean {
  const w = normWords(s.replace(/^(?:(?:please|can you|could you|now|just|and|then)\s+)+/i, ''));
  return !!w.length && COMMAND_START.has(w[0]);
}

/**
 * Removes the clauses already dispatched from the final transcript. `dispatched` holds the
 * normalised words of each dispatched clause, in order. Returns the index of the first clause
 * that no longer matches (or dispatched.length) and the clauses of the final.
 */
export function matchDispatched(final: string, dispatched: string[][]): { clauses: Clause[]; matched: number } {
  const clauses = splitClauses(final);
  let matched = 0;
  while (matched < dispatched.length && matched < clauses.length) {
    const a = normWords(clauses[matched].text);
    const b = dispatched[matched];
    if (a.length !== b.length || a.some((w, i) => w !== b[i])) break;
    matched++;
  }
  return { clauses, matched };
}

/** The final text from clause `k` on (raw words). */
export function textFromClause(final: string, clauses: Clause[], k: number): string {
  if (k >= clauses.length) return '';
  return final.split(/\s+/).filter(Boolean).slice(clauses[k].start).join(' ');
}

/** Removes leading connectives from a request that is not merged ("and go to my hub" -> "go to my hub"). */
export function stripLeadingConnective(s: string): string {
  return s.replace(/^(?:(?:and then|and|then|also|after that|next|so)\s+)+/i, '').trim();
}

/* ----------------------------- recognition ---------------------------------- */

const ARG_FREE = /^(scroll (up|down)( a bit)?|page (up|down)|(open )?(a )?new tab|go back|go forward|refresh( the page| this page)?|reload( the page| this page)?|close (this|the) (window|tab)|minimi[sz]e (this|the) window|maximi[sz]e (this|the) window)$/;
const OPEN_VERB = /^(open|launch|start|switch to|go to|bring up)\s+(?:(?:my|the)\s+)?(.+)$/;

/**
 * A command that is complete by itself the moment it appears in a partial: an argument-free command
 * ("scroll down", "new tab", "go back"), or open / launch / start / switch to / go to + the exact name of
 * an installed app or open window, when no longer known name starts with the same words
 * ("open visual" never fires while "Visual Studio Code" is installed).
 */
export function recognizedCommand(req: string, names: string[]): boolean {
  const s = normWords(req.replace(/^(?:(?:please|can you|could you|now|just)\s+)+/i, '')).join(' ');
  if (!s || RETRACTION.test(s)) return false;
  if (ARG_FREE.test(s)) return true;
  const m = OPEN_VERB.exec(s);
  if (!m) return false;
  const target = m[2].replace(/\s+(app|application|for me|please)$/, '').trim();
  if (!target) return false;
  const known = names.map((n) => normWords(n.replace(/[_-]+/g, ' ')).join(' ')).filter(Boolean);
  if (!known.includes(target)) return false;
  return !known.some((k) => k !== target && k.startsWith(target + ' '));
}
