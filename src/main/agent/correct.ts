/**
 * Local correction of misheard names in a speech transcript: transcript words are matched
 * against installed app names, open window titles/processes and on-screen element names
 * (spelling distance + a sounds-alike key). A word is replaced only on a confident, unique match.
 */

export interface Vocab {
  /** Display form, e.g. "Notepad", "general-chat", "GitHub". */
  phrase: string;
  /** Things on screen win ties against installed apps. */
  onScreen: boolean;
}

export interface Correction {
  from: string;
  to: string;
}

/** Everyday words that are never "corrected" into a name. */
const STOP = new Set(
  ('a an the my me i you your it its this that these those to for of in on at by with from into onto and or then also ' +
    'open close go get show search find type write click press select scroll down up left right page tab window app apps ' +
    'browser new now please can could would will just again first last next back home here there what where which who ' +
    'how is are was be do does did make take put set send read tell message mail chat file folder note notes text ' +
    'profile post posts link links settings setting screen view menu button box field bar list item items name one two ' +
    'some all any more less top bottom start end edit save copy paste find help start stop play pause yes no ok okay ' +
    'hey hi hello yeah yep groot rather than instead never mind something anything nothing want need like see look ' +
    // common verbs and everyday words seen corrupted in real use ("switch"->Search, "release"->Close, "work"->Warp)
    'switch focus launch run navigate visit bring move moves moved release released work works worked working ' +
    'turn change update add remove delete create call check keep let leave stay wait try use done finish finished ' +
    'team today tomorrow yesterday week day time thanks thank good great fine new old big small quick fast slow ' +
    'friday monday tuesday wednesday thursday saturday sunday morning evening night review risk land slips tell ' +
    'way thing things stuff word words line lines lot little bit more most other another same next previous ' +
    // function words, negations and pronouns ("Don't send it" must stay as said)
    "don't dont do not can't cant won't wont isn't it's i'm let's lets he she him her his they them their we us our " +
    'its was were has have had been being if so but because as about over under after before up out off ' +
    // UI nouns ("Activity panel", "the channel" must stay as said)
    'panel panels channel channels tabs pane sidebar section dm dms thread threads inbox conversation conversations ' +
    'group groups server servers meeting document documents doc docs sheet account page pages area option options dialog ' +
    'popup windows header footer form card row column icon image picture photo video song track playlist folder files ' +
    'email emails messages chats contact contacts people person user users calendar event events search results result')
    .split(' '),
);

/** First sound of a word (vowels as one class; j / ch / sh as one class). */
function firstSound(w: string): string {
  const k = soundKey(w);
  if (!k) return '';
  const c = k[0];
  if ('aeiouyhw'.includes(c)) return 'V';
  if (c === 'j') return 'x';
  return c;
}

