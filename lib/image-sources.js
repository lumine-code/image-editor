const fs = require("node:fs");
const path = require("node:path");
const { CompositeDisposable, Disposable } = require("lumine");
const RasterSource = require("./raster-source");
const PREDECODE_PIXELS = 4_000_000;
const isBlobUrl = (url) => typeof url === "string" && url.startsWith("blob:");

// A view owns its URLs, even when two panes share the same encoded bytes.
module.exports = class ImageSources {
  constructor(image) {
    this.image = image;
    this.disposables = new CompositeDisposable();
    this.rasters = new RasterSource();
    this.current = null;
    this.owned = null;
    this.pinned = new Set();
  }

  open(filePath, stats, signal, mediaUrl) {
    if (path.extname(filePath).toLowerCase() === ".svg") {
      this.cancelPrefetch();
      return this._svgBlobUrl(mediaUrl, filePath, signal);
    }
    return this.rasters.open(filePath, stats, signal, mediaUrl);
  }

  fileBlob(url) {
    return this.rasters.blobs.get(url);
  }

  static isFileBlob(blob) {
    return RasterSource.isFile(blob);
  }

  currentFile() {
    const blob = this.fileBlob(this.current);
    return blob && this.image?.src === this.current ? blob : null;
  }

  prefetch(filePath) {
    this.rasters.prefetch(filePath);
  }

  cancelPrefetch() {
    this.rasters.invalidate();
  }

  /**
   * Point the image element at `url`, releasing the blob URL it was showing.
   *
   * The release waits for the next load or error rather than happening at
   * assignment: until the replacement is decoded the old URL is still what is
   * on screen, and revoking it there would leave a broken image behind if the
   * swap failed. A URL that is pinned, or that has come back round to being
   * the current source, is never released.
   *
   * @param {string} url
   * @param {object} [options]
   * @param {boolean} [options.own=true] false when something else owns `url`
   *   and will revoke it — history entries own theirs.
   * @returns {string} url
   */
  set(url, { own = true } = {}) {
    const previous = this.owned;
    this.current = url;
    this.owned = own && isBlobUrl(url) ? url : null;

    if (previous && previous !== url) {
      const image = this.image;
      const release = () => {
        this.disposables.remove(retirement);
        image.removeEventListener("load", release);
        image.removeEventListener("error", release);
        this.release(previous, url);
      };
      // Removing src on close need not dispatch either terminal event.
      const retirement = new Disposable(release);
      this.disposables.add(retirement);
      image.addEventListener("load", release);
      image.addEventListener("error", release);
    }

    this.image.src = url;
    return url;
  }

  /**
   * Keep `url` alive across source swaps.
   *
   * The free-rotate dialog holds the pre-dialog source across a whole preview
   * session and puts it back on cancel, so it has to outlive every preview
   * frame that replaces it in the meantime.
   */
  pin(url) {
    if (isBlobUrl(url)) this.pinned.add(url);
  }

  unpin(url) {
    if (this.pinned.delete(url)) this.release(url);
  }

  release(url, replacement) {
    if (!isBlobUrl(url)) return;
    if (url === this.current) return;
    if (this.pinned.has(url)) return;
    if (replacement && replacement === this.current && this.rasters.remember(url, replacement))
      return;
    this.rasters.blobs.delete(url);
    URL.revokeObjectURL(url);
  }

  // Navigation, shared views and edits have different owners. Each checks its
  // revision after decoding and before changing the displayed image.
  decode(imageUrl, decodeBeforeDisplay, signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const owner = this.image?.ownerDocument.defaultView ?? globalThis.window;
      const image = new owner.Image();
      image.crossOrigin = "anonymous";
      const cleanup = () => {
        image.onload = null;
        image.onerror = null;
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        cleanup();
        image.removeAttribute("src");
        reject(new DOMException("Image load was cancelled", "AbortError"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      image.onload = async () => {
        try {
          // A highly compressed PNG can be tiny on disk and still fill an 8K
          // surface. Painting it while decode() is pending can make Chromium
          // decode it again for the first raster, blocking the next frames.
          if (decodeBeforeDisplay || image.naturalWidth * image.naturalHeight >= PREDECODE_PIXELS)
            await image.decode();
          cleanup();
          resolve(image);
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      image.onerror = () => {
        cleanup();
        reject(new Error("Failed to load image"));
      };
      image.src = imageUrl;
    });
  }

  async _svgBlobUrl(imageUrl, filePath, signal) {
    let file;
    try {
      signal?.throwIfAborted();
      file = await fs.promises.open(filePath, "r");
      signal?.throwIfAborted();
      // Most SVGs already declare their size. Read only the first block unless
      // a long preamble hides the opening tag or we must rewrite it.
      const block = Buffer.alloc(64 * 1024);
      const { bytesRead } = await file.read(block);
      signal?.throwIfAborted();
      let head = block.subarray(0, bytesRead);
      let text = head.toString("utf8");
      let match = text.match(/<svg([^>]*)>/i);
      if (!match) {
        head = Buffer.concat([head, await file.readFile({ signal })]);
        text = head.toString("utf8");
        match = text.match(/<svg([^>]*)>/i);
      }
      if (!match) return imageUrl;
      const attrs = match[1];

      // Already has valid numeric width and height, no fix needed
      const wVal = attrs.match(/\bwidth=["'](\d+(?:\.\d+)?)\s*(px)?["']/);
      const hVal = attrs.match(/\bheight=["'](\d+(?:\.\d+)?)\s*(px)?["']/);
      if (wVal && hVal && parseFloat(wVal[1]) > 0 && parseFloat(hVal[1]) > 0) return imageUrl;

      // Need viewBox to determine dimensions
      const vbMatch = attrs.match(/viewBox=["']([^"']+)/i);
      if (!vbMatch) return imageUrl;
      const parts = vbMatch[1].trim().split(/[\s,]+/);
      if (parts.length !== 4) return imageUrl;
      const w = parseFloat(parts[2]);
      const h = parseFloat(parts[3]);
      if (!(w > 0 && h > 0)) return imageUrl;

      // Strip existing width/height and inject numeric values from viewBox
      // Use data URL instead of blob URL to avoid canvas taint (cross-origin)
      const cleaned = attrs
        .replace(/\bwidth=["'][^"']*["']/g, "")
        .replace(/\bheight=["'][^"']*["']/g, "");
      const start = Buffer.from(
        `${text.slice(0, match.index)}<svg${cleaned} width="${w}" height="${h}">`,
      );
      // Keep the remaining bytes intact, even across a UTF-8 block boundary.
      const end = Buffer.byteLength(text.slice(0, match.index + match[0].length));
      const rest = await file.readFile({ signal });
      signal?.throwIfAborted();
      return `data:image/svg+xml;base64,${Buffer.concat([start, head.subarray(end), rest]).toString("base64")}`;
    } catch {
      signal?.throwIfAborted();
      // Keep the original URL when the SVG cannot be normalized.
    } finally {
      await file?.close();
    }
    return imageUrl;
  }

  dispose() {
    this.disposables.dispose();
    this.rasters.dispose();
    this.image = null;
    // Nothing is on screen any more, so the guard against revoking the current
    // source has nothing to protect.
    this.current = null;
    if (this.owned) this.pinned.add(this.owned);
    for (const url of this.pinned) URL.revokeObjectURL(url);
    this.pinned.clear();
    this.owned = null;
  }
};
