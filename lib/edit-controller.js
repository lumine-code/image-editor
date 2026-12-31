const transforms = require("./transforms");

const waitFor = require("./wait-for");

module.exports = class EditController {
  constructor(view) {
    this.view = view;
  }

  invalidatePreview() {
    this.previewRevision = (this.previewRevision ?? 0) + 1;
  }
  trackPixelSync(promise) {
    this.pixelSyncPromise = promise;
    const clear = () => {
      if (this.pixelSyncPromise === promise) this.pixelSyncPromise = null;
    };
    void promise.then(clear, clear);
  }

  runImageEdit(label, run) {
    const view = this.view;
    return view.runImageOperation(label, run, { affectsFile: !view.readOnly });
  }

  runImageOperation(
    label,
    run,
    { affectsFile = false, reportErrors = true, trackPath = false } = {},
  ) {
    const view = this.view;
    const document = view.editor.document;
    // Queued pixel edits follow the document through a move. A save request
    // only applies to the destination for which it was accepted.
    const revision = () =>
      trackPath ? view.editor.getPaneItemRevision() : view.editor.documentGeneration;
    const expected = revision();
    const isValid = () =>
      !view._destroyed && view.editor.document === document && revision() === expected;
    const result = document.operationQueue.enqueue({
      label,
      isValid,
      affectsFile,
      run: async (operation) => {
        // A split can replace an in-flight load with a newer shared image.
        // Wait for the current pixels before running a queued command.
        while (this.pixelSyncPromise && isValid()) {
          operation.signal.throwIfAborted();
          try {
            await waitFor(this.pixelSyncPromise, operation.signal);
          } catch (error) {
            if (error.name !== "AbortError" || !this.pixelSyncPromise) throw error;
          }
        }
        operation.signal.throwIfAborted();
        if (isValid()) return run(operation);
      },
    });
    if (!reportErrors) return result;
    return result.catch((error) => {
      if (isValid()) {
        lumine.notifications.addError(`Failed to complete ${label}`, {
          window: lumine.workspace.getWindowForElement(view.element),
          detail: error.message,
        });
      }
    });
  }

  commitCanvas(canvas, options = {}) {
    const view = this.view;
    if (options.operation || options.recordHistory === false) {
      return view.applyCanvas(canvas, options);
    }
    let started = false;
    return view
      .runImageEdit("Edit Image", (operation) => {
        started = true;
        return view.applyCanvas(canvas, { ...options, operation });
      })
      .finally(() => {
        if (!started) options.releaseCanvas?.();
      });
  }

  prepareCanvasEdit(
    recordHistory,
    source = this.view.refs.image,
    viewport = this.view.historyViewport(),
  ) {
    const view = this.view;
    const document = view.editor.document;
    const history = document.historyManager;
    const shared = recordHistory && !view.readOnly;
    if (shared) view.editor.terminatePendingState();
    // Stage the undo baseline without updating history before the commit.
    // A worker can return the baseline together with its transformed bitmap.
    const initial =
      shared && history.needsInitialSave
        ? view.history.captureHistoryFrame(source, viewport)
        : null;
    return {
      document,
      generation: view.documentGeneration,
      initial,
      shared,
      viewport,
    };
  }

  async applyCanvas(
    canvas,
    { operation, recordHistory = true, releaseCanvas, area, clearSelection, edit } = {},
  ) {
    const view = this.view;
    let releaseAfterEncode = releaseCanvas;
    try {
      const prepared = edit ?? view.prepareCanvasEdit(recordHistory);
      const { document, generation, shared } = prepared;
      const previewRevision = shared
        ? null
        : (this.previewRevision = (this.previewRevision ?? 0) + 1);
      const viewIsCurrent = () =>
        !view._destroyed &&
        view.editor.document === document &&
        generation === view.documentGeneration &&
        (shared || this.previewRevision === previewRevision);
      const { width, height } = canvas;
      const blob = await transforms.canvasToBlob(canvas);
      operation?.signal.throwIfAborted();
      if (!blob) throw new Error("Could not encode the image");
      if (document.destroyed || (!shared && !viewIsCurrent())) return;

      const publish = (nextViewport) => {
        const { entry, encoding } = view.history.recordEdit(prepared, nextViewport, canvas, blob);
        if (encoding && releaseCanvas) {
          // The compact encoder still reads this canvas after publication.
          releaseAfterEncode = null;
          void encoding.finally(releaseCanvas);
        }
        document.publishPixels({
          blob,
          width,
          height,
          source: view.editor,
          historyEntry: entry,
          transformed: prepared.transformed,
        });
      };
      await this.commitOperationImage(blob, {
        document,
        operation,
        isCurrent: viewIsCurrent,
        area,
        clearSelection,
        publish: shared ? publish : null,
      });
    } finally {
      releaseAfterEncode?.();
    }
  }

  async commitOperationImage(
    blob,
    { document, operation, isCurrent, area, restore, clearSelection, publish },
  ) {
    const view = this.view;
    // The edit belongs to the document even if the initiating pane closes.
    // Previews belong only to their view and can be superseded during decode.
    const url = URL.createObjectURL(blob);
    try {
      const image = await view._decodeImage(url, true, operation?.signal);
      operation?.signal.throwIfAborted();
      if (document.destroyed) return;
      const data = isCurrent()
        ? view.viewport.calculateZoomForImage(image, url, { area, restore })
        : null;
      if (!data && !publish) return;

      operation?.commit();
      publish?.(data);
      if (data && isCurrent()) {
        data.blob = blob;
        if (restore) view.loader.shownFile = null;
        await view.displayOperationImage(data, isCurrent, clearSelection);
        if (publish && isCurrent()) view.emitter.emit("did-change-display");
      }
    } finally {
      view.sources.release(url);
    }
  }

  async displayOperationImage(data, isCurrent, clearSelection) {
    const view = this.view;
    view.loader._applyLoadedImage(data, { replaceDocument: false, clearSelection });
    // The queue must still wait for the displayed element before reading pixels.
    try {
      await view.refs.image.decode();
    } catch (error) {
      if (isCurrent()) throw error;
      return;
    }
    if (isCurrent()) view.emitter.emit("did-update");
  }
};
