/**
 * Recognition hints (VoiceEngine.setHints): the user's vocabulary, app and window names, on-screen labels.
 *
 * Two mechanisms, both conservative:
 *  1. Native contextual biasing: the phrases become per-stream sherpa-onnx hotwords (modified beam search,
 *     HOTWORDS_SCORE). This is what makes rare names come out right ("Kartik", "Groot", "Purov").
 *  2. Sounds-alike post-correction of what is left ("Grute" -> "Groot", "linked in" -> "LinkedIn"): a window of
 *     the transcript is replaced by a hint only if its accent-tolerant phonetic key matches closely, its
 *     spelling is close, the match is unique among the hints, and the window is not a common English word.
 */

/** Hotword boost. 3.0 measured best on the accented set; 4.0 started turning "Shogun" into "Kartik". */
export const HOTWORDS_SCORE = 3.0;
export const MAX_HINTS = 300;

/** Frequent English words: never boosted, never replaced (keeps "the shogun" from becoming a name). */
const COMMON = new Set(
  (
    'a about above after again all also am an and any are as at back be because been before being below between both but by can ' +
    'could did do does doing down during each else even every few for from further get go going good got had has have having he ' +
    'her here hers him his how i if in into is it its just know let like look make me more most my new no nor not now of off on ' +
    'once one only open or other our out over own page please put right same say see she should show so some such take than ' +
    'that the their them then there these they this those through time to too two under until up us use very want was way we ' +
    'well were what when where which while who why will with would yes yeah yep you your ' +
    'click close type press scroll search find send write call play stop start select copy paste save tab window file edit view ' +
    'message chat home settings browser terminal profile post first second third next last code running late thank thanks hello hi hey ' +
    'shogun sugar winning heart set sharon party world word work walk war wrap rap brow brew pain paint paige jart journal'
  ).split(/\s+/),
);

export interface PreparedHints {
  /** Phrases as given (deduplicated, cleaned). */
  phrases: string[];
  /** sherpa-onnx hotwords string ('/'-separated), or '' for none. */
  hotwords: string;
  /** Candidates for post-correction. */
  entries: HintEntry[];
}
interface HintEntry {
  text: string;
  words: number;
  key: string;
  letters: string;
}

const EMPTY: PreparedHints = { phrases: [], hotwords: '', entries: [] };

