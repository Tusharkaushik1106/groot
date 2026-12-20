// Runs the agent unit tests: bundles src/main/agent/**/*.test.ts with esbuild into a temp
// dir and runs them with node --test. Usage: node scripts/agent-test.mjs [filter]
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const agentDir = join(root, 'src', 'main', 'agent');
const filter = process.argv[2] ?? '';

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const tests = walk(agentDir).filter((f) => f.endsWith('.test.ts') && basename(f).includes(filter));
if (!tests.length) {
  console.error('no tests found');
  process.exit(1);
}
const out = mkdtempSync(join(tmpdir(), 'groot-agent-test-'));
try {
  await build({
    entryPoints: tests,
    outdir: out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outExtension: { '.js': '.mjs' },
    sourcemap: 'inline',
    logLevel: 'warning',
    external: ['electron'],
  });
  const files = walk(out).filter((f) => f.endsWith('.mjs'));
  const r = spawnSync(process.execPath, ['--enable-source-maps', '--test', '--test-reporter=spec', ...files], { stdio: 'inherit' });
  process.exitCode = r.status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
