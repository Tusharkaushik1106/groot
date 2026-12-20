import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../../shared/types';

export interface RootLogger extends Logger {
  child(scope: string): Logger;
  readonly file: string;
  close(): Promise<void>;
}

const MAX_BYTES = 5 * 1024 * 1024;

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

function stamp(d = new Date()): string {
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

function fmt(data: unknown): string {
  if (data === undefined) return '';
  if (data instanceof Error) return ` ${data.message}${data.stack ? `\n${data.stack}` : ''}`;
  try {
    const s = typeof data === 'string' ? data : JSON.stringify(data, (_k, v) => (v instanceof Error ? { message: v.message, stack: v.stack } : v));
    return ' ' + (s.length > 4000 ? s.slice(0, 4000) + '…' : s);
  } catch {
    return ' ' + String(data);
  }
}

/** File logger: <dir>/groot.log with ms timestamps, rotated to groot.old.log above 5 MB at start. */
export function createLogger(dir: string, opts: { console: boolean }): RootLogger {
  const file = join(dir, 'groot.log');
  let stream: WriteStream | null = null;
  try {
    mkdirSync(dir, { recursive: true });
    if (existsSync(file) && statSync(file).size > MAX_BYTES) {
      const old = join(dir, 'groot.old.log');
      rmSync(old, { force: true });
      renameSync(file, old);
    }
    stream = createWriteStream(file, { flags: 'a' });
    stream.on('error', () => {
      stream = null;
    });
  } catch {
    stream = null;
  }

  function write(level: string, scope: string, msg: string, data?: unknown): void {
    const line = `${stamp()} ${level.padEnd(5)} [${scope}] ${msg}${fmt(data)}`;
    stream?.write(line + '\n');
    if (opts.console) {
      const out = level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.log;
      out(line);
    }
  }

  function make(scope: string): Logger {
    return {
      debug: (m, d) => write('DEBUG', scope, m, d),
      info: (m, d) => write('INFO', scope, m, d),
      warn: (m, d) => write('WARN', scope, m, d),
      error: (m, d) => write('ERROR', scope, m, d),
    };
  }

  const root = make('main');
  return {
    ...root,
    file,
    child: make,
    close: () =>
      new Promise<void>((resolve) => {
        if (!stream) return resolve();
        stream.end(() => resolve());
      }),
  };
}
