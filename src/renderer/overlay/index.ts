/**
 * Overlay renderer: draws Groot's pointer, click ripples, element highlights and
 * persistent annotations on a full-display canvas.
 *
 * The canvas backing store is exactly the display's physical pixel size, so incoming
 * physical virtual-screen coordinates map with a plain offset (no scaling): local =
 * phys - display.phys.origin. Sizes (line widths, fonts) are multiplied by the display
 * scale so they look the same at any DPI. Drawing runs on requestAnimationFrame only
 * while something animates; nothing here is ever awaited by the agent.
 */
import type { OverlayApi } from '../../preload/overlay';
import type { OverlayCmd, Rect, Shape } from '../../shared/types';
import type { OverlayGeometry } from '../../main/windows/channels';

const groot = (window as unknown as { groot: OverlayApi }).groot;
const canvas = document.getElementById('c') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;

const ACCENT = '#34E0B5';
const ACCENT_INK = '#06231B';
const DARK = 'rgba(16, 18, 19, 0.88)';
const SHADOW = 'rgba(0, 0, 0, 0.45)';
const LABEL_BG = 'rgba(29, 33, 34, 0.94)';
const LABEL_TEXT = '#F2EFE7';
const FONT = '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';

let g: OverlayGeometry = {
  phys: { x: 0, y: 0, w: Math.round(innerWidth * devicePixelRatio), h: Math.round(innerHeight * devicePixelRatio) },
  scale: devicePixelRatio || 1,
};
let k = g.scale;

interface PointerState {
  visible: boolean;
  x: number;
  y: number;
  fx: number;
  fy: number;
  tx: number;
  ty: number;
  t0: number;
  dur: number;
  shownAt: number;
}
const pointer: PointerState = { visible: false, x: 0, y: 0, fx: 0, fy: 0, tx: 0, ty: 0, t0: 0, dur: 0, shownAt: 0 };
let ripples: { x: number; y: number; t0: number }[] = [];
let highlights: { rect: Rect; label?: string; t0: number; ttl: number }[] = [];
const annotations = new Map<string, Shape[]>();
/**
 * Hard limit on how long an annotation can stay, enforced here so a missed `clear`
 * can never leave a box on screen. A plain timer (not rAF) does the expiry, because
 * rAF does not run while the window is hidden.
 */
const ANNOTATION_MAX_MS = 8000;
const annotationTimers = new Map<string, number>();

const RIPPLE_MS = 520;
const APPEAR_MS = 140;

function resize(): void {
  const w = Math.max(1, Math.round(g.phys.w));
  const h = Math.max(1, Math.round(g.phys.h));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  k = g.scale || 1;
}
resize();

const lx = (x: number) => x - g.phys.x;
const ly = (y: number) => y - g.phys.y;
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/* ------------------------------------------------------------------ commands */
function handle(cmd: OverlayCmd): void {
  const now = performance.now();
  switch (cmd.t) {
    case 'pointer': {
      if (!pointer.visible) {
        pointer.visible = true;
        pointer.shownAt = now;
        pointer.x = pointer.fx = pointer.tx = cmd.x;
        pointer.y = pointer.fy = pointer.ty = cmd.y;
        pointer.dur = 0;
        break;
      }
      updatePointer(now);
      pointer.fx = pointer.x;
      pointer.fy = pointer.y;
      pointer.tx = cmd.x;
      pointer.ty = cmd.y;
      pointer.t0 = now;
      pointer.dur = Math.max(0, cmd.ms);
      if (pointer.dur === 0) {
        pointer.x = cmd.x;
        pointer.y = cmd.y;
      }
      break;
    }
    case 'pointerVisible':
      if (cmd.visible && !pointer.visible) pointer.shownAt = now;
      pointer.visible = cmd.visible;
      break;
    case 'click':
      ripples.push({ x: cmd.x, y: cmd.y, t0: now });
      break;
    case 'highlight':
      highlights.push({ rect: cmd.rect, label: cmd.label, t0: now, ttl: Math.max(150, cmd.ttlMs) });
      break;
    case 'annotate': {
      clearTimeout(annotationTimers.get(cmd.id));
      annotationTimers.delete(cmd.id);
      if (cmd.shapes.length) {
        annotations.set(cmd.id, cmd.shapes);
        const id = cmd.id;
        annotationTimers.set(
          id,
          window.setTimeout(() => {
            annotationTimers.delete(id);
            annotations.delete(id);
            repaintNow();
          }, ANNOTATION_MAX_MS),
        );
      } else {
        annotations.delete(cmd.id);
      }
      break;
    }
    case 'clear':
      if (cmd.what === 'all' || cmd.what === 'transient') {
        ripples = [];
        highlights = [];
      }
      if (cmd.what === 'all' || cmd.what === 'annotations') {
        annotations.clear();
        annotationTimers.forEach((t) => clearTimeout(t));
        annotationTimers.clear();
      }
      // Paint the empty canvas right away, even if the window is hidden (no rAF there),
      // so an old frame can never reappear when the window is shown again.
      repaintNow();
      return;
  }
  kick();
}

