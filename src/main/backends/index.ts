// Model backends: persistent, streaming chat sessions over the locally installed CLIs.
import type { CreateBackend } from '../../shared/types';
import { ClaudeBackend } from './claude';
import { CodexBackend } from './codex';

export const createBackend: CreateBackend = (id, opts) => {
  switch (id) {
    case 'claude':
      return new ClaudeBackend(opts);
    case 'codex':
      return new CodexBackend(opts);
    default:
      throw new Error(`Unknown backend: ${String(id)}`);
  }
};

export { ClaudeBackend } from './claude';
export { CodexBackend } from './codex';