/** Strips decorations from UI names: "general-chat (text channel)", "#general-chat", "Inbox (3 unread)". */
export function cleanName(s: string): string {
  return s
    .replace(/\s*\((?:text|voice|forum|stage|announcement)s? channel\)|\s*\(\d*\s*unread\)|\s*\(\d+\)\s*$/gi, '')
    .replace(/^\(\d+\)\s*/, '')
    .replace(/\s*\([^)]{1,30}\)\s*$/, '')
    .replace(/^[#@]/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Words after which the next 1-4 words are a TARGET (an app, site, window or on-screen name). */
const TARGET_VERB = /^(open|launch|start|run|go to|go back to|switch to|switch over to|switch back to|focus on|focus|click on|click|press|select|choose|close|navigate to|visit|bring up|show me|jump to)$/i;
/** Verbs after which an installed (not running) app name may be meant. */
const APP_VERB = /^(open|launch|start|run|switch to|switch over to|switch back to)$/i;
/** Words that end a target span. */
const SPAN_END = new Set(['and', 'then', 'but', 'so', 'to', 'for', 'with', 'about', 'please', 'now', 'again', 'because', 'where', 'which', 'that']);
/** Dictated content is never corrected. */
const DICTATION = /^\s*(?:(?:please|can you|could you)\s+)?(type|write|say|dictate|enter|input|compose|draft)\b/i;

/**
 * Corrects misheard names only inside TARGET spans: the 1-4 words after open / go to / switch to /
 * click / close …, the site after "search … on", or a short verbless utterance ("General Jart").
 * Command verbs, everyday words, dictated text and quoted text are never touched.
 */
export function correctTargets(text: string, vocab: Vocab[]): { text: string; corrections: Correction[] } {
  if (DICTATION.test(text) || /["“]/.test(text)) return { text, corrections: [] };
  const toks: Array<{ w: string; start: number; end: number; punctAfter: boolean }> = [];
  const re = /[\p{L}\p{N}'’#._-]+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].length;
    toks.push({ w: m[0].toLowerCase(), start: m.index, end, punctAfter: /^\s*[,.;:!?]/.test(text.slice(end)) });
  }
  const spans: Array<[number, number, boolean]> = [];
  const verbAt = (i: number): number => {
    for (const n of [3, 2, 1]) {
      if (i + n > toks.length) continue;
      if (TARGET_VERB.test(toks.slice(i, i + n).map((t) => t.w).join(' '))) return n;
    }
    return 0;
  };
  let hasVerb = false;
  for (let i = 0; i < toks.length; i++) {
    let n = verbAt(i);
    if (!n && toks[i].w === 'search') {
      // "search X on/in SITE": only the site is a target.
      const k = toks.findIndex((t, j) => j > i && (t.w === 'on' || t.w === 'in'));
      if (k > 0) {
        i = k;
        n = 1;
      } else {
        hasVerb = true;
        continue;
      }
    }
    if (!n) continue;
    hasVerb = true;
    const s = i + n;
    let e = s;
    while (e < toks.length && e - s < 4 && !SPAN_END.has(toks[e].w) && !verbAt(e)) {
      e++;
      if (toks[e - 1].punctAfter) break;
    }
    // Installed-app names are candidates only after open / launch / start / switch to.
    const verb = toks.slice(i, i + n).map((t) => t.w).join(' ');
    if (e > s) spans.push([s, e, APP_VERB.test(verb)]);
    i = e - 1;
  }
  // A short utterance with no verb at all is a name ("General Jart", "the journal chat").
  if (!hasVerb && toks.length && toks.length <= 4 && !/\b(is|are|was|do|does|did|how|what|why|send|don't|dont|not|no|yes|it)\b/i.test(text)) spans.push([0, toks.length, false]);
  if (!spans.length) return { text, corrections: [] };
  const screenWords = new Set<string>();
  for (const v of vocab) if (v.onScreen) for (const w of words(v.phrase)) screenWords.add(w);
  const screenOnly = vocab.filter((v) => v.onScreen);
  let out = text;
  const corrections: Correction[] = [];
  for (const [s, e, apps] of spans.reverse()) {
    const a = toks[s].start;
    const b = toks[e - 1].end;
    // A span whose words are already on screen (or are everyday words) was not misheard.
    const content = toks.slice(s, e).map((t) => normWord(t.w)).filter((w) => w && !STOP.has(w));
    if (!content.length || content.every((w) => screenWords.has(w))) continue;
    const r = correctTranscript(text.slice(a, b), apps ? vocab : screenOnly);
    if (r.corrections.length) {
      out = out.slice(0, a) + r.text + out.slice(b);
      corrections.unshift(...r.corrections);
    }
  }
  return { text: out, corrections };
}

function normWord(s: string): string {
  return s.toLowerCase().replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Splits a vocabulary phrase / title into words ("general-chat" -> general chat). */
function words(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Damerau-Levenshtein (optimal string alignment). */
export function damerau(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const d: number[][] = Array.from({ length: m + 1 }, (_, i) => [i, ...new Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[m][n];
}

/**
 * Sounds-alike key: consonant skeleton with voiced/unvoiced pairs merged and soft c/g resolved.
 * notebad/notepad -> ntpt, wrap/warp -> wrp, gitub/github -> ktp, journal/general -> jrnl/jnrl.
 */
export function soundKey(w: string): string {
  let s = w.toLowerCase().replace(/[^a-z]/g, '');
  if (!s) return '';
  s = s
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/sh|ch/g, 'x')
    .replace(/th/g, 't')
    .replace(/dg/g, 'j')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/g(?=[eiy])/g, 'j')
    .replace(/q/g, 'k')
    .replace(/x(?!$)/g, 'x');
  const first = s[0];
  let out = /[aeiouyhw]/.test(first) ? first : '';
  const cls = (c: string): string => {
    if ('bp'.includes(c)) return 'p';
    if ('dt'.includes(c)) return 't';
    if ('gkc'.includes(c)) return 'k';
    if ('fv'.includes(c)) return 'f';
    if ('sz'.includes(c)) return 's';
    if ('aeiouyhw'.includes(c)) return '';
    return c;
  };
  for (const c of s) {
    const k = cls(c);
    if (k && out[out.length - 1] !== k) out += k;
  }
  return out;
}

function sim(a: string, b: string): number {
  return 1 - damerau(a, b) / Math.max(a.length, b.length, 1);
}

/** How well a heard word matches a vocabulary word (0..1). */
function wordScore(heard: string, target: string, relaxed = false): number {
  if (heard === target) return 1;
  // Everyday words are never a misheard name; a misheard name starts with the same sound.
  if (STOP.has(heard) || firstSound(heard) !== firstSound(target)) return 0;
  const s = sim(heard, target);
  const ka = soundKey(heard);
  const kb = soundKey(target);
  // Next to a word heard exactly ("journal chat" ~ "general chat"), a sounds-alike key is enough.
  if (relaxed && ka && kb && ka.length >= 3 && damerau(ka, kb) <= 1) return Math.max(s, 0.75);
  // ... or half the letters in place, same length ("General Jart" ~ "general chat").
  if (relaxed && heard.length >= 4 && Math.abs(heard.length - target.length) <= 1 && s >= 0.5) return 0.75;
  if (ka && ka === kb && s >= 0.5) return Math.max(s, 0.85);
  if (ka && kb && ka.length >= 3 && damerau(ka, kb) <= 1 && s >= 0.4) return Math.max(s, 0.75);
  if (heard.length >= 5 && s >= 0.8) return s;
  return 0;
}

interface Cand {
  phrase: string;
  tw: string[];
  joined: string;
  onScreen: boolean;
}

/** Corrects misheard names. Returns the corrected text and what was replaced. */
export function correctTranscript(text: string, vocab: Vocab[]): { text: string; corrections: Correction[] } {
  const cands: Cand[] = [];
  const seen = new Set<string>();
  for (const v of vocab) {
    const tw = words(v.phrase);
    if (!tw.length || tw.length > 3) continue;
    const joined = tw.join('');
    if (joined.length < 4) continue;
    const key = tw.join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    cands.push({ phrase: v.phrase, tw, joined, onScreen: v.onScreen });
  }
  if (!cands.length) return { text, corrections: [] };

  // Tokenise keeping the original spans.
  const toks: Array<{ s: string; w: string; start: number; end: number }> = [];
  const re = /[\p{L}\p{N}'’]+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) toks.push({ s: m[0], w: normWord(m[0]), start: m.index, end: m.index + m[0].length });

  const corrections: Correction[] = [];
  const reps: Array<{ start: number; end: number; to: string }> = [];
  let i = 0;
  while (i < toks.length) {
    let best: { n: number; c: Cand; score: number } | null = null;
    let second = 0;
    for (let n = Math.min(3, toks.length - i); n >= 1; n--) {
      const span = toks.slice(i, i + n);
      if (span.every((t) => STOP.has(t.w))) continue;
      const joined = span.map((t) => t.w).join('');
      for (const c of cands) {
        let score = 0;
        if (c.tw.length === n) {
          // word by word ("journal chat" ~ "general chat")
          let total = 0;
          let exact = 0;
          let ok = true;
          const anyExact = n > 1 && span.some((t, k) => t.w === c.tw[k]);
          for (let k = 0; k < n; k++) {
            const ws = wordScore(span[k].w, c.tw[k], anyExact);
            if (!ws) {
              ok = false;
              break;
            }
            if (ws === 1) exact++;
            total += ws;
          }
          if (ok) {
            score = total / n;
            if (n > 1 && exact === 0 && score < 0.9) score = 0; // multi-word: at least one word heard right
          } else if (anyExact && joined.length >= 8 && sim(joined, c.joined) >= 0.7 && span.every((t, k) => t.w === c.tw[k] || (!STOP.has(t.w) && firstSound(t.w) === firstSound(c.tw[k])))) {
            // one word heard right and the whole phrase close ("General Jart" ~ "general chat")
            score = 0.76;
          }
        }
        // run-together forms ("linked in" ~ "linkedin", "git hub" ~ "github")
        if (!score && n > 1 && c.tw.length === 1) score = joined === c.joined ? 0.95 : 0;
        if (!score && n === 1 && c.tw.length > 1) score = joined === c.joined ? 0.95 : 0;
        if (!score) continue;
        if (c.onScreen) score += 0.03;
        if (!best || score > best.score + 1e-9) {
          if (best && best.c.joined !== c.joined) second = Math.max(second, best.score);
          best = { n, c, score };
        } else if (best.c.joined !== c.joined) second = Math.max(second, score);
      }
      if (best && best.n === n) break; // longest span that matched wins
    }
    if (best && best.score >= 0.74 && best.score - second >= 0.08) {
      const span = toks.slice(i, i + best.n);
      const heard = text.slice(span[0].start, span[span.length - 1].end);
      const already = normWord(heard) === best.c.joined && heard.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() === best.c.tw.join(' ');
      if (!already && span.some((t) => !STOP.has(t.w))) {
        const isExactCaseless = span.map((t) => t.w).join(' ') === best.c.tw.join(' ');
        if (!isExactCaseless) {
          reps.push({ start: span[0].start, end: span[span.length - 1].end, to: best.c.phrase });
          corrections.push({ from: heard, to: best.c.phrase });
        }
      }
      i += best.n;
    } else i++;
  }
  let out = text;
  for (const r of reps.reverse()) out = out.slice(0, r.start) + r.to + out.slice(r.end);
  return { text: out, corrections };
}

/** Builds the vocabulary: app names, window title parts and processes, on-screen element names. */
export function buildVocab(apps: string[], windows: Array<{ title: string; process: string }>, elements: string[]): Vocab[] {
  const out: Vocab[] = [];
  const add = (p: string, onScreen: boolean) => {
    const t = cleanName(p);
    // Matching splits on "-"/"_" ("general-chat" = 2 words), so the word limit applies to that form.
    if (t && t.length <= 40 && t.split(/[\s_-]+/).filter(Boolean).length <= 3) out.push({ phrase: t, onScreen });
  };
  for (const w of windows) {
    add(w.process.replace(/\.exe$/i, ''), true);
    for (const part of w.title.split(/\s+[-|—–]\s+|\s*\|\s*/)) add(part.replace(/^\(\d+\)\s*/, ''), true);
  }
  for (const e of elements) add(e, true);
  for (const a of apps) add(a, false);
  return out;
}
