// Real end-to-end runs of the agent with the real helper and Claude backend.
// Usage:
//   node scripts/agent-e2e.mjs probe                 list windows / foreground (no model, no input)
//   node scripts/agent-e2e.mjs scenario              scratch-file Notepad scenario (see runScenario)
//   node scripts/agent-e2e.mjs run "request" ...     run requests through createAgent (fastest tier)
// Benign tasks only, in windows you opened yourself. Each model turn spends subscription quota.
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [mode = 'probe', ...requests] = process.argv.slice(2);
const verbose = process.env.GROOT_E2E_VERBOSE === '1';
const out = mkdtempSync(join(tmpdir(), 'groot-agent-e2e-'));
try {
  const file = join(out, 'e2e.mjs');
  await build({ entryPoints: [join(root, 'src', 'main', 'agent', 'testing', 'e2e.ts')], outfile: file, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning', external: ['electron'] });
  const m = await import(pathToFileURL(file).href);
  if (mode === 'probe') {
    const { helper, snap } = await m.probe(root);
    console.log('foreground:', snap.foreground && `${snap.foreground.title} (${snap.foreground.process})`);
    for (const w of snap.windows) console.log(`  ${w.minimized ? '[min] ' : ''}${w.title} (${w.process}, pid ${w.pid})`);
    console.log(`elements=${snap.elements.length} complete=${snap.treeComplete} timings=${JSON.stringify(snap.timings)} hash=${snap.frameHash}`);
    await helper.dispose();
  } else if (mode === 'scenario') {
    const scratch = process.env.GROOT_E2E_SCRATCH ?? mkdtempSync(join(tmpdir(), 'groot-e2e-scratch-'));
    const file = join(scratch, 'groot-e2e.txt');
    writeFileSync(file, '');
    const dataDir = process.env.GROOT_E2E_DATA ?? mkdtempSync(join(tmpdir(), 'groot-e2e-data-'));
    const steps = JSON.parse(process.env.GROOT_E2E_STEPS ?? 'null') ?? [
      { req: 'type hello from groot' },
      { req: 'open the File menu' },
      { req: 'press escape' },
      { req: 'in Notepad, open the File menu and choose Save As, then cancel' },
      { req: 'in Notepad, open the File menu and choose Save As, then cancel' },
      { req: 'what apps are open?' },
      { req: 'what does this note say?', specMs: 500 },
    ];
    const lines = await m.runScenario(root, file, steps, dataDir, verbose);
    console.log(lines.join('\n'));
  } else {
    const dataDir = process.env.GROOT_E2E_DATA ?? mkdtempSync(join(tmpdir(), 'groot-e2e-data-'));
    const lines = await m.runE2E({ root, mode, requests, userDataDir: dataDir, verbose, settings: process.env.GROOT_E2E_VISION ? { vision: process.env.GROOT_E2E_VISION } : undefined });
    console.log(lines.join('\n'));
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