function repaintNow(): void {
  if (raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
  frame(performance.now());
}

function updatePointer(now: number): void {
  if (pointer.dur <= 0) {
    pointer.x = pointer.tx;
    pointer.y = pointer.ty;
    return;
  }
  const t = Math.min(1, (now - pointer.t0) / pointer.dur);
  const e = ease(t);
  pointer.x = pointer.fx + (pointer.tx - pointer.fx) * e;
  pointer.y = pointer.fy + (pointer.ty - pointer.fy) * e;
  if (t >= 1) pointer.dur = 0;
}

/* ------------------------------------------------------------------ drawing primitives */
function outlined(path: Path2D, width: number, color = ACCENT): void {
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.shadowColor = SHADOW;
  ctx.shadowBlur = 6 * k;
  ctx.strokeStyle = DARK;
  ctx.lineWidth = width + 3.5 * k;
  ctx.stroke(path);
  ctx.shadowBlur = 0;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke(path);
}

/** A readable label: dark pill with an accent hairline. (x, y) = top-left; clamped on screen. */
function pill(text: string, x: number, y: number, opts: { tag?: boolean; anchor?: 'left' | 'center' } = {}): { w: number; h: number } {
  ctx.font = `600 ${13 * k}px ${FONT}`;
  const padX = 9 * k;
  const h = 26 * k;
  const w = Math.min(ctx.measureText(text).width + padX * 2, canvas.width - 8 * k);
  if (opts.anchor === 'center') x -= w / 2;
  x = Math.max(4 * k, Math.min(canvas.width - w - 4 * k, x));
  y = Math.max(4 * k, Math.min(canvas.height - h - 4 * k, y));
  ctx.shadowColor = SHADOW;
  ctx.shadowBlur = 8 * k;
  ctx.fillStyle = opts.tag ? ACCENT : LABEL_BG;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, opts.tag ? 5 * k : h / 2);
  ctx.fill();
  ctx.shadowBlur = 0;
  if (!opts.tag) {
    ctx.strokeStyle = 'rgba(52, 224, 181, 0.85)';
    ctx.lineWidth = Math.max(1, k);
    ctx.stroke();
  }
  ctx.fillStyle = opts.tag ? ACCENT_INK : LABEL_TEXT;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + padX, y + h / 2 + 0.5 * k, w - padX * 2);
  return { w, h };
}

/* ------------------------------------------------------------------ scene parts */
function drawShape(s: Shape): void {
  switch (s.kind) {
    case 'box': {
      const x = lx(s.rect.x);
      const y = ly(s.rect.y);
      const p = new Path2D();
      p.roundRect(x, y, s.rect.w, s.rect.h, 6 * k);
      outlined(p, 3 * k);
      if (s.label) {
        const above = y - 32 * k >= 0;
        pill(s.label, x, above ? y - 32 * k : y + s.rect.h + 6 * k);
      }
      break;
    }
    case 'circle': {
      const cx = lx(s.center.x);
      const cy = ly(s.center.y);
      const p = new Path2D();
      p.arc(cx, cy, Math.max(2, s.radius), 0, Math.PI * 2);
      outlined(p, 3 * k);
      if (s.label) pill(s.label, cx + s.radius + 10 * k, cy - 13 * k);
      break;
    }
    case 'arrow': {
      const fx = lx(s.from.x);
      const fy = ly(s.from.y);
      const tx = lx(s.to.x);
      const ty = ly(s.to.y);
      const ang = Math.atan2(ty - fy, tx - fx);
      const head = 16 * k;
      // stop the shaft short of the tip so the head stays sharp
      const sx = tx - Math.cos(ang) * head * 0.6;
      const sy = ty - Math.sin(ang) * head * 0.6;
      const shaft = new Path2D();
      shaft.moveTo(fx, fy);
      shaft.lineTo(sx, sy);
      outlined(shaft, 3 * k);
      const tip = new Path2D();
      tip.moveTo(tx, ty);
      tip.lineTo(tx - Math.cos(ang - 0.45) * head, ty - Math.sin(ang - 0.45) * head);
      tip.lineTo(tx - Math.cos(ang + 0.45) * head, ty - Math.sin(ang + 0.45) * head);
      tip.closePath();
      ctx.lineJoin = 'round';
      ctx.shadowColor = SHADOW;
      ctx.shadowBlur = 6 * k;
      ctx.strokeStyle = DARK;
      ctx.lineWidth = 3.5 * k;
      ctx.stroke(tip);
      ctx.shadowBlur = 0;
      ctx.fillStyle = ACCENT;
      ctx.fill(tip);
      if (s.label) {
        // Put the label behind the tail, away from what the arrow points at.
        ctx.font = `600 ${13 * k}px ${FONT}`;
        const w = ctx.measureText(s.label).width + 18 * k;
        const cx = fx - Math.cos(ang) * (w / 2 + 10 * k);
        const cy = fy - Math.sin(ang) * (13 * k + 10 * k);
        pill(s.label, cx, cy - 13 * k, { anchor: 'center' });
      }
      break;
    }
    case 'label':
      pill(s.text, lx(s.at.x), ly(s.at.y));
      break;
  }
}

