/**
 * Onboarding IPC channels and the small data shapes they carry. Pure constants and types (no imports with
 * side effects) so the main process, the sandboxed preload and the renderer can all import this file.
 */
import type { BackendId, Settings } from '../../shared/types';

export const ONB = {
  init: 'onb:init', // invoke () => OnbInit
  status: 'onb:status', // invoke (force?: boolean) => CliStatusMap
  openInstall: 'onb:openInstall', // send (id: BackendId) open the official install page in the browser
  signIn: 'onb:signIn', // invoke (id: BackendId) => { ok: boolean; reason?: string } open a terminal running the CLI's login
  set: 'onb:set', // invoke (patch: OnbPatch) => Settings
  tryIt: 'onb:try', // invoke (text: string) => { ok: boolean; reason?: string }
  finish: 'onb:finish', // send () user pressed Finish
  focused: 'onb:focused', // main -> renderer: window regained focus (re-check the CLIs)
  snapGoto: 'onb:snapGoto', // main -> renderer (dev snapshots): show step n
  snapReady: 'onb:snapReady', // renderer -> main (dev snapshots): step n is painted
} as const;

/** What a stranger's machine can be in, per CLI. Nothing finer (no account details ever leave cliStatus). */
export type CliState = 'missing' | 'signedout' | 'ready';

export interface CliStatus {
  id: BackendId;
  state: CliState;
  /** CLI version string as printed by `--version`, when installed. */
  version?: string;
  /** Short plain-language note when something was odd (timeout, unreadable status). Never account data. */
  note?: string;
}

export type CliStatusMap = Record<BackendId, CliStatus>;

export type OnbPatch = Partial<Pick<Settings, 'backend' | 'review'>>;

export interface OnbInit {
  settings: Settings;
  /** deps.submit was provided: the "Try it" button can send a request. */
  canTry: boolean;
  /** Dev snapshot run: no animations, main drives the steps. */
  snap: boolean;
}