/** Cleans and indexes a hint list. Cheap (a few ms for 300 phrases). */
export function prepareHints(input: readonly string[] | null | undefined): PreparedHints {
  if (!input || input.length === 0) return EMPTY;
  const seen = new Set<string>();
  const phrases: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const p = raw
      .replace(/[^\p{L}\p{N}' .&+-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!p || p.length > 40 || !/[A-Za-z]/.test(p)) continue;
    const words = p.split(' ');
    if (words.length > 4) continue;
    const lc = p.toLowerCase();
    if (seen.has(lc)) continue;
    // Single common words gain nothing from biasing and are the main source of false insertions.
    if (words.length === 1 && (COMMON.has(lc) || lc.length <= 2)) continue;
    seen.add(lc);
    phrases.push(p);
    if (phrases.length >= MAX_HINTS) break;
  }
  // Hotword phrases may only contain characters the BPE vocab can encode; keep letters, digits, spaces.
  const hot = phrases.map((p) => p.replace(/[^A-Za-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()).filter((p) => p.length > 1);
  const entries = phrases
    .filter((p) => /^[A-Za-z][A-Za-z0-9 '-]*$/.test(p))
    .map((p) => ({ text: p, words: p.split(' ').length, key: phoneticKey(p), letters: lettersOf(p) }))
    .filter((e) => e.key.length >= 3);
  return { phrases, hotwords: hot.join('/'), entries };
}

const lettersOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Accent-tolerant phonetic key: merges the distinctions Indian-English speakers (and the recogniser)
 * blur: v/w, aspirated stops (bh dh gh kh th ph), retroflex vs dental t/d, sh/s, z/s, c/k/q, doubled letters,
 * and all vowels after the first letter.
 */
export function phoneticKey(s: string): string {
  let t = lettersOf(s);
  if (!t) return '';
  t = t
    .replace(/ph/g, 'f')
    .replace(/([bdgkt])h/g, '$1')
    .replace(/d/g, 't')
    .replace(/sh/g, 's')
    .replace(/ch/g, 'c')
    .replace(/w/g, 'v')
    .replace(/z/g, 's')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/ck/g, 'k');
  const first = t[0];
  let rest = t.slice(1).replace(/[aeiouyh]/g, '');
  rest = rest.replace(/(.)\1+/g, '$1');
  return (/[aeiouy]/.test(first) ? 'A' : first) + rest;
}

function lev(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

export interface Replacement {
  from: string;
  to: string;
}

/**
 * Replaces sounds-alike windows of `text` with hint spellings. Returns the corrected text and what changed.
 * Never touches a window made of common English words, and only applies a hint when it is the unique best match.
 */
export function correctWithHints(text: string, hints: PreparedHints): { text: string; replacements: Replacement[] } {
  if (!hints.entries.length || !text) return { text, replacements: [] };
  const r = correctWords(text.split(/\s+/).filter(Boolean), hints);
  return { text: r.words.join(' '), replacements: r.replacements };
}

/** Common English endings: a word ending in one of these that differs from the hint is an inflection, not a mishearing. */
const INFLECTION = /(ate|ates|ated|ities|ity|ies|ing|ings|ed|er|ers|ion|ions|ment|ments|ly|al|ive)$/;

/**
 * Word-array form of correctWithHints. Each output unit (a word, or a multi-word hint) comes with the
 * [start, end) span of input words it replaced, so callers can map corrected words back to audio times.
 * Words keep their punctuation.
 */
export function correctWords(
  toks: string[],
  hints: PreparedHints,
): { words: string[]; spans: Array<[number, number]>; replacements: Replacement[] } {
  const spans: Array<[number, number]> = [];
  if (!hints.entries.length) return { words: toks.slice(), spans: toks.map((_, i): [number, number] => [i, i + 1]), replacements: [] };
  const core = toks.map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''));
  const replacements: Replacement[] = [];
  const out: string[] = [];
  let i = 0;
  while (i < toks.length) {
    let best: { n: number; entry: HintEntry; score: number } | null = null;
    // Longest window first: "linked in" -> "LinkedIn" before "linked" alone is considered.
    for (let n = 3; n >= 1 && !best; n--) {
      if (i + n > toks.length) continue;
      const win = core.slice(i, i + n);
      if (win.some((w) => !w)) continue;
      // Inner punctuation (", ." between words) is a phrase boundary: do not merge across it.
      if (toks.slice(i, i + n - 1).some((t) => /[,.;:!?]$/.test(t))) continue;
      const winText = win.join(' ');
      if (win.every((w) => COMMON.has(w.toLowerCase()))) continue;
      const firstCommon = COMMON.has(win[0].toLowerCase());
      const lastCommon = COMMON.has(win[n - 1].toLowerCase());
      const wKey = phoneticKey(winText);
      const wLet = lettersOf(winText);
      if (wKey.length < 3) continue;
      const cands: { entry: HintEntry; score: number }[] = [];
      for (const e of hints.entries) {
        if (Math.abs(e.words - n) > 1) continue;
        if (e.letters === wLet) {
          // Same letters, different spacing/case ("linked in" -> "LinkedIn"); exact matches are no-ops.
          if (e.text !== winText) cands.push({ entry: e, score: 0 });
          else cands.push({ entry: e, score: -1 }); // already right: blocks other replacements
          continue;
        }
        // A window with more words than the hint may only be merged when the letters are identical
        // (handled above); otherwise it would swallow a neighbour ("Groot O[pen]" -> "Groot").
        if (n > e.words) continue;
        // Never swallow a neighbouring common word ("open my brave" must not become "open Brave").
        const hw = e.text.toLowerCase().split(' ');
        if (firstCommon && hw[0] !== win[0].toLowerCase()) continue;
        if (lastCommon && hw[hw.length - 1] !== win[n - 1].toLowerCase()) continue;
        if (n > 1 && n === e.words) {
          // Every word must sound like its counterpart ("Groot messages" is not "Direct messages").
          let ok = true;
          for (let j = 0; j < n && ok; j++) {
            const a = phoneticKey(win[j]);
            const b = phoneticKey(hw[j]);
            if (a !== b && lev(a, b) / Math.max(a.length, b.length, 1) > 0.34) ok = false;
          }
          if (!ok) continue;
        }
        if (n === 1 && e.words === 1) {
          // "activate" / "activities" vs "Activity": an English inflection of a shared stem, not a mishearing.
          const a = win[0].toLowerCase();
          const b = hw[0];
          let p = 0;
          while (p < a.length && p < b.length && a[p] === b[p]) p++;
          if (p >= 4 && INFLECTION.test(a) && !b.endsWith(a.slice(p))) continue;
        }
        const kd = lev(wKey, e.key) / Math.max(wKey.length, e.key.length);
        const ld = lev(wLet, e.letters) / Math.max(wLet.length, e.letters.length);
        // Strict: phonetic keys nearly identical AND spelling reasonably close AND similar length.
        // Identical keys allow looser spelling ("Grute" ~ "Groot": vowels differ, consonants agree).
        const maxLd = kd === 0 && wLet.length >= 4 ? 0.6 : 0.42;
        if (kd > 0.25 || ld > maxLd || Math.abs(wLet.length - e.letters.length) > Math.max(2, e.letters.length * 0.4)) continue;
        cands.push({ entry: e, score: kd + ld });
      }
      if (!cands.length) continue;
      cands.sort((a, b) => a.score - b.score);
      const top = cands[0];
      const tie = cands.find((c) => c !== top && Math.abs(c.score - top.score) < 0.05 && c.entry.letters !== top.entry.letters);
      if (top.score < 0 || tie) {
        if (top.score < 0) {
          best = { n, entry: top.entry, score: -1 };
        }
        continue; // ambiguous between two hints: leave the text alone
      }
      best = { n, entry: top.entry, score: top.score };
    }
    if (best && best.score >= 0) {
      const from = toks.slice(i, i + best.n).join(' ');
      const lead = toks[i].match(/^[^\p{L}\p{N}]*/u)?.[0] ?? '';
      const trail = toks[i + best.n - 1].match(/[^\p{L}\p{N}]*$/u)?.[0] ?? '';
      const to = lead + best.entry.text + trail;
      if (to !== from) replacements.push({ from, to: best.entry.text });
      out.push(to);
      spans.push([i, i + best.n]);
      i += best.n;
    } else if (best) {
      // Already spelled like a hint: keep the window as is.
      for (let j = i; j < i + best.n; j++) {
        out.push(toks[j]);
        spans.push([j, j + 1]);
      }
      i += best.n;
    } else {
      out.push(toks[i]);
      spans.push([i, i + 1]);
      i++;
    }
  }
  return { words: out, spans, replacements };
}
