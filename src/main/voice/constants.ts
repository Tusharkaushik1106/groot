/**
 * Voice tunables. Every latency/robustness knob of the voice pipeline lives here.
 * Times are milliseconds unless the name says otherwise. Measured with scripts/voice-bench.mjs.
 */

/** Recogniser input rate. The capture window resamples the microphone to this. */
export const SAMPLE_RATE = 16000;
/** Samples per frame sent from the capture worklet (32 ms = one Silero window). */
export const FRAME_SAMPLES = 512;

/* ---------------------------------------------------------------- VAD */

/** Silero speech probability threshold (0..1). Higher ignores more noise but may clip soft onsets. */
export const VAD_THRESHOLD = 0.5;
/** Speech must last this long before the VAD reports it (speechStart latency is roughly this + 1-2 frames). */
export const VAD_MIN_SPEECH_MS = 32;
/**
 * Hysteresis inside the VAD: it keeps reporting speech this long after the probability drops.
 * Our own trailing-silence logic below sits on top and already counts this time.
 */
export const VAD_MIN_SILENCE_MS = 64;
/** Audio kept from before the VAD triggered, so the first phoneme is not clipped. */
export const PREROLL_MS = 320;

/* ---------------------------------------------------------- endpointing */

/**
 * Trailing silence that ends an utterance whose text reads as a complete command. Final arrives ~this
 * + 0-60 ms after speech ends; the agent speculates on 'tentative' (~100 ms of silence) so most of this
 * wait is hidden. Was 288: a real session (Indian English, natural pauses) showed 0.3-0.5 s pauses
 * inside one request; 512 keeps those together.
 */
export const ENDPOINT_SILENCE_MS = 512;
/** 1-2 word fragments that are not a known complete command ("profile", "Hi Kartik"): wait longer. */
export const ENDPOINT_SHORT_MS = 896;
/**
 * Trailing silence when the transcript reads unfinished: ends in a conjunction, preposition, article,
 * possessive, determiner or ordinal ("search for", "go to my", "the first"), a trailing comma, or is a
 * bare greeting ("hey Groot"). Values are 64 + n*32 because silence is counted in 32 ms frames.
 */
export const ENDPOINT_HOLD_MS = 1120;
/**
 * "Probably finished": after this much silence the utterance is decoded and, when the decode is done,
 * emitted as 'tentative' (the agent may start its model call). The same result is reused verbatim
 * for 'final' if no more speech arrives, so tentative and final agree. Counted like
 * ENDPOINT_SILENCE_MS (includes VAD_MIN_SILENCE_MS); with 32 ms frames the useful values are
 * 96 (first silent frame), 128, 160, ...
 */
export const TENTATIVE_SILENCE_MS = 96;
/** Utterances with less voiced audio than this are noise (click, cough, breath): discard without decoding. */
export const MIN_VOICED_MS = 160;
/**
 * Results of at most LOW_CONFIDENCE_MAX_WORDS words whose mean token log-probability is below this are
 * treated as noise and discarded (cough -> "Yeah" measured -0.53; real speech >= -0.32).
 */
export const LOW_CONFIDENCE_LOGPROB = -0.45;
export const LOW_CONFIDENCE_MAX_WORDS = 2;
/** Hard cap on one utterance; long dictation is finalised in pieces of at most this length. */
export const MAX_UTTERANCE_MS = 30_000;

/* -------------------------------------------------------------- partials */

/** First live transcript once this much speech has been heard. */
export const FIRST_PARTIAL_MS = 224;
/** Then decode the uncommitted tail every this much new audio (only while no decode is running). */
export const PARTIAL_INTERVAL_MS = 320;

/* ------------------------------------------------- streaming (LocalAgreement) */

/**
 * Partials commit ("freeze") the words two consecutive decodes agree on; frozen audio leaves the
 * decode window, so every decode covers only LEFT_CONTEXT_MS of frozen audio + the uncommitted tail.
 * That keeps decode cost flat as the utterance grows (it used to re-decode the whole utterance).
 */
export const LEFT_CONTEXT_MS = 512;
/** Silence appended to every decode so the last word is emitted completely (cut-off final words). */
export const TAIL_PAD_MS = 320;
/** Words ending this close to the live edge of the audio are never frozen (they may still be in progress). */
export const COMMIT_GUARD_MS = 160;
/** If the uncommitted tail grows past this without agreement, freeze its words older than TAIL_KEEP_MS. */
export const TAIL_MAX_MS = 2500;
export const TAIL_KEEP_MS = 1000;

/* ------------------------------------------------------------------ misc */

/** Microphone level events: at most one per this interval (<= 20 Hz). */
export const LEVEL_INTERVAL_MS = 64;
/**
 * onnxruntime intra-op threads per decode. On an idle i5-1240P 2 and 4 are equally fast; with other
 * apps busy (the normal case for a desktop agent) 4 cut the tentative p90 from ~495 to ~364 ms.
 */
export const DECODE_THREADS = 4;
/**
 * Tentative/final for utterances up to this long are decoded in one pass over the whole utterance
 * (most accurate). Longer ones use frozen prefix + tail so the cost stays bounded. The final may then
 * revise the frozen prefix of short utterances (agreed contract; logged).
 */
export const FULL_DECODE_MAX_MS = 4000;
