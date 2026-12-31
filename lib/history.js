/**
 * Undo history.
 *
 * A frame is kept as a Blob rather than a data URL. A data URL is base64, so
 * a third larger than the bytes it carries, and it is held as a JavaScript
 * string at two bytes a character — roughly 2.7 times the encoded size, on the
 * heap, re-parsed and re-decoded on every undo. A Blob is the encoded size
 * exactly, off the heap, and can be spilled to disk under pressure.
 *
 * Encoding is asynchronous, so a frame is reserved before it is filled in.
 * beginEntry fixes the entry's place in the history synchronously and hands
 * back an empty one; settleEntry fills it in whenever the encoder is done. A
 * slow encode therefore lands in its own slot and cannot arrive out of order
 * behind a later edit, which is why nothing here has to be awaited.
 */

// Large frames use a shorter history, with the same lossless encoding.
const COMPACT_HISTORY_SIZE = 10;
const MAX_HISTORY_BYTES = 256 * 1024 * 1024;

class HistoryManager {
  constructor(options = {}) {
    this.history = [];
    this.historyIndex = -1;
    // Snapshot validation must also notice when a pending frame settles or
    // the viewport changes without moving the undo cursor.
    this.revision = 0;
    this.maxHistorySize = options.maxHistorySize || 50;
    this.compactHistorySize = options.compactHistorySize || COMPACT_HISTORY_SIZE;
    this.maxHistoryBytes = options.maxHistoryBytes ?? MAX_HISTORY_BYTES;
    this.largeImagePixels = options.largeImagePixels || 4e6;
    this.needsInitialSave = true;
    this.lastModifiedState = false;
    this.onModifiedStateChange = options.onModifiedStateChange || null;
    this.onHistoryChange = options.onHistoryChange || null;
    this.disposed = false;
    this.savedEntry = null;
    this.baselineModified = false;
  }

  // Reset history (called when loading a new image)
  reset() {
    for (const entry of this.history) this.releaseEntry(entry);
    this.history = [];
    this.historyIndex = -1;
    this.needsInitialSave = true;
    this.savedEntry = null;
    this.baselineModified = false;
    this.emitModifiedStateIfChanged();
  }

