/**
 * Voice utterance handling: wake phrases, acknowledgements, fragments that continue the
 * previous request, corrections, small talk. Pure functions, unit-tested.
 */

/** Misheard forms of "Groot" seen in real sessions. With a greeting in front, looser forms count too. */
const WAKE_STRICT = '(?:groot|grute|grude|grut|grood|groote|gruth)';
const WAKE_LOOSE = '(?:groot|grute|grude|grut|grood|groote|gruth|root|group|grew|grew|gru|brute)';
const WAKE_RE = new RegExp(`^(?:(?:hey|hello|hi|ok|okay|yo)[\\s,]+${WAKE_LOOSE}|${WAKE_STRICT})\\b[\\s,!.:?-]*`, 'i');

/** Removes a leading wake phrase ("Hey Grute, open ..." -> "open ..."). */
export function stripWake(s: string): string {
  return s.replace(WAKE_RE, '').trim();
}

/** The utterance is only the wake phrase ("Hey grut"). */
export function isWakeOnly(s: string): boolean {
  const t = s.trim();
  return !!t && WAKE_RE.test(t) && stripWake(t).replace(/[^\p{L}\p{N}]+/gu, '') === '';
}

const ACK_WORDS = new Set([
  'yeah', 'yea', 'yep', 'yup', 'yes', 'ok', 'okay', 'hmm', 'hm', 'mm', 'mhm', 'um', 'uh', 'uh huh', 'ah', 'oh', 'dear',
  'sure', 'right', 'alright', 'all right', 'cool', 'nice', 'great', 'fine', 'good', 'got it', 'i see', 'so', 'well',
]);

function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "Yeah", "Okay.", "Hmm", "Dear": an acknowledgement or filler with no request in it. */
export function isAckOnly(s: string): boolean {
  const n = norm(stripWake(s));
  if (!n) return false;
  if (ACK_WORDS.has(n)) return true;
  const words = n.split(' ');
  return words.length <= 3 && words.every((w) => ACK_WORDS.has(w));
}

/** "Yeah, now go to GitHub" -> "now go to GitHub". "Right click it" keeps "Right". */
export function stripAck(s: string): string {
  let t = s.trim();
  for (let i = 0; i < 3; i++) {
    const m = /^(yeah|yea|yep|yup|okay|ok|hmm+|hm|um+|uh+|mhm|oh|ah|so|well|yes(?=[,.!]))[\s,.!]+(?=\S)/i.exec(t);
    if (!m) break;
    t = t.slice(m[0].length).trim();
  }
  return t;
}

/** Wake phrase + leading acknowledgement removed; this is what the agent treats as the request. */
export function cleanUtterance(s: string): string {
  return stripAck(stripWake(stripAck(s.trim())));
}

/** A correction or a change of mind: replaces the previous request instead of extending it. */
export function isCorrection(s: string): boolean {
  return /^(no\b|nope\b|never ?mind\b|rather than that\b|instead\b|actually\b|forget (it|that)\b|scratch that\b|cancel\b|stop\b|wait\b|not that\b)/i.test(norm(s));
}

const ACTION_VERBS = /\b(open|launch|start|run|close|go|navigate|visit|click|press|hit|tap|select|choose|pick|type|write|dictate|send|reply|search|google|find|look|scroll|show|play|pause|stop|switch|focus|minimi[sz]e|maximi[sz]e|snap|save|copy|paste|undo|delete|remove|move|drag|zoom|refresh|reload|turn|set|make|create|add|tell|read|check|call|message|email|post|share|download|upload|print|log|sign|lock|mute|take|bring|put|fill|enter|submit|book|buy|order)\b/i;

/** Words a sentence does not end on: "open my", "search for", "go to the". */
const OPEN_END = /\b(and|to|for|the|my|a|an|in|on|of|with|then|or|at|about|from|into|onto|search|open|go|find|type|write|named|called|is|are|by|this|that|some|your)\s*[?.!,]*$/i;

