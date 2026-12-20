// Latency simulation for the agent loop against fakes with realistic timings.
// Usage: node scripts/agent-sim.mjs
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = mkdtempSync(join(tmpdir(), 'groot-agent-sim-'));
try {
  const file = join(out, 'sim.mjs');
  await build({
    entryPoints: [join(root, 'src', 'main', 'agent', 'testing', 'sim.ts')],
    outfile: file,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'warning',
  });
  const { runSim, runResetSweep } = await import(pathToFileURL(file).href);
  // node scripts/agent-sim.mjs reset   -> context-reset policy sweep only
  console.log(process.argv[2] === 'reset' ? await runResetSweep() : await runSim());
} finally {
  rmSync(out, { recursive: true, force: true });
}
