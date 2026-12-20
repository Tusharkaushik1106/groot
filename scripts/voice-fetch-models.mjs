// Pre-downloads Groot's speech models (the same files the app fetches on first prepare()).
//
//   node scripts/voice-fetch-models.mjs [--models-dir DIR] [--model <id>|--all]
//
// Default dir: %APPDATA%\Groot\models (the app's <userData>/models). Resumes partial downloads,
// verifies SHA-256, never re-downloads what is installed.
import { argValue, defaultModelsDir, hasFlag, loadVoiceModule } from './voice-lib.mjs';

const models = await loadVoiceModule('src/main/voice/models.ts', 'models.cjs');
const dir = argValue('--models-dir', defaultModelsDir());
const asr = hasFlag('--all') ? models.ASR_MODELS : [models.asrModelById(argValue('--model', models.DEFAULT_ASR_ID))];
const pkgs = [models.VAD_MODEL, ...asr];
console.log(`models dir: ${dir}`);
for (const p of pkgs) console.log(`  ${p.id.padEnd(24)} ${models.isInstalled(dir, p) ? 'installed' : `missing (${(p.size / 1048576).toFixed(1)} MB download)`}`);
let last = '';
const t0 = Date.now();
await models.ensureModels(dir, pkgs, {
  onProgress: ({ progress, label }) => {
    const line = `${(progress * 100).toFixed(0).padStart(3)}%  ${label}`;
    if (line !== last) process.stdout.write(`\r${line.padEnd(70)}`);
    last = line;
  },
  log: (m) => console.log(`\n${m}`),
});
console.log(`\ndone in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
