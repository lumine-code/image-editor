const transforms = require("./transforms");
const largeImage = require("./large-image");
const waitFor = require("./wait-for");

module.exports = class HistoryController {
  constructor(view) {
    this.view = view;
    this._syncHistoryLimits();
    view.disposables.add(
      view.editor.onDidReplaceFile(() => this._syncHistoryLimits()),
      lumine.config.onDidChange("image-editor.largeImagePixelThreshold", () =>
        this._syncHistoryLimits(),
      ),
      lumine.config.onDidChange("image-editor.maxHistorySize", () => this._syncHistoryLimits()),
    );
  }

  ensureInitialHistorySaved() {
    const view = this.view;
    if (view.readOnly) return false;
    view.editor.terminatePendingState();
    view.historyManager.ensureInitialSaved(() => view.saveToHistory());
    return true;
  }

  /**
   * Push the current settings into the history manager.
   *
   * Both limits used to be read once at construction and never again, so
   * changing either setting had no effect on an open editor for the rest of
   * the session.
   */
  _syncHistoryLimits() {
    const view = this.view;
    view.historyManager.maxHistorySize = lumine.config.get("image-editor.maxHistorySize") || 50;
    view.historyManager.largeImagePixels =
      (lumine.config.get("image-editor.largeImagePixelThreshold") || 4) * 1e6;
  }

  historyViewport() {
    const view = this.view;
    return {
      translateX: view.translateX,
      translateY: view.translateY,
      zoom: view.zoom,
      auto: view.auto,
    };
  }

  captureHistoryFrame(source = this.view.refs.image, viewport = this.view.historyViewport()) {
    const view = this.view;
    const image = source ?? view.refs.image;
    const { naturalWidth: width, naturalHeight: height } = image;
    // After Save the previous history is gone, but the displayed lossless
    // PNG is still the exact baseline of the next edit.
    if (image === view.refs.image) {
      const png = largeImage.historyPng(view);
      if (png) return { width, height, viewport, pixels: Promise.resolve(png) };
    }
    if (!source) return null; // Capture on the transform worker instead.
    const canvas = view.getPooledCanvas(width, height);
    try {
      canvas.getContext("2d").drawImage(source, 0, 0);
    } catch (error) {
      view.returnCanvasToPool(canvas);
      throw error;
    }
    return this.encodeHistoryFrame(canvas, viewport, () => view.returnCanvasToPool(canvas));
  }

  encodeHistoryFrame(canvas, viewport, release) {
    const { width, height } = canvas;
    const pixels = transforms
      .canvasToBlob(canvas)
      .catch(() => null)
      .finally(release);
    return { width, height, viewport, pixels };
  }

  recordHistoryFrame(history, frame) {
    if (!frame) return;
    const entry = history.beginEntry(frame.viewport, frame);
    void frame.pixels.then((blob) => history.settleEntry(entry, blob));
  }

  recordEdit({ document, initial, viewport }, nextViewport, canvas, blob) {
    // A surviving split can own this commit after the original pane closes.
    // Use the document captured when the edit started.
    const history = document.historyManager;
    history.ensureInitialSaved(() => this.recordHistoryFrame(history, initial));
    history.updateCurrentState(viewport);
    const entry = history.beginEntry(nextViewport ?? viewport, canvas);
    // The display already owns a lossless PNG. Sharing the immutable Blob
    // avoids a second encode and makes redo reproduce the displayed pixels.
    history.settleEntry(entry, blob);
    return entry;
  }

  saveToHistory() {
    const view = this.view;
    if (!view.loaded || view.readOnly) return;
    this.recordHistoryFrame(view.historyManager, this.captureHistoryFrame());
  }

  isModified() {
    return this.view.historyManager.isModified();
  }

  undo() {
    return this.view.runImageEdit("Undo", (operation) => this.moveHistory(-1, operation));
  }

  redo() {
    return this.view.runImageEdit("Redo", (operation) => this.moveHistory(1, operation));
  }

  async moveHistory(direction, operation) {
    const view = this.view;
    if (!view.loaded || view.readOnly) return;
    const document = view.editor.document;
    const generation = view.documentGeneration;
    const history = document.historyManager;
    const entry = history.history[history.historyIndex + direction];
    if (!entry) return;
    const blob = await waitFor(history.blobFor(entry), operation.signal);
    operation.signal.throwIfAborted();
    if (!blob) throw new Error("That undo state could not be restored");
    if (document.destroyed) return;

    await view.edits.commitOperationImage(blob, {
      document,
      operation,
      isCurrent: () =>
        !view._destroyed &&
        view.editor.document === document &&
        view.documentGeneration === generation,
      restore: entry,
      clearSelection: true,
      publish: () => {
        if (direction < 0) history.undo();
        else history.redo();
        document.publishPixels({
          blob,
          width: entry.imageWidth,
          height: entry.imageHeight,
          source: view.editor,
          historyEntry: entry,
        });
      },
    });
  }
};
