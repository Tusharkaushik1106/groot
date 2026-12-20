// Groot build: bundles TypeScript with esbuild and copies static renderer assets.
//
// Conventions (add files, not config):
//   src/main/index.ts                 -> dist/main.js            (Electron main process)
//   src/main/**/*.worker.ts           -> dist/workers/<name>.js  (worker_threads / utilityProcess entries)
//   src/preload/<name>.ts             -> dist/preload/<name>.js
//   src/renderer/<win>/index.ts       -> dist/renderer/<win>/index.js
//   src/renderer/<win>/*.{html,css,svg,png,woff2,json} are copied next to it
//   src/renderer/<win>/*.worklet.ts   -> dist/renderer/<win>/<name>.worklet.js
//   assets/**                          -> dist/assets/**
// Everything listed under "dependencies" in package.json stays external and is
// loaded from node_modules at runtime (required for native addons).
import { build, context } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const src = join(root, 'src');
const dist = join(root, 'dist');
const watch = process.argv.includes('--watch');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const external = ['electron', ...Object.keys(pkg.dependencies ?? {})];

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const common = { bundle: true, sourcemap: true, logLevel: 'info', target: 'es2022', legalComments: 'none' };
const configs = [];

// Main process
configs.push({
  ...common,
  entryPoints: [join(src, 'main', 'index.ts')],
  outfile: join(dist, 'main.js'),
  platform: 'node',
  format: 'cjs',
  external,
});

// Workers
for (const f of walk(join(src, 'main')).filter((f) => f.endsWith('.worker.ts'))) {
  configs.push({
    ...common,
    entryPoints: [f],
    outfile: join(dist, 'workers', basename(f).replace(/\.ts$/, '.js')),
    platform: 'node',
    format: 'cjs',
    external,
  });
}

// Preloads (sandboxed preloads must be CommonJS and may only require 'electron')
for (const f of walk(join(src, 'preload')).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))) {
  configs.push({
    ...common,
    entryPoints: [f],
    outfile: join(dist, 'preload', basename(f).replace(/\.ts$/, '.js')),
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  });
}

// Renderers
const rendererRoot = join(src, 'renderer');
const windows = existsSync(rendererRoot)
  ? readdirSync(rendererRoot).filter((d) => statSync(join(rendererRoot, d)).isDirectory())
  : [];
for (const win of windows) {
  const dir = join(rendererRoot, win);
  const entry = join(dir, 'index.ts');
  if (existsSync(entry)) {
    configs.push({
      ...common,
      entryPoints: [entry],
      outfile: join(dist, 'renderer', win, 'index.js'),
      platform: 'browser',
      format: 'iife',
    });
  }
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.worklet.ts'))) {
    configs.push({
      ...common,
      entryPoints: [join(dir, f)],
      outfile: join(dist, 'renderer', win, f.replace(/\.ts$/, '.js')),
      platform: 'browser',
      format: 'iife',
    });
  }
}

function copyStatic() {
  const staticExt = /\.(html|css|svg|png|ico|woff2|json|wav|mp3)$/i;
  for (const f of walk(rendererRoot).filter((f) => staticExt.test(f))) {
    const to = join(dist, 'renderer', relative(rendererRoot, f));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(f, to);
  }
  if (existsSync(join(root, 'assets'))) cpSync(join(root, 'assets'), join(dist, 'assets'), { recursive: true });
}

if (watch) {
  const ctxs = await Promise.all(configs.map((c) => context(c)));
  await Promise.all(ctxs.map((c) => c.watch()));
  copyStatic();
  console.log('watching...');
} else {
  await Promise.all(configs.map((c) => build(c)));
  copyStatic();
  console.log(`built ${configs.length} bundles -> dist/`);
}