  // Release everything and refuse to record any more.
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
    this.onModifiedStateChange = null;
    this.onHistoryChange = null;
  }

  // Ensure initial state is saved before first edit
  ensureInitialSaved(saveCallback) {
    if (this.needsInitialSave) {
      this.needsInitialSave = false;
      saveCallback();
    }
  }

  /**
   * Reserve a place in the history for pixels that are still encoding.
   *
   * Synchronous on purpose: the entry's position is settled before the caller
   * returns, so however long the encode takes it fills this slot and not a
   * later one. The compact flag describes the history depth.
   *
   * @param {{translateX: number, translateY: number, zoom: number, auto: boolean}} viewState
   * @param {{width: number, height: number}} size in pixels of the frame
   * @returns {object|null} the entry to hand back to settleEntry
   */
  beginEntry(viewState, { width, height }) {
    if (this.disposed) return null;

    // Measured in pixels, which is what decides how big a frame will be. The
    // file's size on disk says only how well it happened to compress, and no
    // edit updates it, so a crop to a thumbnail went on reporting the original.
    const compact = width * height > this.largeImagePixels;

    const entry = {
      blob: null,
      released: false,
      settled: false,
      compact,
      translateX: viewState.translateX,
      translateY: viewState.translateY,
      zoom: viewState.zoom,
      auto: viewState.auto,
      imageWidth: width,
      imageHeight: height,
    };
    entry.ready = new Promise((resolve) => {
      entry._markReady = resolve;
    });

    // Anything ahead of the cursor is now unreachable.
    if (this.historyIndex < this.history.length - 1) {
      for (const stale of this.history.splice(this.historyIndex + 1)) this.releaseEntry(stale);
    }

    this.history.push(entry);

    // A resize can lower the cap by many frames in one step. Once the original
    // is gone, even the oldest reachable frame contains unsaved changes.
    const maxSize = compact
      ? Math.min(this.maxHistorySize, this.compactHistorySize)
      : this.maxHistorySize;
    this.historyIndex = this.history.length - 1;
    if (this.history.length > maxSize) this.dropOldest(this.history.length - maxSize);

    this.emitModifiedStateIfChanged();
    return entry;
  }

  dropOldest(count) {
    if (!this.savedEntry) this.baselineModified = true;
    this.historyIndex -= count;
    for (const stale of this.history.splice(0, count)) this.releaseEntry(stale);
  }

  /**
   * Attach the encoded pixels to a reserved entry.
   *
   * A null blob marks the frame unreadable rather than dropping it, so the
   * entries around it keep their positions under a cursor that may have moved.
   * An entry whose slot was evicted or reset away in the meantime takes
   * nothing: the blob is simply let go.
   */
  settleEntry(entry, blob) {
    if (!entry || entry.released) return;
    entry.blob = blob || null;
    entry.settled = true;
    this.revision++;
    entry._markReady();
    // Account for actual compressed bytes, including late baseline encodes.
    // Preserve the current frame, one undo and any outstanding redo chain.
    let bytes = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      bytes += this.history[i].blob?.size ?? 0;
      if (bytes > this.maxHistoryBytes && i < this.historyIndex - 1) {
        this.dropOldest(i + 1);
        this.emitModifiedStateIfChanged();
        break;
      }
    }
  }

  /**
   * The encoded pixels of an entry, once they exist.
   *
   * The blob, deliberately, and not a URL over it. A URL has to be revoked by
   * exactly one owner, and the history is the wrong one to be: the view can
   * still be displaying a frame when a save resets the history, and the
   * free-rotate dialog holds one across a whole preview session. Handing back
   * the blob lets the view mint a URL it owns outright, under the same rule as
   * every other source it shows.
   *
   * @returns {Promise<Blob|null>} null if the frame never encoded
   */
  async blobFor(entry) {
    if (!entry) return null;
    if (!entry.settled && !entry.released) await entry.ready;
    if (entry.released) return null;
    return entry.blob;
  }

  /**
   * Take back a slot whose pixels never arrived.
   *
   * Distinct from releasing one: an entry that failed to encode was never a
   * state anybody can return to, so leaving it in place would mark the image
   * modified over a change that is not there and put a dead frame under the
   * cursor. Only the newest slot can be withdrawn — an older one has states
   * after it whose positions must not shift.
   */
  abandonEntry(entry) {
    if (!entry) return;
    const index = this.history.indexOf(entry);
    this.releaseEntry(entry);
    if (index === -1) return;

    if (index === this.history.length - 1) {
      this.history.pop();
      if (this.historyIndex >= this.history.length) this.historyIndex = this.history.length - 1;
    }
    this.emitModifiedStateIfChanged();
  }

  // Drop an entry's pixels and unblock anyone waiting on them.
  releaseEntry(entry) {
    if (!entry || entry.released) return;
    entry.released = true;
    entry.blob = null;
    this.revision++;
    if (entry._markReady) entry._markReady();
  }

  // Update current history entry with current view state
  updateCurrentState(viewState) {
    if (this.historyIndex < 0 || this.historyIndex >= this.history.length) return;

    const entry = this.history[this.historyIndex];
    entry.translateX = viewState.translateX;
    entry.translateY = viewState.translateY;
    entry.zoom = viewState.zoom;
    entry.auto = viewState.auto;
    this.revision++;
  }

  async snapshot() {
    const { encodeBlob } = require("./snapshot");
    const { historyIndex: index, needsInitialSave } = this;
    const savedIndex = this.history.indexOf(this.savedEntry);
    const baselineModified = this.baselineModified || Boolean(this.savedEntry && savedIndex < 0);
    const entries = await Promise.all(
      this.history.map(async (entry) => {
        const { translateX, translateY, zoom, auto, imageWidth, imageHeight, compact } = entry;
        const blob = entry.settled ? entry.blob : await this.blobFor(entry);
        return {
          dataUrl: await encodeBlob(blob),
          translateX,
          translateY,
          zoom,
          auto,
          imageWidth,
          imageHeight,
          compact,
        };
      }),
    );
    return { entries, index, savedIndex, baselineModified, needsInitialSave };
  }

  restoreSnapshot(state) {
    const { decodeDataUrl } = require("./snapshot");
    this.reset();
    this.history = (state.entries ?? []).map(({ dataUrl, ...entry }) => ({
      ...entry,
      blob: dataUrl ? decodeDataUrl(dataUrl) : null,
      settled: true,
      released: false,
      ready: Promise.resolve(),
    }));
    this.historyIndex = Math.min(this.history.length - 1, Math.max(-1, state.index));
    this.savedEntry = this.history[state.savedIndex] ?? null;
    this.baselineModified = Boolean(state.baselineModified);
    this.needsInitialSave = Boolean(state.needsInitialSave);
    this.emitModifiedStateIfChanged();
  }

  // Check if can undo
  canUndo() {
    return this.historyIndex > 0;
  }

  // Check if can redo
  canRedo() {
    return this.historyIndex < this.history.length - 1;
  }

  // Move to previous state (undo)
  undo() {
    if (!this.canUndo()) return null;
    this.historyIndex--;
    this.emitModifiedStateIfChanged();
    return this.getCurrentState();
  }

  // Move to next state (redo)
  redo() {
    if (!this.canRedo()) return null;
    this.historyIndex++;
    this.emitModifiedStateIfChanged();
    return this.getCurrentState();
  }

  // Get current history state
  getCurrentState() {
    if (this.historyIndex < 0 || this.historyIndex >= this.history.length) {
      return null;
    }
    return this.history[this.historyIndex];
  }

  // Get history position info
  getPosition() {
    return {
      current: this.historyIndex + 1,
      total: this.history.length,
    };
  }

  // Check if image has been modified
  isModified() {
    if (this.savedEntry) return this.getCurrentState() !== this.savedEntry;
    return this.baselineModified || (this.history.length > 1 && this.historyIndex > 0);
  }

  // The written snapshot can precede the current edit. Keep subsequent frames
  // and use that exact entry as the saved checkpoint instead of clearing them.
  markSaved(entry) {
    this.savedEntry = entry;
    this.baselineModified = false;
    this.emitModifiedStateIfChanged();
  }

  // Every history mutation changes command availability, even when it stays modified.
  emitModifiedStateIfChanged() {
    this.revision++;
    const currentModified = this.isModified();
    if (this.lastModifiedState !== currentModified) {
      this.lastModifiedState = currentModified;
      if (this.onModifiedStateChange) {
        this.onModifiedStateChange(currentModified);
      }
    }
    if (this.onHistoryChange) this.onHistoryChange();
  }

  // Get history length
  get length() {
    return this.history.length;
  }
}

module.exports = HistoryManager;
