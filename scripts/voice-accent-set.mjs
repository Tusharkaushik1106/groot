// Builds an Indian-accented English test set for scripts/voice-bench.mjs (--set accent).
//
//   node scripts/voice-accent-set.mjs --sherpa1 <dir containing node_modules/sherpa-onnx-node@1.13.x> --voices <dir>
//
// Voices: Piper hi_IN voices from the sherpa-onnx TTS zoo (openly licensed, no sign-in):
//   https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-hi_IN-{rohan,priyamvada,pratham}-medium-int8.tar.bz2
// Each English command is written in Devanagari transliteration, so a Hindi voice reads it the way a
// Hindi speaker pronounces English (retroflex t/d, "v/w" merger, Indian vowel qualities). sherpa-onnx 2.x
// dropped the espeak-ng phonemizer these voices need, so generation uses a 1.13.x install outside the repo.
// Output: %TEMP%\groot-voice-accent\{*.wav, manifest.json} (16 kHz mono, room tone before/after).
// Still synthetic: real accented speech is harder; treat results as an upper bound.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { argValue, writeWav16 } from './voice-lib.mjs';

export const ACCENT_DIR = join(tmpdir(), 'groot-voice-accent');

/** [id, English reference, Devanagari transliteration, names that must come out right] */
export const ACCENT_SENTENCES = [
  ['hey-groot-brave', 'hey Groot open my Brave browser', 'हे ग्रूट, ओपन माय ब्रेव ब्राउज़र', ['Groot', 'Brave']],
  ['notepad-purov', 'open Notepad and write a message for Purov', 'ओपन नोटपैड एंड राइट अ मैसेज फॉर पुरव', ['Notepad', 'Purov']],
  ['github', 'go to my GitHub profile', 'गो टू माय गिटहब प्रोफ़ाइल', ['GitHub']],
  ['warp', 'open my Warp terminal where the code is running', 'ओपन माय वॉर्प टर्मिनल, वेयर द कोड इज़ रनिंग', ['Warp']],
  ['general-chat', 'go to the general chat in Discord', 'गो टू द जनरल चैट इन डिस्कॉर्ड', ['general chat', 'Discord']],
  ['linkedin-kartik', 'search LinkedIn for Kartik', 'सर्च लिंक्डइन फॉर कार्तिक', ['LinkedIn', 'Kartik']],
  ['sanjay', 'send a message to Sanjay saying I will be late', 'सेंड अ मैसेज टू संजय, सेइंग आई विल बी लेट', ['Sanjay']],
  ['page', 'show me the experience page', 'शो मी द एक्सपीरियंस पेज', ['page']],
  ['tushar', 'call Tushar on WhatsApp', 'कॉल तुषार ऑन व्हाट्सऐप', ['Tushar', 'WhatsApp']],
  ['ainsley', 'reply to Ainsley thank you', 'रिप्लाई टू ऐन्सली, थैंक यू', ['Ainsley']],
  ['first-post', 'scroll down and click the first post', 'स्क्रॉल डाउन एंड क्लिक द फ़र्स्ट पोस्ट', []],
  ['chrome-tokyo', 'open Chrome and search for flights to Tokyo', 'ओपन क्रोम एंड सर्च फॉर फ़्लाइट्स टू टोक्यो', ['Chrome', 'Tokyo']],
  ['hello-kartik', 'type hello Kartik how are you', 'टाइप हेलो कार्तिक, हाउ आर यू', ['Kartik']],
  ['shogun', 'play the Shogun trailer on YouTube', 'प्ले द शोगन ट्रेलर ऑन यूट्यूब', ['Shogun', 'YouTube']],
  ['close', 'close this window', 'क्लोज़ दिस विंडो', []],
  ['vscode', 'open Visual Studio Code', 'ओपन विज़ुअल स्टूडियो कोड', ['Visual Studio Code']],
];

/** What the app would pass to setHints for this set: the user's vocabulary + on-screen names + distractors. */
export const ACCENT_HINTS = [
  'Groot', 'Brave', 'Notepad', 'GitHub', 'Warp', 'Discord', 'general chat', 'LinkedIn', 'WhatsApp', 'Chrome',
  'YouTube', 'Visual Studio Code', 'Kartik', 'Purov', 'Sanjay', 'Tushar', 'Ainsley', 'Spotify', 'Slack',
  'Excel', 'Outlook', 'Fireflies', 'File Explorer', 'Settings', 'Microsoft Edge', 'Telegram', 'Zoom',
];

const VOICES = ['rohan', 'priyamvada', 'pratham'];

function resample(x, from, to) {
  const n = Math.floor((x.length * to) / from);
  const out = new Float32Array(n);
  const r = from / to;
  for (let i = 0; i < n; i++) {
    const p = i * r;
    const k = Math.floor(p);
    const f = p - k;
    out[i] = (x[k] ?? 0) * (1 - f) + (x[k + 1] ?? 0) * f;
  }
  return out;
}

if (process.argv[1] && process.argv[1].endsWith('voice-accent-set.mjs')) {
  const sherpa1 = argValue('--sherpa1');
  const voicesDir = argValue('--voices');
  if (!sherpa1 || !voicesDir) {
    console.error('usage: node scripts/voice-accent-set.mjs --sherpa1 <dir> --voices <dir>');
    process.exit(2);
  }
  const sherpa = createRequire(join(sherpa1, 'package.json'))('sherpa-onnx-node');
  mkdirSync(ACCENT_DIR, { recursive: true });
  const out = [];
  let seed = 7;
  const tone = (n) => {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      a[i] = (seed / 4294967296 * 2 - 1) * 0.0015;
    }
    return a;
  };
  for (const v of VOICES) {
    const d = join(voicesDir, `vits-piper-hi_IN-${v}-medium-int8`);
    const tts = new sherpa.OfflineTts({
      model: { vits: { model: join(d, `hi_IN-${v}-medium.onnx`), tokens: join(d, 'tokens.txt'), dataDir: join(d, 'espeak-ng-data') }, numThreads: 2, debug: 0, provider: 'cpu' },
      maxNumSentences: 1,
    });
    for (const [id, text, dev, names] of ACCENT_SENTENCES) {
      const a = tts.generate({ text: dev, sid: 0, speed: 1.0 });
      const s = resample(a.samples, a.sampleRate, 16000);
      // trim TTS silence
      let first = 0;
      let last = s.length;
      while (first < s.length && Math.abs(s[first]) < 0.01) first++;
      while (last > first && Math.abs(s[last - 1]) < 0.01) last--;
      const speech = s.subarray(Math.max(0, first - 160), Math.min(s.length, last + 160));
      const lead = tone(9600);
      const tail = tone(25600);
      const all = new Float32Array(lead.length + speech.length + tail.length);
      all.set(lead, 0);
      all.set(speech, lead.length);
      all.set(tail, lead.length + speech.length);
      const file = join(ACCENT_DIR, `${v}-${id}.wav`);
      writeWav16(file, all, 16000);
      out.push({ id: `${v}-${id}`, file, text, names, speechStartS: 0.6, speechEndS: 0.6 + speech.length / 16000, expect: 'text' });
    }
    console.log(`voice ${v}: ${ACCENT_SENTENCES.length} clips`);
  }
  writeFileSync(join(ACCENT_DIR, 'manifest.json'), JSON.stringify(out, null, 2));
  console.log(`wrote ${out.length} clips to ${ACCENT_DIR}`);
}
