/**
 * Canvas pooling module
 * Manages a pool of canvas elements for reuse to improve performance
 */

// At most 32 MiB of idle RGBA pixels per view, enough for a 4K frame.
const MAX_IDLE_PIXELS = 8 * 1024 * 1024;
const pixels = (canvas) => canvas.width * canvas.height;

// Do not multiply the per-view allowance by the number of open tabs.
// Borrowed canvases belong to active renders/encoders and cannot be evicted.
class IdleCanvases {
  constructor(limit) {
    this.limit = limit;
    this.owners = new Map();
    this.total = 0;
  }

  add(pool, canvas) {
    this.owners.set(canvas, pool);
    this.total += pixels(canvas);
    while (this.total > this.limit || this.owners.size > 24) {
      const [oldest, owner] = this.owners.entries().next().value;
      owner.release(oldest);
    }
  }

  take(canvas) {
    if (this.owners.delete(canvas)) this.total -= pixels(canvas);
  }
}

const idleCanvases = new IdleCanvases(2 * MAX_IDLE_PIXELS);

class CanvasPool {
  constructor(maxSize = 3, maxPixels = MAX_IDLE_PIXELS, idle = idleCanvases) {
    this.pool = [];
    this.maxSize = maxSize;
    this.maxPixels = maxPixels;
    this.idle = idle;
    this.borrowed = new WeakSet();
  }

  /**
   * Get a canvas from the pool or create a new one
   * @param {number} width - Canvas width
   * @param {number} height - Canvas height
   * @returns {HTMLCanvasElement}
   */
  getCanvas(width, height, { willReadFrequently = true } = {}) {
    let canvas;
    // The first getContext call fixes the readback policy for all uses.
    // A draw-only transform should not inherit a pixel filter's CPU bitmap.
    const compatible = (c) =>
      c.getContext("2d").getContextAttributes().willReadFrequently === willReadFrequently;
    const exact = this.pool.findIndex(
      (c) => c.width === width && c.height === height && compatible(c),
    );
    const index = exact >= 0 ? exact : this.pool.findIndex(compatible);
    if (index >= 0) {
      // Reuse a matching bitmap or resize the oldest one. Assigning either
      // dimension clears both pixels and context state, even at the same size.
      canvas = this.pool.splice(index, 1)[0];
      this.idle.take(canvas);
      // Shrink before growing when switching between portrait and landscape.
      if (exact >= 0 || canvas.width > width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      if (canvas.width < width) canvas.width = width;
    } else {
      canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d", { willReadFrequently });
    }
    this.borrowed.add(canvas);
    return canvas;
  }

  /**
   * Return a canvas to the pool for reuse
   * @param {HTMLCanvasElement} canvas - Canvas to return
   */
  returnCanvas(canvas) {
    if (this.pool.includes(canvas)) return;
    if (!this.borrowed.delete(canvas) || this.maxSize <= 0 || pixels(canvas) > this.maxPixels) {
      canvas.width = canvas.height = 0;
      return;
    }
    let total = this.pool.reduce((sum, item) => sum + pixels(item), pixels(canvas));
    while (this.pool.length >= this.maxSize || total > this.maxPixels) {
      const oldest = this.pool[0];
      total -= pixels(oldest);
      this.release(oldest);
    }
    this.pool.push(canvas);
    this.idle.add(this, canvas);
  }

  release(canvas) {
    this.idle.take(canvas);
    this.pool.splice(this.pool.indexOf(canvas), 1);
    canvas.width = canvas.height = 0;
  }

  /**
   * Clear all canvases in the pool
   */
  clear() {
    // A previous document's encodes can still hold borrowed canvases.
    this.borrowed = new WeakSet();
    while (this.pool.length) this.release(this.pool[0]);
  }

  /**
   * Get current pool size
   * @returns {number}
   */
  get size() {
    return this.pool.length;
  }
}

module.exports = CanvasPool;
module.exports.IdleCanvases = IdleCanvases;
