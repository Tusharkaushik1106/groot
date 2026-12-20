/**
 * Settings store: JSON in userData, merged over DEFAULT_SETTINGS, validated field by
 * field on load (a bad file or bad field falls back to the default, never throws),
 * written atomically (temp file + rename), with change notifications.
 */
import { readFileSync, renameSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, type Logger, type Settings } from '../shared/types';

export interface SettingsStore {
  get(): Settings;
  /** Merges a patch (validated), saves, notifies. Returns the new settings. */
  set(patch: Partial<Settings>): Settings;
  on(listener: (next: Settings, prev: Settings) => void): () => void;
  readonly file: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], d: T): T =>
  typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : d;
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
const str = (v: unknown, d: string, max = 4000): string => (typeof v === 'string' ? v.slice(0, max) : d);

/** User vocabulary: short strings, trimmed, whitespace-collapsed, de-duplicated (case-insensitive), at most 200 of up to 40 chars. */
export function cleanVocabulary(list: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of list) {
    if (typeof v !== 'string') continue;
    const w = v.replace(/\s+/g, ' ').trim().slice(0, 40).trim();
    const key = w.toLowerCase();
    if (!w || seen.has(key)) continue;
    seen.add(key);
    out.push(w);
    if (out.length >= 200) break;
  }
  return out;
}

/** Validates an arbitrary value into a complete Settings object. Unknown keys are dropped. */
export function validateSettings(raw: unknown, base: Settings = DEFAULT_SETTINGS): Settings {
  const r = isObj(raw) ? raw : {};
  const models: Settings['models'] = {};
  const rm = isObj(r.models) ? r.models : base.models;
  for (const id of ['claude', 'codex'] as const) {
    const m = (rm as Record<string, unknown>)[id];
    if (typeof m === 'string' && m.trim()) models[id] = m.trim().slice(0, 200);
  }
  const hk = isObj(r.hotkeys) ? r.hotkeys : {};
  let pos: Settings['panelPosition'] = base.panelPosition;
  if (r.panelPosition === null) pos = null;
  else if (isObj(r.panelPosition) && Number.isFinite(r.panelPosition.x) && Number.isFinite(r.panelPosition.y))
    pos = { x: Math.round(r.panelPosition.x as number), y: Math.round(r.panelPosition.y as number) };
  return {
    backend: oneOf(r.backend, ['claude', 'codex'] as const, base.backend),
    tier: oneOf(r.tier, ['fastest', 'balanced', 'smartest'] as const, base.tier),
    models,
    review: oneOf(r.review, ['always', 'risky', 'never'] as const, base.review),
    actionPace: oneOf(r.actionPace, ['careful', 'normal', 'instant'] as const, base.actionPace),
    vision: oneOf(r.vision, ['auto', 'always'] as const, base.vision),
    voiceEnabled: bool(r.voiceEnabled, base.voiceEnabled),
    autoListen: bool(r.autoListen, base.autoListen),
    speakReplies: false, // Groot never talks back; a stored `true` from older versions reads as off

    language: str(r.language, base.language, 40).trim() || 'auto',
    customInstructions: str(r.customInstructions, base.customInstructions),
    hotkeys: {
      toggle: str(hk.toggle, base.hotkeys.toggle, 80).trim() || DEFAULT_SETTINGS.hotkeys.toggle,
      pushToTalk: str(hk.pushToTalk, base.hotkeys.pushToTalk, 80).trim(),
    },
    speculate: bool(r.speculate, base.speculate),
    eager: bool(r.eager, base.eager),
    recipes: bool(r.recipes, base.recipes),
    captions: oneOf(r.captions, ['minimal', 'full'] as const, base.captions),
    pauseOnUserInput: bool(r.pauseOnUserInput, base.pauseOnUserInput),
    showActions: bool(r.showActions, base.showActions),
    vocabulary: Array.isArray(r.vocabulary) ? cleanVocabulary(r.vocabulary) : base.vocabulary,
    launchAtLogin: bool(r.launchAtLogin, base.launchAtLogin),
    panelPosition: pos,
    onboarded: bool(r.onboarded, base.onboarded),
  };
}

export function createSettingsStore(dir: string, log?: Logger): SettingsStore {
  const file = join(dir, 'settings.json');
  let current: Settings;
  try {
    current = validateSettings(JSON.parse(readFileSync(file, 'utf8')));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') log?.warn('settings file unreadable, using defaults', String(err));
    current = validateSettings({});
  }
  const listeners = new Set<(n: Settings, p: Settings) => void>();

  function save(s: Settings): void {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8');
      // rename can fail transiently on Windows if a scanner holds the target; retry briefly.
      for (let i = 0; ; i++) {
        try {
          renameSync(tmp, file);
          break;
        } catch (e) {
          if (i >= 4) throw e;
          const until = Date.now() + 15;
          while (Date.now() < until) {
            /* brief spin: settings writes are rare and tiny */
          }
        }
      }
    } catch (err) {
      log?.error('settings save failed', String(err));
      rmSync(tmp, { force: true });
    }
  }

  return {
    file,
    get: () => current,
    set(patch) {
      const prev = current;
      const merged = {
        ...prev,
        ...patch,
        hotkeys: { ...prev.hotkeys, ...(patch.hotkeys ?? {}) },
        models: patch.models ? { ...patch.models } : prev.models,
      };
      current = validateSettings(merged, prev);
      save(current);
      for (const l of listeners) {
        try {
          l(current, prev);
        } catch (err) {
          log?.error('settings listener failed', err);
        }
      }
      return current;
    },
    on(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}
