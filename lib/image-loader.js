const fs = require("fs");
const path = require("path");
const transforms = require("./transforms");
const ImageDocument = require("./document");
const paths = require("./paths");
const firstPaint = require("./first-paint");
const ImageSources = require("./image-sources");

/**
 * How long the record of what is on screen is taken at face value.
 *
 * Long enough to absorb the burst of watcher events one write raises, short
 * enough that a rewrite the timestamps cannot tell apart is picked up on the
 * next event rather than never.
 */
const SHOWN_FILE_TRUST_MS = 5000;
const isBlobUrl = (url) => typeof url === "string" && url.startsWith("blob:");
module.exports = class ImageLoader {
  constructor(view) {
    this.view = view;
    this.navigationConfirmationPending = false;
    this.shownFile = null;
    this.largeImageThreshold =
      (lumine.config.get("image-editor.largeImageThreshold") || 2) * 1024 * 1024;
  }

  subscribe() {
    const view = this.view;
    // Debounced reload for external file changes (wait for file to be fully written)
    const debouncedReload = () => {
      // Internal navigation calls updateImageURI directly after replacing the editor file.
      // Skip the extra delayed reload from the editor's did-replace-file event.
      if (this._skipNextReload) {
        this._skipNextReload = false;
        return;
      }
      if (this.reloadTimeout) clearTimeout(this.reloadTimeout);
      this.reloadTimeout = setTimeout(() => view.updateImageURI(), 500);
    };
    view.disposables.add(
      view.editor.onDidReplaceFile(() => {
        view.toolbar.updateOperationIndicator();
        debouncedReload();
      }),
    );
    view.disposables.add(view.editor.onDidChange(debouncedReload));
    view.disposables.add(
      view.editor.onDidChangePixels((state) => {
        if (state.source !== view.editor) view.edits.trackPixelSync(this.applySharedPixels(state));
      }),
    );

    view.disposables.add(
      lumine.config.onDidChange("image-editor.largeImageThreshold", ({ newValue }) => {
        this.largeImageThreshold = (newValue || 2) * 1024 * 1024;
      }),
    );
  }

  dispose() {
    this.navigationWait?.abort();
    this._invalidateDocumentWork();
    this.loadingAbortController?.cancel();
    this.loadingAbortController = null;
    clearTimeout(this.reloadTimeout);
    this.reloadTimeout = null;
    this.view.refs.image.removeAttribute("src");
  }

  _beginImageLoad(signal) {
    const view = this.view;
    this.loadingAbortController?.cancel();
    if (this.reloadTimeout) {
      clearTimeout(this.reloadTimeout);
      this.reloadTimeout = null;
    }
    const controller = new AbortController();
    const load = {
      cancelled: false,
      signal: controller.signal,
      cancel() {
        this.cancelled = true;
        controller.abort();
      },
    };
    const abort = () => {
      load.cancel();
      if (!view._destroyed && load === this.loadingAbortController) view.toolbar.hideSpinner();
    };
    signal?.addEventListener("abort", abort, { once: true });
    load.dispose = () => signal?.removeEventListener("abort", abort);
    this.loadingAbortController = load;
    if (signal?.aborted || view._destroyed) load.cancel();
    else view.toolbar.showSpinner();
    return load;
  }

  _assertCurrentLoad(load) {
    if (this.view._destroyed || load.cancelled || load !== this.loadingAbortController) {
      throw new DOMException("Image load was cancelled", "AbortError");
    }
  }

  _finishImageLoad(load) {
    const view = this.view;
    load.dispose?.();
    load.dispose = null;
    load.operation = null;
    if (!view._destroyed && load === this.loadingAbortController) view.toolbar.hideSpinner();
  }

  async updateImageURI(options = {}) {
    const view = this.view;
    if (view._destroyed) return;
    const navigation = this.loadingAbortController;
    if (!options.force && navigation?.navigation && !navigation.cancelled) {
      // A watcher still belongs to the document being left. Let the explicit
      // replacement finish, and reread only if that document remains current.
      navigation.deferredReloadFile = view.editor.file;
      return;
    }
    if ((options.force || view.loaded) && !options.operation) {
      return view.runImageOperation("Reload Image", (operation) =>
        view.updateImageURI({ ...options, operation }),
      );
    }
    if (view.isSaving) return;
    // Include the offscreen decode in the first load, including a retry
    // triggered by the file watcher before the first image is visible.
    const loading = this._loadImageURI(options);
    if (!view.loaded) view.edits.trackPixelSync(loading);
    return loading;
  }

  async _loadImageURI(options) {
    const view = this.view;
    const currentLoad = this._beginImageLoad(options.operation?.signal);
    currentLoad.operation = options.operation;
    try {
      if (!options.force && !view.loaded && view.editor.document.pixelBlob) {
        await this.applySharedPixels({ blob: view.editor.document.pixelBlob }, currentLoad);
        return;
      }
      const snapshot = view.editor._initialImageSnapshot;
      if (snapshot) {
        await this.loadImageOptimized(snapshot.dataUrl, false, currentLoad);
        this._assertCurrentLoad(currentLoad);
        view.historyManager.baselineModified = snapshot.modified;
        view.historyManager.emitModifiedStateIfChanged();
        if (view.editor._initialImageSnapshot === snapshot)
          delete view.editor._initialImageSnapshot;
        return;
      }
      if (view.editor.isTemporary()) {
        await this.loadImageOptimized(view.editor.getDataUrl(), false, currentLoad);
        return;
      }

      const filePath = view.editor.getPath();
      const previousFile = view.editor.file;
      const previousHistoryEntry = view.historyManager.getCurrentState();
      const stats = await fs.promises.stat(filePath);
      this._assertCurrentLoad(currentLoad);
      if (
        view.editor.file !== previousFile ||
        view.historyManager.getCurrentState() !== previousHistoryEntry
      ) {
        throw new DOMException("Image changed while reloading", "AbortError");
      }

      // The view already holds this revision, either from disk or from its own
      // write. Re-reading it would unnecessarily reset the history and viewport.
      if (
        !options.force &&
        view.loaded &&
        (view.isSelfWrite(filePath, stats) || this.isAlreadyShown(filePath, stats))
      ) {
        view.editor.didObserveUnchangedFile();
        return;
      }
      if (!options.force && view.editor.getFileState() !== "unmodified") {
        view.editor.confirmExternalChange();
        return;
      }

      const imageUrl = `${view.editor.getEncodedURI()}?v=${
        options.force ? Date.now() : paths.cacheKeyForStats(stats)
      }`;
      currentLoad.imageSize = stats.size;
      const source = await view.sources.open(filePath, stats, currentLoad.signal, imageUrl);
      try {
        this._assertCurrentLoad(currentLoad);
        if (
          view.editor.file !== previousFile ||
          view.historyManager.getCurrentState() !== previousHistoryEntry
        )
          throw new DOMException("Image changed while reading", "AbortError");
        await this.loadImageOptimized(source, stats.size > this.largeImageThreshold, currentLoad);
      } finally {
        view.sources.release(source);
      }
      this._assertCurrentLoad(currentLoad);
      this.noteShownFile(filePath, stats);
      view.editor.didReloadFromDisk();
      if (options.force) view.navigator.invalidateCache();
      view.emitter.emit("did-update");
    } catch (error) {
      if (!currentLoad.cancelled && !view._destroyed && error.name !== "AbortError") {
        if (!view.loaded) {
          lumine.notifications.addError(
            error.code === "ENOENT" ? "Image file not found" : "Failed to load image",
            {
              detail: `Path: ${view.editor.getPath()}\n\n${error.message}`,
              persistent: true,
            },
          );
        }
      }
    } finally {
      this._finishImageLoad(currentLoad);
    }
  }

  _decodeImage(imageUrl, decodeBeforeDisplay, signal) {
    return this.view.sources.decode(imageUrl, decodeBeforeDisplay, signal);
  }

  async loadImageOptimized(imageUrl, isLargeImage, currentLoad) {
    const view = this.view;
    const previousFile = view.editor.file;
    const previousHistoryEntry = view.historyManager.getCurrentState();
    // Keep the old image and its transform together until a replacement is ready.
    const image = await view._decodeImage(
      imageUrl,
      view.loaded || isLargeImage,
      currentLoad.signal,
    );
    this._assertCurrentLoad(currentLoad);
    if (
      view.isSaving ||
      view.editor.file !== previousFile ||
      view.historyManager.getCurrentState() !== previousHistoryEntry
    ) {
      throw new DOMException("Image changed while reloading", "AbortError");
    }
    const keepViewport =
      view.loaded &&
      !view.auto &&
      view.originalWidth === image.naturalWidth &&
      view.originalHeight === image.naturalHeight;
    const imageData = view.viewport.calculateZoomForImage(image, imageUrl, { fit: !keepViewport });
    const replacing = view.loaded;
    const waitForPaint =
      !view.sources.current &&
      !view.readOnly &&
      !view.editor.copyViewState &&
      firstPaint.canWaitForPaint(view.refs.imageContainer, imageData.width * imageData.height);
    currentLoad.operation?.commit();
    // Use the same stat as the media URL. The status bar sees size and
    // dimensions together, even on the first load notification.
    if (currentLoad.imageSize != null) view.imageSize = currentLoad.imageSize;
    this._applyLoadedImage(imageData);
    const presented = this.finishImagePresentation(currentLoad, waitForPaint);
    if (!view.editor.document.initialized || replacing) {
      view.historyManager.reset();
      const blob = view.sources.fileBlob(imageUrl);
      let sharedUrl = blob ? null : imageUrl;
      if (!blob && isBlobUrl(imageUrl)) {
        const canvas = view.getPooledCanvas(image.naturalWidth, image.naturalHeight);
        try {
          canvas.getContext("2d").drawImage(image, 0, 0);
          sharedUrl = canvas.toDataURL("image/png");
        } finally {
          view.returnCanvasToPool(canvas);
        }
      }
      view.editor.document.publishPixels({
        blob,
        url: sharedUrl,
        width: image.naturalWidth,
        height: image.naturalHeight,
        source: view.editor,
      });
    }
    await presented;
  }

  finishImagePresentation(load, waitForPaint = false) {
    const view = this.view;
    const ready = waitForPaint
      ? firstPaint.waitForPaint(view.refs.image, load.signal)
      : view.refs.image.decode();
    const presented = ready
      .finally(() => this._assertCurrentLoad(load))
      .then(() => this.publishReady(load));
    view.edits.trackPixelSync(presented);
    return presented;
  }

  publishReady(load) {
    const view = this.view;
    this._assertCurrentLoad(load);
    view.loaded = true;
    view.emitter.emit("did-update");
    // A listener can close this view or start a newer presentation.
    this._assertCurrentLoad(load);
    view.emitter.emit("did-load");
  }

  async applySharedPixels(state, load = this._beginImageLoad()) {
    const view = this.view;
    let url;
    try {
      url = state.blob ? URL.createObjectURL(state.blob) : state.url;
      if (!url) return;
      const image = await view._decodeImage(url, true, load.signal);
      this._assertCurrentLoad(load);
      const data = view.viewport.calculateZoomForImage(image, url, {
        fit: !view.loaded || view.auto,
      });
      data.blob = state.blob;
      if (ImageSources.isFileBlob(state.blob) && !view.editor.document.pixelHistoryEntry)
        view.imageSize = state.blob.size;
      this._applyLoadedImage(data);
      if (view.refs.image.decode) await view.refs.image.decode();
      this._assertCurrentLoad(load);
      this.shownFile = null;
      this.publishReady(load);
    } catch (error) {
      if (error.name !== "AbortError" && !view._destroyed) console.error(error);
    } finally {
      if (state.blob) view.sources.release(url);
      this._finishImageLoad(load);
    }
  }

  /**
   * Ask before moving off an image with unsaved edits.
   *
   * Reloading has always refused to overwrite unsaved work — updateImageURI
   * returns early when the image is modified — but stepping to the next image
   * went straight past that and reset the history on arrival, so an arrow key
   * discarded the edits without a word. The wording and the three buttons are
   * the editor's own, from the prompt a pane raises when an unsaved item is
   * closed.
   *
   * @returns {Promise<boolean>} false if the move should not happen
   */
  async confirmDiscardingEdits(load) {
    const view = this.view;
    if (view.editor.getFileState() === "unmodified") return true;

    const source = view.editor.document;
    const revision = view.editor.getPaneItemRevision();
    const pixels = source.pixelRevision;
    const historyEntry = source.historyManager.getCurrentState();
    const state = source.fileState;
    this.navigationConfirmationPending = true;
    try {
      const window = lumine.workspace.getWindowForElement(view.element);
      const response = await window.confirm({
        message: `Save changes to ${view.editor.getTitle()}?`,
        detail: "Your changes will be lost if you move to another image without saving.",
        buttons: ["Save", "Cancel", "Don't Save"],
      });

      this._assertCurrentLoad(load);
      // Another split can edit or retarget the document during this prompt.
      // Neither Save nor Don't Save applies to those later changes.
      if (
        source !== view.editor.document ||
        revision !== view.editor.getPaneItemRevision() ||
        pixels !== source.pixelRevision ||
        historyEntry !== source.historyManager.getCurrentState() ||
        state !== source.fileState ||
        source.operationQueue.running ||
        view.isSaving
      )
        return false;
      // A failed save keeps the user where their work is.
      if (response === 0) return (await view.save()) === true && source.fileState === "unmodified";
      return response === 2;
    } finally {
      this.navigationConfirmationPending = false;
    }
  }

  async loadImageFromNavigation(imagePath, { signal, pending = false, step = false } = {}) {
    const view = this.view;
    // Keep the original navigation alive while its save question is awaiting an answer.
    if (!imagePath || view._destroyed || view.isSaving || this.navigationConfirmationPending)
      return false;
    this.navigationWait?.abort();
    const source = view.editor.document;
    if (source.operationQueue.running) {
      const revision = view.editor.getPaneItemRevision();
      const wait = new AbortController();
      this.navigationWait = wait;
      const stop = signal ? AbortSignal.any([signal, wait.signal]) : wait.signal;
      await source.operationQueue.whenIdle(stop);
      if (this.navigationWait === wait) this.navigationWait = null;
      if (
        view._destroyed ||
        view.editor.document !== source ||
        revision !== view.editor.getPaneItemRevision() ||
        stop.aborted ||
        view.isSaving
      )
        return false;
    }
    const currentLoad = this._beginImageLoad(signal);
    currentLoad.navigation = true;
    let encodedPath;
    try {
      this._assertCurrentLoad(currentLoad);
      if (pending) {
        if (view.editor.getFileState() !== "unmodified" || view.editor.isTemporary()) return false;
      } else if (!(await this.confirmDiscardingEdits(currentLoad))) {
        return false;
      }
      this._assertCurrentLoad(currentLoad);
      const previousFile = view.editor.file;
      if (step) currentLoad.step = { from: previousFile, target: imagePath };
      const previousPixels = source.pixelRevision;
      const previousHistoryEntry = view.historyManager.getCurrentState();
      const stats = await fs.promises.stat(imagePath);
      this._assertCurrentLoad(currentLoad);
      if (!stats.isFile()) throw new Error("Image path is not a file");

      const destination = ImageDocument.find(imagePath);
      const destinationRevision = destination?.pixelRevision;
      const destinationEntry = destination?.historyManager.getCurrentState();
      const destinationState = destination?.fileState;
      const destinationIsDirty = destination && destinationState !== "unmodified";
      // Clean documents use the current file on disk. Edited documents can only
      // be joined once they have published the pixels at their history cursor.
      const sharedPixels =
        destinationIsDirty &&
        (!destinationEntry || destination.pixelHistoryEntry === destinationEntry)
          ? destination.pixelBlob
          : null;
      if (
        ImageDocument.waitForSaveDestination(imagePath) ||
        destination?.isSaving ||
        destination?.operationQueue.running ||
        (destinationIsDirty && (pending || !sharedPixels))
      ) {
        if (!pending)
          lumine.notifications.addWarning("Cannot switch to the destination image yet", {
            detail: `Finish editing or saving ${path.basename(imagePath)} and try again.`,
          });
        return false;
      }
      if (sharedPixels) {
        view.sources.cancelPrefetch();
        encodedPath = URL.createObjectURL(sharedPixels);
      } else {
        const url = `${lumine.application.getMediaURL(imagePath)}?v=${paths.cacheKeyForStats(stats)}`;
        encodedPath = await view.sources.open(imagePath, stats, currentLoad.signal, url);
      }
      // Even a small compressed file can take several frames to decode. Keep
      // its pixels and fit off screen until this request is ready and current.
      const image = await view._decodeImage(encodedPath, true, currentLoad.signal);
      this._assertCurrentLoad(currentLoad);
      // A save, relocation or edit during decoding belongs to the existing
      // document. Never discard it on behalf of an earlier navigation request.
      if (
        view.isSaving ||
        source.operationQueue.running ||
        source.pixelRevision !== previousPixels ||
        view.editor.file !== previousFile ||
        view.historyManager.getCurrentState() !== previousHistoryEntry ||
        (pending && view.editor.getFileState() !== "unmodified")
      ) {
        return false;
      }
      // Another view can change the destination while its pixels decode.
      if (
        ImageDocument.waitForSaveDestination(imagePath) ||
        ImageDocument.find(imagePath) !== destination ||
        destination?.isSaving ||
        destination?.operationQueue.running ||
        destination?.pixelRevision !== destinationRevision ||
        destination?.historyManager.getCurrentState() !== destinationEntry ||
        destination?.fileState !== destinationState
      ) {
        return false;
      }

      const imageData = view.viewport.calculateZoomForImage(image, encodedPath, {
        fit: true,
        mode: "auto",
      });
      imageData.blob = sharedPixels;
      await this.applyImageWithMetadata(
        imagePath,
        imageData,
        stats,
        Boolean(sharedPixels),
        currentLoad,
      );
      return true;
    } catch (error) {
      if (pending) throw error;
      if (!currentLoad.cancelled && !view._destroyed && error.name !== "AbortError") {
        lumine.notifications.addError(
          error.code === "ENOENT" ? "Image file not found" : "Failed to load image",
          { detail: `Path: ${imagePath}\n\n${error.message}`, persistent: true },
        );
      }
      return false;
    } finally {
      view.sources.release(encodedPath);
      currentLoad.step = null;
      currentLoad.navigation = false;
      this._finishImageLoad(currentLoad);
      // Starting navigation cancelled the original load. If we never left
      // that document, it may still need its very first image.
      const needsFirstImage = !view.loaded && view.editor.document === source;
      if (
        !view._destroyed &&
        currentLoad === this.loadingAbortController &&
        (needsFirstImage ||
          (currentLoad.deferredReloadFile && currentLoad.deferredReloadFile === view.editor.file))
      ) {
        await view.updateImageURI();
      }
    }
  }

  _applyLoadedImage(imageData, { replaceDocument = true, clearSelection = false } = {}) {
    const view = this.view;
    if (replaceDocument) this._invalidateDocumentWork();
    view.originalWidth = imageData.width;
    view.originalHeight = imageData.height;
    view.zoom = imageData.zoom;
    view.translateX = imageData.translateX;
    view.translateY = imageData.translateY;

    // Apply the source and viewport in one turn, before the next paint.
    view.setImageSource(imageData.encodedPath);
    if (imageData.blob && imageData.blob === view.editor.document.pixelBlob) {
      this.displayedPixelRevision = view.editor.document.pixelRevision;
      this.displayedDocumentGeneration = view.editor.documentGeneration;
    }
    if (replaceDocument) view.viewport.restoreCopyViewState();
    view.viewport._applyTransform();
    view.refs.image.style.display = "";
    if (clearSelection) view.setSelectionVisibility(false);
  }

  _invalidateDocumentWork() {
    const view = this.view;
    view.sources.cancelPrefetch();
    view.canvasPool.clear();
    view.selection.resetGesture();
    view.documentGeneration++;
    view.geometry.cancelOrientation();
    view.filter.cancelDeferredFilter?.();
    view.edits.invalidatePreview();
    view.refs.image.onload = null;
    view.refs.image.onerror = null;
    view.emitter.emit("will-replace-document");
  }

  applyImageWithMetadata(imagePath, imageData, stats, fromSharedPixels, currentLoad) {
    const view = this.view;
    let presented;
    view.editor.load(imagePath, () => {
      view.readOnly = path.extname(imagePath).toLowerCase() === ".svg";
      view.imageSize = stats.size;
      this.noteShownFile(imagePath, fromSharedPixels ? null : stats);
      view.viewport.zoomMode = "auto";
      view.auto = true;
      this._applyLoadedImage(imageData);
      presented = this.finishImagePresentation(currentLoad);
      this._skipNextReload = true;
      view.selection.reset();
    });
    view.emitter.emit("mouse-position", { imgX: null, imgY: null });
    return presented;
  }

  // Record the file this view just wrote, so the watcher event that write raises
  // can be told apart from a genuine external change.
  noteSelfWrite(filePath, stats) {
    this.view.lastSelfWrite = stats
      ? { path: filePath, mtimeMs: stats.mtimeMs, size: stats.size }
      : null;
  }

  isSelfWrite(filePath, stats) {
    const write = this.view.lastSelfWrite;
    return Boolean(
      write &&
      stats &&
      write.path === filePath &&
      write.mtimeMs === stats.mtimeMs &&
      write.size === stats.size,
    );
  }

  // Record the revision of the file the <img> is currently showing. Kept apart
  // from lastSelfWrite, which answers a different question — that one is about
  // a write this view made, this one about what is on screen however it got
  // there.
  noteShownFile(filePath, stats) {
    this.shownFile = stats
      ? { path: filePath, mtimeMs: stats.mtimeMs, size: stats.size, at: Date.now() }
      : null;
  }

  // The display URL belongs to this window. Compare filesystem revisions.
  isAlreadyShown(filePath, stats) {
    const shown = this.shownFile;
    // Expires, unlike lastSelfWrite. That one names a single write and costs
    // one skipped reload if it ever matched wrongly; this one is rewritten on
    // every load and cleared almost nowhere, so on a filesystem with coarse
    // timestamps a same-size rewrite inside one tick would otherwise stay
    // invisible for the life of the tab.
    return Boolean(
      shown &&
      stats &&
      shown.path === filePath &&
      shown.mtimeMs === stats.mtimeMs &&
      shown.size === stats.size &&
      Date.now() - shown.at < SHOWN_FILE_TRUST_MS,
    );
  }

  displayedBlob() {
    const view = this.view;
    // Revision numbers are local to a document. The pane can already have
    // a new document while still presenting the old image.
    const { document, documentGeneration } = view.editor;
    if (
      this.displayedDocumentGeneration !== documentGeneration ||
      this.displayedPixelRevision !== document.pixelRevision ||
      view.refs.image.src !== view.sources.current
    )
      return null;
    return document.pixelBlob;
  }

  displayedPng() {
    const blob = this.view.displayedBlob();
    return transforms.isCanvasPng(blob) ? blob : null;
  }
};
