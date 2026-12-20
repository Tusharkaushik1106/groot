/**
 * Recipes: action sequences that worked, replayed locally for the same request in the
 * same starting app, with no model call. Element references are stored by
 * (role, name, window process), never by id, and re-resolved against the live screen.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Logger, Snapshot, UiElement } from '../../shared/types';
import type { Line, Target } from './language';
import { quote } from './language';
import type { ElementRefs, RefEntry } from './refs';
import { stripFillers } from './fastpath';

export const RECIPE_CAP = 300;
export const RECIPE_VERSION = 1;

export interface ElDesc {
  role: string;
  name: string;
  proc: string;
}

export interface RecipeRound {
  /** Window to wait for before this round's snapshot (from `check TITLE`). */
  waitTitle?: string;
  /** Action lines with element targets written as $0, $1 ... */
  lines: string[];
  slots: ElDesc[];
}

export interface Recipe {
  v: number;
  key: string;
  request: string;
  proc: string;
  rounds: RecipeRound[];
  reply: string;
  uses: number;
  lastUsed: number;
  created: number;
}

export function normRequest(s: string): string {
  return stripFillers(s)
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function recipeKey(request: string, proc: string): string {
  return `${normRequest(request)}|${proc.toLowerCase()}`;
}

/* ----------------------------- line templates ------------------------------- */

function tgt(t: Target, slot: (ref: number) => string): string {
  return t.kind === 'el' ? slot(t.ref) : `@${t.x},${t.y}`;
}

/**
 * Canonical text for an action, with element refs rendered by `slot`. Returns null for
 * lines that must not be stored (coordinates, passwords are filtered by the caller).
 */
export function renderLine(l: Line, slot: (ref: number) => string): string | null {
  switch (l.op) {
    case 'click': {
      if (l.target.kind === 'pt') return null;
      const v = l.count === 2 ? 'dclick' : l.button === 'right' ? 'rclick' : l.button === 'middle' ? 'mclick' : 'click';
      return `${v} ${tgt(l.target, slot)}`;
    }
    case 'type':
      if (l.target?.kind === 'pt') return null;
      return `type ${l.target ? tgt(l.target, slot) + ' ' : ''}${quote(l.text)}${l.then ? ' ' + l.then : ''}`;
    case 'set':
      return `set ${slot(l.ref)} ${quote(l.text)}${l.then ? ' ' + l.then : ''}`;
    case 'key':
      return `key ${l.chords.join(' ')}${l.repeat > 1 ? ` *${l.repeat}` : ''}`;
    case 'scroll':
      if (l.target?.kind === 'pt') return null;
      return `scroll ${l.target ? tgt(l.target, slot) + ' ' : ''}${l.dir} ${l.amount}`;
    case 'drag':
      if (l.from.kind === 'pt' || l.to.kind === 'pt') return null;
      return `drag ${tgt(l.from, slot)} ${tgt(l.to, slot)}`;
    case 'open':
      return `open ${l.target}`;
    case 'focus':
      return `focus ${quote(l.match)}`;
    case 'window':
      return `window ${l.win === 'snapLeft' ? 'left' : l.win === 'snapRight' ? 'right' : l.win}${l.match ? ' ' + quote(l.match) : ''}`;
    case 'wait':
      return l.ms !== undefined ? `wait ${l.ms}ms` : l.title ? `wait ${quote(l.title)}` : 'wait';
    case 'confirm':
      return `confirm ${l.text}`;
    case 'mark':
      if (l.target.kind === 'pt' || l.to?.kind === 'pt') return null;
      return `${l.shape} ${tgt(l.target, slot)}${l.to ? ' ' + tgt(l.to, slot) : ''}${l.label ? ' ' + quote(l.label) : ''}`;
    default:
      return null;
  }
}

export function describe(el: UiElement, procOf: (hwnd: number) => string): ElDesc {
  return { role: el.role, name: el.name, proc: procOf(el.hwnd) };
}

/** Builds a recipe round from executed lines (refs resolved at execution time). Null if not storable. */
export function toRound(lines: Array<{ line: Line; els: Map<number, UiElement> }>, waitTitle: string | undefined, procOf: (hwnd: number) => string): RecipeRound | null {
  const out: RecipeRound = { waitTitle, lines: [], slots: [] };
  for (const { line, els } of lines) {
    let okSlots = true;
    const txt = renderLine(line, (ref) => {
      const el = els.get(ref);
      if (!el) {
        okSlots = false;
        return '?';
      }
      const d = describe(el, procOf);
      let i = out.slots.findIndex((s) => s.role === d.role && s.name === d.name && s.proc === d.proc);
      if (i < 0) {
        out.slots.push(d);
        i = out.slots.length - 1;
      }
      return `$${i}`;
    });
    if (txt === null || !okSlots) return null;
    out.lines.push(txt);
  }
  return out;
}

/** Resolves a round's slots against the live elements: each must match exactly one element. */
export function resolveSlots(round: RecipeRound, entries: RefEntry[], procOf: (hwnd: number) => string): number[] | null {
  const refs: number[] = [];
  for (const s of round.slots) {
    const hits = entries.filter((e) => e.el.role === s.role && e.el.name === s.name && procOf(e.el.hwnd) === s.proc && !/d/.test(e.el.flags));
    if (hits.length !== 1) return null;
    refs.push(hits[0].ref);
  }
  return refs;
}

export function fillRound(round: RecipeRound, refs: number[]): string[] {
  return round.lines.map((l) => l.replace(/\$(\d+)/g, (_, i) => String(refs[Number(i)])));
}

/* ----------------------------- store ---------------------------------------- */

export class RecipeStore {
  private map = new Map<string, Recipe>();
  private loaded: Promise<void>;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private file: string | null, private log?: Logger) {
    this.loaded = this.load();
  }

  private async load(): Promise<void> {
    if (!this.file) return;
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as { v?: number; recipes?: Recipe[] };
      if (raw.v !== RECIPE_VERSION || !Array.isArray(raw.recipes)) return;
      for (const r of raw.recipes) if (r && r.key && Array.isArray(r.rounds)) this.map.set(r.key, r);
    } catch {
      /* no file yet */
    }
  }

  ready(): Promise<void> {
    return this.loaded;
  }

  get(request: string, proc: string): Recipe | null {
    return this.map.get(recipeKey(request, proc)) ?? null;
  }

  put(r: Omit<Recipe, 'v' | 'key' | 'uses' | 'lastUsed' | 'created'>): Recipe {
    const key = recipeKey(r.request, r.proc);
    const prev = this.map.get(key);
    const now = Date.now();
    const rec: Recipe = { v: RECIPE_VERSION, key, uses: prev?.uses ?? 0, lastUsed: now, created: prev?.created ?? now, ...r };
    this.map.delete(key);
    this.map.set(key, rec);
    while (this.map.size > RECIPE_CAP) {
      // Evict the least recently used.
      let lru: Recipe | null = null;
      for (const x of this.map.values()) if (!lru || x.lastUsed < lru.lastUsed) lru = x;
      if (!lru) break;
      this.map.delete(lru.key);
    }
    this.scheduleSave();
    return rec;
  }

  touch(r: Recipe): void {
    r.uses++;
    r.lastUsed = Date.now();
    this.scheduleSave();
  }

  drop(key: string): void {
    if (this.map.delete(key)) this.scheduleSave();
  }

  clear(): Promise<void> {
    this.map.clear();
    return this.save();
  }

  get size(): number {
    return this.map.size;
  }

  private scheduleSave(): void {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, 500);
    (this.saveTimer as { unref?: () => void }).unref?.();
  }

  async save(): Promise<void> {
    if (!this.file) return;
    try {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(this.file, JSON.stringify({ v: RECIPE_VERSION, recipes: [...this.map.values()] }), 'utf8');
    } catch (err) {
      this.log?.warn('recipes: save failed', String(err));
    }
  }
}

/** Foreground process of a snapshot, ignoring Groot's own windows. */
export function startProc(snap: Snapshot | null, isOwnHwnd: (h: number) => boolean): string {
  if (!snap) return '';
  const fg = snap.foreground && !isOwnHwnd(snap.foreground.hwnd) ? snap.foreground : snap.windows.find((w) => !isOwnHwnd(w.hwnd) && !w.minimized) ?? null;
  return fg?.process ?? '';
}
