// Offscreen mock-screenshot renderer for the QA sandbox (System.Drawing in a long-lived PowerShell,
// no window, no screen capture). Images are content-addressed and cached in qa/.cache/img, so a
// rerun produces byte-identical images (and the reply cache keeps hitting).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE = join(HERE, '..', '.cache', 'img');

export class Renderer {
  constructor() {
    this.proc = null;
    this.queue = [];
    this.buf = '';
    this.ready = null;
    this.stats = { renders: 0, hits: 0, ms: 0 };
  }

  start() {
    if (this.ready) return this.ready;
    mkdirSync(CACHE, { recursive: true });
    this.proc = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'render-server.ps1')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.ready = new Promise((res, rej) => {
      this.onReady = res;
      this.proc.on('error', rej);
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line === 'ready') {
          this.onReady?.();
          continue;
        }
        const job = this.queue.shift();
        if (!job) continue;
        if (line.startsWith('ok ')) job.res();
        else job.rej(new Error(line));
      }
    });
    this.proc.stderr.on('data', () => {});
    this.proc.unref?.();
    return this.ready;
  }

  /** Renders (or reuses) an image for a job; returns base64. */
  async render(job) {
    const key = createHash('sha256').update(JSON.stringify(job)).digest('hex').slice(0, 24);
    const out = join(CACHE, `${key}.jpg`);
    if (existsSync(out)) {
      this.stats.hits++;
      return { base64: readFileSync(out).toString('base64'), ms: 0 };
    }
    const t0 = Date.now();
    await this.start();
    await new Promise((res, rej) => {
      this.queue.push({ res, rej });
      this.proc.stdin.write(JSON.stringify({ ...job, out }) + '\n');
    });
    const ms = Date.now() - t0;
    this.stats.renders++;
    this.stats.ms += ms;
    return { base64: readFileSync(out).toString('base64'), ms };
  }

  dispose() {
    try {
      this.proc?.stdin.end();
      this.proc?.kill();
    } catch {
      /* ignore */
    }
    this.proc = null;
    this.ready = null;
  }
}

// 1x1 grey JPEG, for the tiny change-detection thumbnails (never sent to the model).
export const TINY_JPEG =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
