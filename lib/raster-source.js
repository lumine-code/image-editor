const fs = require("node:fs");
const path = require("node:path");

// Keep compressed bytes only where capturing the displayed image would be
// expensive. The renderer and worker must see the same version of the file.
const MAX_BYTES = 16 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const historySources = new WeakSet();
const fileSources = new WeakMap();

function pngSource(bytes) {
  // An APNG's current frame need not be the frame createImageBitmap decodes.
  // Keep the original as an undo baseline only for simple pixel-only PNGs.
  let simple = true;
  let data = false;
  let offset = 8;
  for (let n = 0; n < 4096 && offset + 12 <= bytes.length; n++) {
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    offset += 12 + bytes.readUInt32BE(offset);
    if (type === "acTL" || offset > bytes.length) return null;
    if (type === "IDAT") data = true;
    else if (type === "IEND" && data) {
      const blob = new Blob([bytes], { type: "image/png" });
      if (simple && offset === bytes.length) historySources.add(blob);
      return blob;
    } else if (type !== "IHDR" && type !== "sRGB") simple = false;
  }
  return null;
}

function sameFileData(a, b) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.dev === b.dev && a.ino === b.ino;
}

function sameFile(a, b) {
  return a.ctimeMs === b.ctimeMs && sameFileData(a, b);
}

async function readRaster(filePath, stats, signal, prefetch, retryBuffer) {
  const png = path.extname(filePath).toLowerCase() === ".png";
  if (!png && !/\.jpe?g$/i.test(filePath)) return null;
  if (stats.size > MAX_BYTES || stats.size < (png ? 16384 : 512 * 1024) || !stats.isFile())
    return null;

  signal.throwIfAborted();
  const file = await fs.promises.open(filePath, "r");
  let bytes, observed;
  try {
    signal.throwIfAborted();
    const header = Buffer.alloc(24);
    if ((await file.read(header)).bytesRead !== header.length) return null;
    if (png) {
      if (
        !header.subarray(0, 8).equals(PNG_SIGNATURE) ||
        header.readUInt32BE(16) * header.readUInt32BE(20) < 16_000_000
      )
        return null;
    } else if (header.readUIntBE(0, 3) !== 0xffd8ff) return null;

    // Bound the read even if the file grows between stat and open.
    bytes = retryBuffer ?? Buffer.allocUnsafe(stats.size);
    header.copy(bytes);
    for (let offset = header.length; offset < bytes.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        offset,
        Math.min(256 * 1024, bytes.length - offset),
      );
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    observed = await file.stat();
    signal.throwIfAborted();
    if (!sameFileData(stats, observed)) return null;
    if (stats.ctimeMs === observed.ctimeMs) {
      const blob = png ? pngSource(bytes) : new Blob([bytes], { type: "image/jpeg" });
      if (blob) fileSources.set(blob, { filePath, stats: observed });
      return blob;
    }
    if (retryBuffer) return null;
    // On Windows a new file's change time can advance during the first read.
    // Let navigation join the retry for that revision while the handle closes.
    if (prefetch) prefetch.stats = observed;
  } finally {
    await file.close();
  }
  // Only ctime changed. Overwrite the entire buffer once, rechecking the
  // header, file identity and revision before publishing any bytes.
  return readRaster(filePath, observed, signal, prefetch, bytes);
}

// At most one speculative read in the renderer. It never creates an image,
// allocates a decoded surface, or publishes a URL on its own.
let next;
// Chromium keys its decoded image cache by URL. Retain the last URL on a
// file-to-file transition, but no Image, canvas or worker buffer.
let previous;

function forgetPrevious() {
  if (!previous) return;
  clearTimeout(previous.timer);
  URL.revokeObjectURL(previous.url);
  previous = null;
}

class RasterSource {
  static canRestoreOriginal(blob) {
    return historySources.has(blob);
  }

  static isFile(blob) {
    return fileSources.has(blob);
  }

  constructor() {
    this.blobs = new Map();
  }

  prefetch(filePath) {
    next?.owner.cancel();
    if (!filePath || !/\.(?:png|jpe?g)$/i.test(filePath)) return;
    const controller = new AbortController();
    const request = { owner: this, filePath, controller };
    next = request;
    request.result = fs.promises
      .stat(filePath)
      .then((stats) => {
        request.stats = stats;
        return readRaster(filePath, stats, controller.signal, request);
      })
      .catch(() => null);
    request.timer = setTimeout(() => {
      if (next === request) this.cancel();
    }, 3000);
  }

  cancel() {
    if (next?.owner !== this) return;
    clearTimeout(next.timer);
    next.controller.abort();
    next = null;
  }

  remember(url, replacement) {
    const blob = this.blobs.get(url);
    const file = fileSources.get(blob);
    const destination = fileSources.get(this.blobs.get(replacement));
    if (!file || !destination || file.filePath === destination.filePath) return false;
    forgetPrevious();
    this.blobs.delete(url);
    previous = { owner: this, url, blob, ...file, timer: setTimeout(forgetPrevious, 3000) };
    return true;
  }

  invalidate() {
    this.cancel();
    if (previous?.owner === this) forgetPrevious();
  }

  async open(filePath, stats, signal, mediaUrl) {
    signal.throwIfAborted();
    if (previous?.owner === this && previous.filePath === filePath) {
      if (sameFile(previous.stats, stats)) {
        this.cancel();
        const { blob, url, timer } = previous;
        previous = null;
        clearTimeout(timer);
        this.blobs.set(url, blob);
        return url;
      }
      forgetPrevious();
    }
    let blob;
    if (
      next?.owner === this &&
      next.filePath === filePath &&
      next.stats &&
      sameFile(next.stats, stats)
    ) {
      const request = next;
      next = null;
      clearTimeout(request.timer);
      const abort = () => request.controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      try {
        blob = await request.result;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    } else {
      this.cancel();
      blob = await readRaster(filePath, stats, signal).catch(() => null);
    }
    signal.throwIfAborted();
    if (!blob) return mediaUrl;
    const url = URL.createObjectURL(blob);
    this.blobs.set(url, blob);
    return url;
  }

  dispose() {
    this.invalidate();
    this.blobs.clear();
  }
}

module.exports = RasterSource;