const CONTINUATION_START = /^(and|then|also|or|plus|but|in|on|to|into|onto|with|for|from|at|of|by|after that|after|where|which|that|who|so that|because|named|called)\b/i;

/**
 * Does `next` continue `prev` (one request spoken with pauses)? True when it starts like a
 * continuation, is a fragment with no verb, or `prev` ended on an open word.
 * A correction or a clear new command (a verb at the start, after a complete `prev`) is not a continuation.
 */
export function isContinuation(prev: string, next: string): boolean {
  const p = cleanUtterance(prev);
  const n = cleanUtterance(next);
  if (!p || !n) return false;
  if (isCorrection(next) || isCorrection(n)) return false;
  if (CONTINUATION_START.test(n)) return true;
  if (OPEN_END.test(p)) return true;
  const words = n.split(/\s+/);
  if (words.length <= 3 && !ACTION_VERBS.test(n)) return true; // "profile", "my hub"
  return false;
}

/** Starts like a command ("open …", "go to …", "please scroll …"), not like dictated prose. */
export function startsWithCommand(s: string): boolean {
  const n = cleanUtterance(s).replace(/^(please|can you|could you|now|just|and|then)\s+/i, '');
  return /^(open|launch|close|go|navigate|click|press|type|write|scroll|switch|focus|search|google|show|stop|cancel|send|save|copy|paste|undo|delete|minimi[sz]e|maximi[sz]e|snap|zoom|refresh|reload|select|find|play|pause)\b/i.test(n);
}

/** Joins a continuation onto the previous request text. */
export function mergeUtterances(prev: string, next: string): string {
  const p = cleanUtterance(prev).replace(/[?.!]+$/, '');
  const n = cleanUtterance(next).replace(/^,\s*/, '');
  return `${p} ${n}`.replace(/\s+/g, ' ').trim();
}

/* ----------------------------- small talk ----------------------------------- */

const GREETING = /^(hi|hello|hey|hiya|good (morning|afternoon|evening))( there| groot)?$/;
const HOW_ARE_YOU = /^(how are you|how are you doing|how you doing|how's it going|how is it going|what's up|whats up|sup|how do you do)( today)?$/;
const THANKS = /^(thanks|thank you|thanks a lot|thank you so much|cheers|great job|good job|well done|nice work|awesome)( groot)?$/;
const BYE = /^(bye|goodbye|see you|good night|that's all|that is all)$/;

/** A short canned reply for small talk, or null. Groot is not a chatbot. */
export function smallTalkReply(s: string): string | null {
  const n = norm(stripWake(s)).replace(/'/g, "'");
  if (!n) return null;
  if (GREETING.test(n)) return 'Hi.';
  if (HOW_ARE_YOU.test(n)) return 'All good.';
  if (THANKS.test(n)) return "You're welcome.";
  if (BYE.test(n)) return 'Okay.';
  return null;
}

/** "show me where…", "point to…": the only requests that may leave drawings on screen. */
export function isShowRequest(s: string): boolean {
  return /\b(show me where|where is|where's|where are|where do i|where can i|point (to|at|out)|highlight|which (one|button|icon)|mark|circle|draw)\b/i.test(s);
}

/** A `done` text that promises a further step ("I'll click Experience next", "then I will open it"). */
export function promisesMore(text: string): boolean {
  return /\b(i'll|i will|i'm going to|i am going to|let me(?! know)|next,? i|now i'll|then i)\b(?!.*\b(if you|when you|if needed|let me know)\b)/i.test(text);
}

/** The request asks to write/type/dictate content. */
export function isWriteRequest(s: string): boolean {
  return /^(?:\w+\s+){0,6}?(write|type|dictate|compose|draft|enter)\b/i.test(cleanUtterance(s));
}

/** A model question that asks the user for content to write. */
export function asksForContent(q: string): boolean {
  return /\b(what should|what do you want|what would you like|what text|what message|what to (write|type|say)|what should it say|the message say)\b/i.test(q);
}
