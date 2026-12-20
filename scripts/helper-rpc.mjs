// Minimal JSON-lines client for build/groot-helper.exe, shared by the helper-* scripts (no Electron).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const exePath = join(root, 'build', 'groot-helper.exe');

export function startHelper({ verbose = false, args = [] } = {}) {
  if (!existsSync(exePath)) throw new Error(`missing ${exePath}; run npm run build:helper`);
  const t0 = performance.now();
  const proc = spawn(exePath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map();
  const events = [];
  const listeners = new Set();
  let nextId = 1;
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        console.error('NON-JSON STDOUT LINE:', line.slice(0, 200));
        continue;
      }
      if (msg.event) {
        events.push(msg);
        for (const l of listeners) l(msg);
        continue;
      }
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else {
        const e = new Error(msg.error);
        e.code = msg.code;
        p.reject(e);
      }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => {
    if (verbose) process.stderr.write(d.replace(/^/gm, '  [stderr] '));
  });
  const exited = new Promise((res) => proc.on('exit', (code) => res(code)));
  function call(op, params = {}, timeoutMs = 15000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${op} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify({ id, op, ...params }) + '\n');
    });
  }
  async function close() {
    proc.stdin.end();
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 3000))]);
    if (code === 'timeout') proc.kill();
    return code;
  }
  return { proc, call, close, events, exited, startedAt: t0, onEvent: (l) => (listeners.add(l), () => listeners.delete(l)) };
}

export const ms = (n) => `${Math.round(n * 10) / 10} ms`;
export const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};
