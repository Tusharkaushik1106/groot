/**
 * Live screen cache: keeps a current tree snapshot ready while the panel is open so
 * submit() never waits on a tree walk in the common case. At submit, one image capture
 * doubles as the change check: if its frame hash matches the cached tree's, the cached
 * tree is reused with the fresh image.
 */
import type { HelperClient, Logger, Snapshot, SnapshotImageOptions, SnapshotTreeOptions } from '../../shared/types';
import { HASH_IMAGE_MAX_EDGE, HASH_IMAGE_QUALITY, IMAGE_MAX_EDGE, IMAGE_QUALITY } from './refs';

export const TREE_OPTS: SnapshotTreeOptions = { scope: 'foreground', maxElements: 150, timeoutMs: 1500 };
export const FULL_IMAGE: SnapshotImageOptions = { maxEdge: IMAGE_MAX_EDGE, quality: IMAGE_QUALITY };
export const HASH_IMAGE: SnapshotImageOptions = { maxEdge: HASH_IMAGE_MAX_EDGE, quality: HASH_IMAGE_QUALITY };
/** A cached snapshot younger than this is reused without any check. */
export const FRESH_MS = 250;
/** The helper keeps the last 3 generations resolvable. */
export const GEN_WINDOW = 2;

export interface SubmitSnap {
  snap: Snapshot;
  reused: boolean;
  ms: number;
}

export class LiveScreen {
  current: Snapshot | null = null;
  currentAt = 0;
  latestGen = -1;
  private inflight: Promise<Snapshot> | null = null;
  private soonTimer: ReturnType<typeof setTimeout> | null = null;
  /** Counters for the latency log. */
  stats = { captures: 0, reused: 0, rechecked: 0 };

  constructor(
    private helper: HelperClient,
    private log?: Logger,
    private onSnapshot?: (s: Snapshot) => void,
  ) {}

  private note(s: Snapshot): Snapshot {
    if (s.gen > this.latestGen) this.latestGen = s.gen;
    this.onSnapshot?.(s);
    return s;
  }

  /** Tree snapshot (with a full image or just a hash thumbnail). Becomes the current snapshot. */
  async capture(image: boolean): Promise<Snapshot> {
    if (this.inflight && !image) return this.inflight;
    const p = this.helper
      .snapshot({ tree: TREE_OPTS, image: image ? FULL_IMAGE : HASH_IMAGE })
      .then((s) => {
        this.stats.captures++;
        this.note(s);
        if (!this.current || s.gen >= this.current.gen) {
          this.current = s;
          this.currentAt = Date.now();
        }
        return s;
      });
    if (!image) {
      this.inflight = p;
      p.finally(() => {
        if (this.inflight === p) this.inflight = null;
      }).catch(() => {});
    }
    return p;
  }

  /** Cheap capture without a tree (window list + optional image). Does not replace the current snapshot. */
  async peek(image: SnapshotImageOptions | false): Promise<Snapshot> {
    return this.note(await this.helper.snapshot({ tree: false, image }));
  }

  /** Background refresh, debounced; errors are swallowed (the next submit will retry). */
  refreshSoon(delayMs = 60): void {
    if (this.soonTimer) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      this.capture(false).catch((e) => this.log?.debug('screen: background capture failed', String(e)));
    }, delayMs);
    (this.soonTimer as { unref?: () => void }).unref?.();
  }

  cancelSoon(): void {
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.soonTimer = null;
  }

  invalidate(): void {
    this.current = null;
    this.currentAt = 0;
  }

  /**
   * The snapshot a request starts from. With `image`, the returned snapshot carries a model-size image.
   * Reuses the cached tree when the screen has not changed since it was taken.
   */
  async forSubmit(image: boolean): Promise<SubmitSnap> {
    const t0 = Date.now();
    if (this.inflight) await this.inflight.catch(() => null);
    const cached = this.current;
    if (cached && Date.now() - this.currentAt < FRESH_MS && (!image || isModelImage(cached)) && this.latestGen - cached.gen <= GEN_WINDOW) {
      this.stats.reused++;
      return { snap: cached, reused: true, ms: Date.now() - t0 };
    }
    if (cached && cached.frameHash) {
      this.stats.rechecked++;
      const check = await this.peek(image ? FULL_IMAGE : HASH_IMAGE);
      const sameFg = (check.foreground?.hwnd ?? 0) === (cached.foreground?.hwnd ?? 0) && (check.foreground?.title ?? '') === (cached.foreground?.title ?? '');
      if (check.frameHash && check.frameHash === cached.frameHash && sameFg && this.latestGen - cached.gen <= GEN_WINDOW) {
        this.stats.reused++;
        const snap: Snapshot = { ...cached, image: image ? check.image : cached.image, windows: check.windows, cursor: check.cursor };
        return { snap, reused: true, ms: Date.now() - t0 };
      }
    }
    const snap = await this.capture(image);
    return { snap, reused: false, ms: Date.now() - t0 };
  }
}

export function isModelImage(s: Snapshot): boolean {
  return !!s.image && Math.max(s.image.width, s.image.height) >= 400;
}
