// Canvas image viewer with pan (one finger / mouse drag), pinch zoom, wheel zoom and tap.
//
// The view is described by `scale`, `tx`, `ty`:
//   screen = image * scale + (tx, ty)
// Everything else (calibration points, GPS dot) is drawn on top in screen space by the
// `onDraw` callback, so markers stay the same size whatever the zoom level.

const TAP_SLOP = 10;    // px a finger may wander and still count as a tap
const TAP_MAX_MS = 500;

export class Viewer {
  constructor(canvas, { onTap, onDraw, onUserMove } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onTap = onTap;
    this.onDraw = onDraw;
    this.onUserMove = onUserMove;

    this.img = null;
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.w = 0;
    this.h = 0;
    this.needsFit = false;

    this.pointers = new Map();
    this.gesture = null;
    this.tap = null;
    this.raf = 0;

    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e, true));
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  // ── public API ──────────────────────────────────────

  setImage(img) {
    this.img = img;
    this.needsFit = true;
    this.fitToView();
  }

  fitToView() {
    if (!this.img || !this.w) return;
    const s = Math.min(this.w / this.img.width, this.h / this.img.height);
    this.scale = s;
    this.tx = (this.w - this.img.width * s) / 2;
    this.ty = (this.h - this.img.height * s) / 2;
    this.needsFit = false;
    this.redraw();
  }

  imageToScreen(x, y) { return [x * this.scale + this.tx, y * this.scale + this.ty]; }
  screenToImage(x, y) { return [(x - this.tx) / this.scale, (y - this.ty) / this.scale]; }

  centerOn(ix, iy) {
    this.tx = this.w / 2 - ix * this.scale;
    this.ty = this.h / 2 - iy * this.scale;
    this.redraw();
  }

  redraw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw(); });
  }

  // ── internals ───────────────────────────────────────

  get minScale() {
    if (!this.img) return 0.01;
    return 0.5 * Math.min(this.w / this.img.width, this.h / this.img.height);
  }
  get maxScale() { return 8; }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return; // hidden
    const dpr = window.devicePixelRatio || 1;
    // keep the image point at the centre of the view where it was
    const [cx, cy] = this.w ? this.screenToImage(this.w / 2, this.h / 2) : [0, 0];
    const hadSize = !!this.w;
    this.w = r.width;
    this.h = r.height;
    this.dpr = dpr;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    if (this.needsFit || !hadSize) this.fitToView();
    else this.centerOn(cx, cy);
    this.redraw();
  }

  draw() {
    const { ctx } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    if (this.img) {
      ctx.save();
      ctx.translate(this.tx, this.ty);
      ctx.scale(this.scale, this.scale);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.img, 0, 0);
      ctx.restore();
    }
    this.onDraw?.(ctx, this);
  }

  local(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  zoomAt(sx, sy, newScale) {
    newScale = Math.min(this.maxScale, Math.max(this.minScale, newScale));
    const [ix, iy] = this.screenToImage(sx, sy);
    this.scale = newScale;
    this.tx = sx - ix * newScale;
    this.ty = sy - iy * newScale;
    this.redraw();
  }

  down(e) {
    this.canvas.setPointerCapture(e.pointerId);
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);

    if (this.pointers.size === 1) {
      this.gesture = { type: 'pan', last: p };
      this.tap = { ...p, t: performance.now() };
    } else if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.gesture = {
        type: 'pinch',
        d0: Math.hypot(b.x - a.x, b.y - a.y) || 1,
        s0: this.scale,
        img: this.screenToImage((a.x + b.x) / 2, (a.y + b.y) / 2),
      };
      this.tap = null;
    }
  }

  move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);

    if (this.tap && Math.hypot(p.x - this.tap.x, p.y - this.tap.y) > TAP_SLOP) this.tap = null;
    if (this.tap) return; // don't nudge the view while it could still be a tap

    const g = this.gesture;
    if (g?.type === 'pan') {
      this.tx += p.x - g.last.x;
      this.ty += p.y - g.last.y;
      g.last = p;
      this.onUserMove?.();
      this.redraw();
    } else if (g?.type === 'pinch' && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const s = Math.min(this.maxScale, Math.max(this.minScale, (g.s0 * d) / g.d0));
      // keep the image point that was under the fingers under the fingers
      this.scale = s;
      this.tx = mx - g.img[0] * s;
      this.ty = my - g.img[1] * s;
      this.onUserMove?.();
      this.redraw();
    }
  }

  up(e, cancelled = false) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);

    const tap = this.tap;
    if (!cancelled && tap && this.pointers.size === 0 && performance.now() - tap.t < TAP_MAX_MS) {
      const [ix, iy] = this.screenToImage(tap.x, tap.y);
      this.onTap?.({ ix, iy, sx: tap.x, sy: tap.y });
    }
    this.tap = null;

    if (this.pointers.size === 1) {
      // one finger lifted from a pinch: carry on panning with the other
      this.gesture = { type: 'pan', last: [...this.pointers.values()][0] };
    } else if (this.pointers.size === 0) {
      this.gesture = null;
    }
  }

  wheel(e) {
    e.preventDefault();
    const p = this.local(e);
    this.zoomAt(p.x, p.y, this.scale * Math.exp(-e.deltaY * 0.0015));
    this.onUserMove?.();
  }
}
