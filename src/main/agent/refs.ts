/**
 * Element references the model sees, and the image <-> screen coordinate transform.
 *
 * The model never sees helper ids. Groot hands out its own small "refs", stable across
 * snapshots for the same element (same window, role, name and rect), and never reused for
 * a different element within a conversation. A ref only resolves against the latest
 * snapshot that was described to the model; anything else is reported as stale.
 */
import type { Point, Rect, Snapshot, UiElement } from '../../shared/types';

export interface RefEntry {
  ref: number;
  el: UiElement;
  gen: number;
}

export interface RefDiff {
  list: RefEntry[];
  added: RefEntry[];
  changed: RefEntry[];
  removed: number[];
}

const INFO_FLAGS = /[fdcsxp]/g;

export function infoFlags(flags: string): string {
  return (flags.match(INFO_FLAGS) ?? []).join('');
}

function keyOf(e: UiElement): string {
  const r = e.rect;
  return `${e.hwnd}|${e.role}|${e.name}|${r.x},${r.y},${r.w},${r.h}`;
}

export class ElementRefs {
  private next = 1;
  private byKey = new Map<string, number>();
  private cur = new Map<number, RefEntry>();
  private sig = new Map<number, string>();
  gen = -1;

  /** Registers the elements of a new snapshot; returns the list with refs and the diff against the previous one. */
  update(gen: number, elements: UiElement[]): RefDiff {
    const nextByKey = new Map<string, number>();
    const nextCur = new Map<number, RefEntry>();
    const nextSig = new Map<number, string>();
    const list: RefEntry[] = [];
    const added: RefEntry[] = [];
    const changed: RefEntry[] = [];
    for (const el of elements) {
      const k = keyOf(el);
      if (nextByKey.has(k)) continue; // exact duplicate
      let ref = this.byKey.get(k);
      const s = `${el.value ?? ''}|${infoFlags(el.flags)}`;
      const entry: RefEntry = { ref: 0, el, gen };
      if (ref === undefined) {
        ref = this.next++;
        entry.ref = ref;
        added.push(entry);
      } else {
        entry.ref = ref;
        if (this.sig.get(ref) !== s) changed.push(entry);
      }
      nextByKey.set(k, ref);
      nextCur.set(ref, entry);
      nextSig.set(ref, s);
      list.push(entry);
    }
    const removed: number[] = [];
    for (const ref of this.cur.keys()) if (!nextCur.has(ref)) removed.push(ref);
    this.byKey = nextByKey;
    this.cur = nextCur;
    this.sig = nextSig;
    this.gen = gen;
    return { list, added, changed, removed };
  }

  resolve(ref: number): RefEntry | null {
    return this.cur.get(ref) ?? null;
  }

  /** True if the ref was ever handed out in this conversation (so a miss means "stale", not "invented"). */
  issued(ref: number): boolean {
    return ref > 0 && ref < this.next;
  }

  get size(): number {
    return this.cur.size;
  }

  entries(): RefEntry[] {
    return [...this.cur.values()];
  }

  reset(): void {
    this.next = 1;
    this.byKey.clear();
    this.cur.clear();
    this.sig.clear();
    this.gen = -1;
  }
}

/* ----------------------------- coordinates ---------------------------------- */

/** Image pixel space the model reasons in. imagePx * (region.w / width) + region.x = screenPx. */
export interface View {
  region: Rect;
  width: number;
  height: number;
}

export const IMAGE_MAX_EDGE = 1280;
export const IMAGE_QUALITY = 60;
/** Tiny frame grabbed only to get a frameHash for change detection. Never sent to the model. */
export const HASH_IMAGE_MAX_EDGE = 48;
export const HASH_IMAGE_QUALITY = 25;

/** True when the snapshot carries an image worth sending to the model (not just a hash thumbnail). */
export function hasModelImage(s: Snapshot): boolean {
  return !!s.image && Math.max(s.image.width, s.image.height) >= 400;
}

export function viewFor(s: Snapshot): View {
  if (s.image && hasModelImage(s)) return { region: s.image.region, width: s.image.width, height: s.image.height };
  const r = s.screen.rect;
  const k = Math.min(1, IMAGE_MAX_EDGE / Math.max(r.w, r.h, 1));
  return { region: r, width: Math.round(r.w * k), height: Math.round(r.h * k) };
}

export function toScreen(p: Point, v: View): Point {
  return {
    x: Math.round(p.x * (v.region.w / v.width) + v.region.x),
    y: Math.round(p.y * (v.region.h / v.height) + v.region.y),
  };
}

export function toImage(p: Point, v: View): Point {
  return {
    x: Math.round((p.x - v.region.x) * (v.width / v.region.w)),
    y: Math.round((p.y - v.region.y) * (v.height / v.region.h)),
  };
}

export function center(r: Rect): Point {
  return { x: Math.round(r.x + r.w / 2), y: Math.round(r.y + r.h / 2) };
}
