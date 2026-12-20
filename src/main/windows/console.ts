import type { WebContents } from 'electron';
import type { Logger } from '../../shared/types';

/** Forwards a renderer's console warnings/errors and crashes into the log file. */
export function forwardConsole(wc: WebContents, log: Logger, name: string): void {
  wc.on('console-message', (e: unknown, ...legacy: unknown[]) => {
    const ev = e as { level?: string | number; message?: string; lineNumber?: number; sourceId?: string };
    const level = ev.level ?? legacy[0];
    const message = ev.message ?? legacy[1];
    const line = ev.lineNumber ?? legacy[2];
    const source = ev.sourceId ?? legacy[3];
    const isErr = level === 'error' || level === 3;
    const isWarn = level === 'warning' || level === 2;
    if (!isErr && !isWarn) return;
    const where = typeof source === 'string' ? `${source.split(/[\\/]/).pop()}:${line}` : '';
    (isErr ? log.error : log.warn)(`[${name}] ${String(message)} ${where}`);
  });
  wc.on('render-process-gone', (_e, d) => log.error(`[${name}] renderer gone`, d));
  wc.on('preload-error', (_e, path, err) => log.error(`[${name}] preload error ${path}`, err));
}