function drawHighlight(h: { rect: Rect; label?: string; t0: number; ttl: number }, now: number): void {
  const age = now - h.t0;
  const a = Math.min(1, age / 100) * Math.min(1, (h.ttl - age) / 220);
  if (a <= 0) return;
  ctx.globalAlpha = a;
  const pad = 3 * k;
  const x = lx(h.rect.x) - pad;
  const y = ly(h.rect.y) - pad;
  const w = h.rect.w + pad * 2;
  const hh = h.rect.h + pad * 2;
  ctx.fillStyle = 'rgba(52, 224, 181, 0.10)';
  ctx.fillRect(x, y, w, hh);
  // corner brackets: reads as "this element", distinct from an annotation box
  const c = Math.min(14 * k, w / 3, hh / 3);
  const p = new Path2D();
  p.moveTo(x, y + c);
  p.lineTo(x, y);
  p.lineTo(x + c, y);
  p.moveTo(x + w - c, y);
  p.lineTo(x + w, y);
  p.lineTo(x + w, y + c);
  p.moveTo(x + w, y + hh - c);
  p.lineTo(x + w, y + hh);
  p.lineTo(x + w - c, y + hh);
  p.moveTo(x + c, y + hh);
  p.lineTo(x, y + hh);
  p.lineTo(x, y + hh - c);
  outlined(p, 3 * k);
  const thin = new Path2D();
  thin.rect(x, y, w, hh);
  ctx.strokeStyle = 'rgba(52, 224, 181, 0.55)';
  ctx.lineWidth = Math.max(1, k);
  ctx.stroke(thin);
  if (h.label) pill(h.label, x, y - 30 * k >= 0 ? y - 30 * k : y + hh + 4 * k, { tag: true });
  ctx.globalAlpha = 1;
}

function drawRipple(r: { x: number; y: number; t0: number }, now: number): void {
  const x = lx(r.x);
  const y = ly(r.y);
  for (const delay of [0, 110]) {
    const t = (now - r.t0 - delay) / RIPPLE_MS;
    if (t < 0 || t > 1) continue;
    const e = 1 - Math.pow(1 - t, 3);
    const p = new Path2D();
    p.arc(x, y, (5 + 26 * e) * k, 0, Math.PI * 2);
    ctx.globalAlpha = 1 - t;
    outlined(p, 2.5 * k);
  }
  const t = (now - r.t0) / 260;
  if (t <= 1) {
    ctx.globalAlpha = 1 - t;
    ctx.fillStyle = ACCENT;
    ctx.beginPath();
    ctx.arc(x, y, 4 * k, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/** Groot's pointer: a notched dart, symmetric about its diagonal, with no tail. Tip = exact target. */
const DART = (() => {
  const p = new Path2D();
  p.moveTo(0, 0);
  p.lineTo(18, 7);
  p.lineTo(9.2, 9.2);
  p.lineTo(7, 18);
  p.closePath();
  return p;
})();

function drawPointer(now: number): void {
  if (!pointer.visible) return;
  const x = lx(pointer.x);
  const y = ly(pointer.y);
  if (x < -40 * k || y < -40 * k || x > canvas.width + 40 * k || y > canvas.height + 40 * k) return;
  const appear = Math.min(1, (now - pointer.shownAt) / APPEAR_MS);
  const s = k * (0.6 + 0.4 * ease(appear));
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);
  ctx.globalAlpha = appear;
  ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
  ctx.shadowBlur = 5 * k;
  ctx.shadowOffsetY = 1.5 * k;
  ctx.fillStyle = ACCENT;
  ctx.fill(DART);
  ctx.shadowColor = 'transparent';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = ACCENT_INK;
  ctx.stroke(DART);
  ctx.restore();
}

/* ------------------------------------------------------------------ loop */
let raf = 0;
let reportedEmpty: boolean | null = null;

function isEmpty(): boolean {
  return !pointer.visible && ripples.length === 0 && highlights.length === 0 && annotations.size === 0;
}

function frame(now: number): void {
  raf = 0;
  updatePointer(now);
  ripples = ripples.filter((r) => now - r.t0 < RIPPLE_MS + 120);
  highlights = highlights.filter((h) => now - h.t0 < h.ttl);

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (const shapes of annotations.values()) for (const s of shapes) drawShape(s);
  for (const h of highlights) drawHighlight(h, now);
  for (const r of ripples) drawRipple(r, now);
  drawPointer(now);

  const animating =
    pointer.dur > 0 ||
    (pointer.visible && now - pointer.shownAt < APPEAR_MS) ||
    ripples.length > 0 ||
    highlights.length > 0;
  if (animating) raf = requestAnimationFrame(frame);

  const empty = isEmpty();
  if (empty !== reportedEmpty) {
    reportedEmpty = empty;
    groot.setEmpty(empty);
  }
}

function kick(): void {
  if (!raf) raf = requestAnimationFrame(frame);
}

groot.onGeometry((geo) => {
  g = geo;
  resize();
  kick();
});
groot.onCmd(handle);
