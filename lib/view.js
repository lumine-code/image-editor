const { Emitter, CompositeDisposable } = require("lumine");
const path = require("path");
const etch = require("@lumine-code/etch");
const CanvasPool = require("./canvas-pool");
const ImageSources = require("./image-sources");

const ImageLoader = require("./image-loader");
const Viewport = require("./viewport");
const ImageBrowser = require("./image-browser");
const Toolbar = require("./toolbar");
const SelectionController = require("./selection-controller");
const EditController = require("./edit-controller");
const FilterController = require("./filter-controller");
const ImageTransforms = require("./image-transforms");
const HistoryController = require("./history-controller");
const ImageFiles = require("./image-files");
const bindWheel = require("./wheel-input");
const registerCommands = require("./view-commands");
const layout = require("./view-layout");

module.exports = class ImageEditorView {
  get navigator() {
    return this.browser.navigator;
  }

  get document() {
    return this.element?.ownerDocument ?? globalThis.document;
  }

  get window() {
    return this.document.defaultView;
  }

  get dialogs() {
    return require("./dialogs").forDocument(this.document);
  }

  get dialogsUI() {
    return (this._dialogsUI ??= new (require("./image-dialogs"))(this));
  }

  get rotationUI() {
    return (this._rotationUI ??= new (require("./rotation-dialog"))(this));
  }

  didAttachToWindow() {
    this.viewport.observeSize();
    this.filter.resume();
  }

  didChangeWindow() {
    if (this.auto) this.applyAutoZoom({ immediate: true });
    else if (this.loaded) this.updateTransform({ immediate: true });
  }

  prepareWindowChange() {
    this.selection.resetGesture();
    this._dialogsUI?.cancelAll();
    this.browser.closeTransientUI();
    const pendingTransform = this.viewport.suspend();
    this.filter.suspend();
    return { pendingTransform };
  }

  cancelWindowChange({ state } = {}) {
    if (state?.pendingTransform) this.updateTransform();
    this.filter.resume();
  }

  constructor(editor) {
    this.editor = editor;
    this.emitter = new Emitter();
    this.disposables = new CompositeDisposable();
    this.loaded = false;
    this.imageSize = 0;
    this._destroyed = false;
    this.documentGeneration = 0;
    this.readOnly = editor.getPath() && path.extname(editor.getPath()).toLowerCase() === ".svg";
    this.canvasPool = new CanvasPool(3);
    this.loader = new ImageLoader(this);
    this.viewport = new Viewport(this);
    this.browser = new ImageBrowser(this);
    this.toolbar = new Toolbar(this);
    this.selection = new SelectionController(this);
    this.edits = new EditController(this);
    this.filter = new FilterController(this);
    this.geometry = new ImageTransforms(this);
    this.history = new HistoryController(this);
    this.files = new ImageFiles(this);

    etch.initialize(this);
    // Element listeners survive pane moves. Window and gesture listeners
    // have shorter lifetimes and are owned by their respective controllers.
    this.lifetime = new this.window.AbortController();
    this.sources = new ImageSources(this.refs.image);
    this.disposables.add(require("./main").registerView(this));
    this.toolbar.installIndicator();
    this.refs.image.style.display = "none";
    this.refs.image.style.willChange = "transform";
    // The stylesheet hides the selection box, but getSelectionArea reads the
    // inline style, which starts empty and so read as "a selection is up" —
    // one of zero size, which every filter then refused as invalid. State it
    // inline so it agrees with the stylesheet and with selectionVisible.
    this.refs.selectionBox.style.display = "none";
    this.toolbar.updateHistoryButtonState();
    this.updateImageURI();

    this._setupDisposables();
    this.toolbar.bind();
    bindWheel(this);
    this.viewport.observeSize();
    this.selection.bind();
    this.browser.bind();
    this.disposables.add(lumine.views.addWindowParticipant(this.element, this));
  }

  _setupDisposables() {
    this.loader.subscribe();
    this.disposables.add(this.editor.onDidChangeHistory(() => this.emitter.emit("did-update")));
    this.disposables.add(
      this.editor.onDidChangeOperations(() => this.toolbar.updateOperationIndicator()),
    );
    registerCommands(this);
    this.disposables.add(
      this.onDidUpdate(() => {
        this.toolbar.updateHistoryButtonState();
        lumine.commands.invalidateAvailability();
      }),
      this.emitter.on("selection-visibility-changed", () =>
        lumine.commands.invalidateAvailability(),
      ),
    );
  }

  onDidLoad(callback) {
    return this.emitter.on("did-load", callback);
  }

  onMousePosition(callback) {
    return this.emitter.on("mouse-position", callback);
  }

  onDidUpdate(callback) {
    return this.emitter.on("did-update", callback);
  }

  update() {}

  setImageSource(url, options) {
    this.loader.displayedPixelRevision = null;
    return this.sources.set(url, options);
  }

  pinImageUrl(url) {
    this.sources.pin(url);
  }

  unpinImageUrl(url) {
    this.sources.unpin(url);
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.lifetime.abort();
    this.editor.document.operationQueue.discardInvalid();
    this.toolbar.updateHistoryButtonState();
    this.browser.dispose();
    this.loader.dispose();
    this._dialogsUI?.cancelAll();
    this.viewport.dispose();
    this.disposables.dispose();
    this.emitter.dispose();
    this.sources.dispose();
    // The view registry can keep the root while a consumer holds a closed
    // item. Let Etch retire its refs before dropping the detached subtree.
    const root = this.element;
    void etch.destroy(this).then(() => root.replaceChildren());
  }

  render() {
    return layout();
  }

  getPooledCanvas(width, height) {
    return this.canvasPool.getCanvas(width, height);
  }

  captureSnapshotPixels(maxDimension = Infinity) {
    const image = this.refs.image;
    if (!this.loaded || !image.naturalWidth || !image.naturalHeight) return null;
    const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = this.getPooledCanvas(width, height);
    return new Promise((resolve, reject) => {
      try {
        canvas.getContext("2d").drawImage(image, 0, 0, width, height);
        canvas.toBlob((blob) => {
          this.returnCanvasToPool(canvas);
          resolve(blob);
        });
      } catch (error) {
        this.returnCanvasToPool(canvas);
        reject(error);
      }
    });
  }

  returnCanvasToPool(canvas) {
    if (this._destroyed || this.element.style.display === "none") canvas.width = canvas.height = 0;
    else this.canvasPool.returnCanvas(canvas);
  }

  // Public view properties follow their owner across navigation and pane moves.
  get historyManager() {
    return this.editor.document.historyManager;
  }
  get isSaving() {
    return this.editor.document.isSaving;
  }
  set isSaving(value) {
    this.editor.document.setSaving(value);
  }
  get lastSelfWrite() {
    return this.editor.document.lastSelfWrite;
  }
  set lastSelfWrite(value) {
    this.editor.document.lastSelfWrite = value;
  }
  get levels() {
    return this.zoomController.levels;
  }
  get zoom() {
    return this.zoomController.zoom;
  }
  set zoom(value) {
    this.zoomController.zoom = value;
  }
  get translateX() {
    return this.zoomController.translateX;
  }
  set translateX(value) {
    this.zoomController.translateX = value;
  }
  get translateY() {
    return this.zoomController.translateY;
  }
  set translateY(value) {
    this.zoomController.translateY = value;
  }
  get auto() {
    return this.zoomController.auto;
  }
  set auto(value) {
    this.zoomController.auto = value;
    if (!value) this.viewport.zoomMode = null;
    else if (!this.viewport.zoomMode) this.viewport.zoomMode = "auto";
    this.toolbar.updateZoomButtonState();
  }
  get loadingAbortController() {
    return this.loader.loadingAbortController;
  }
  set loadingAbortController(value) {
    this.loader.loadingAbortController = value;
  }
  get largeImageThreshold() {
    return this.loader.largeImageThreshold;
  }
  get shownFile() {
    return this.loader.shownFile;
  }
  set shownFile(value) {
    this.loader.shownFile = value;
  }
  get displayedPixelRevision() {
    return this.loader.displayedPixelRevision;
  }
  get transformFrame() {
    return this.viewport.transformFrame;
  }
  get transformMotion() {
    return this.viewport.transformMotion;
  }
  get renderedTransform() {
    return this.viewport.renderedTransform;
  }
  get reducedMotion() {
    return this.viewport.reducedMotion;
  }
  set reducedMotion(value) {
    this.viewport.reducedMotion = value;
  }
  get resizeObserver() {
    return this.viewport.resizeObserver;
  }
  get zoomMode() {
    return this.viewport.zoomMode;
  }
  set zoomMode(value) {
    this.viewport.zoomMode = value;
  }
  get zoomController() {
    return this.viewport.zoomController;
  }
  get lastNavigationTime() {
    return this.browser.lastNavigationTime;
  }
  set lastNavigationTime(value) {
    this.browser.lastNavigationTime = value;
  }
  get fileListView() {
    return this.browser.fileListView;
  }
  get imagePositionCommit() {
    return this.browser.imagePositionCommit;
  }
  get zoomMenu() {
    return this.toolbar.zoomMenu;
  }
  get selectionStartImg() {
    return this.selection.selectionStartImg;
  }
  set selectionStartImg(value) {
    this.selection.selectionStartImg = value;
  }
  get selectionEndImg() {
    return this.selection.selectionEndImg;
  }
  set selectionEndImg(value) {
    this.selection.selectionEndImg = value;
  }
  get selectionVisible() {
    return this.selection.selectionVisible;
  }
  set selectionVisible(value) {
    this.selection.selectionVisible = value;
  }
  get selectionRevision() {
    return this.selection.selectionRevision;
  }
  set selectionRevision(value) {
    this.selection.selectionRevision = value;
  }
  get mouseHandler() {
    return this.selection.mouseHandler;
  }
  get pixelSyncPromise() {
    return this.edits.pixelSyncPromise;
  }
  get deferredFilterRun() {
    return this.filter.deferredFilterRun;
  }
  get filterInProgress() {
    return this.filter.filterInProgress;
  }
  get autoRotateController() {
    return this.geometry.autoRotateController;
  }
  get activeDialogs() {
    return this._dialogsUI?.activeDialogs;
  }

  // Keep the command, service and pane item API on the view prototype.
  // ImageDialogs
  registerDialog(cancel) {
    return this.dialogsUI.registerDialog(cancel);
  }
  showAdjustmentDialog(title, sliders, getSelectionArea, apply, emitter, previewOptions) {
    return this.dialogsUI.showAdjustmentDialog(
      title,
      sliders,
      getSelectionArea,
      apply,
      emitter,
      previewOptions,
    );
  }
  showResizeDialog() {
    return this.dialogsUI.showResizeDialog();
  }
  showRotateAngleDialog() {
    return this.dialogsUI.showRotateAngleDialog();
  }
  showBrightnessContrastDialog() {
    return this.dialogsUI.showBrightnessContrastDialog();
  }
  showSaturationDialog() {
    return this.dialogsUI.showSaturationDialog();
  }
  showHueShiftDialog() {
    return this.dialogsUI.showHueShiftDialog();
  }
  showPosterizeDialog() {
    return this.dialogsUI.showPosterizeDialog();
  }
  showGrayscaleDialog() {
    return this.dialogsUI.showGrayscaleDialog();
  }
  showBlurDialog() {
    return this.dialogsUI.showBlurDialog();
  }
  showSharpenDialog() {
    return this.dialogsUI.showSharpenDialog();
  }

  // SelectionController
  _normalizeSelection() {
    return this.selection._normalizeSelection();
  }
  _checkSelectionSize() {
    return this.selection._checkSelectionSize();
  }
  updateSelectionBox(translateX, translateY, zoom) {
    return this.selection.updateSelectionBox(translateX, translateY, zoom);
  }
  hideSelection() {
    return this.selection.hideSelection();
  }
  getSelectionArea() {
    return this.selection.getSelectionArea();
  }
  getFilterArea() {
    return this.selection.getFilterArea();
  }
  setSelectionVisibility(visible) {
    return this.selection.setSelectionVisibility(visible);
  }
  cropToSelection() {
    if (this.readOnly) return;
    return this.selection.cropToSelection();
  }
  resizeCanvasToSelection() {
    if (this.readOnly) return;
    return this.selection.resizeCanvasToSelection();
  }
  copySelectionToClipboard() {
    return this.selection.copySelectionToClipboard();
  }
  autoSelect(borderPercent) {
    return this.selection.autoSelect(borderPercent);
  }
  selectAll() {
    return this.selection.selectAll();
  }
  selectVisibleArea() {
    return this.selection.selectVisibleArea();
  }

  // ImageLoader
  updateImageURI(options) {
    return this.loader.updateImageURI(options);
  }
  _decodeImage(imageUrl, decodeBeforeDisplay, signal) {
    return this.loader._decodeImage(imageUrl, decodeBeforeDisplay, signal);
  }
  loadImageFromNavigation(imagePath, options) {
    return this.loader.loadImageFromNavigation(imagePath, options);
  }
  isSelfWrite(filePath, stats) {
    return this.loader.isSelfWrite(filePath, stats);
  }
  displayedBlob() {
    return this.loader.displayedBlob();
  }
  displayedPng() {
    return this.loader.displayedPng();
  }

  // Viewport
  capturePaneViewState() {
    return this.viewport.capturePaneViewState();
  }
  updateTransform(options) {
    return this.viewport.updateTransform(options);
  }
  get interactionViewport() {
    return this.viewport.interactionViewport;
  }
  interruptSmoothTransform() {
    return this.viewport.interruptSmoothTransform();
  }
  updateTransformSmooth(duration, deadline) {
    return this.viewport.updateTransformSmooth(duration, deadline);
  }
  _renderTransform(translateX, translateY, zoom) {
    return this.viewport._renderTransform(translateX, translateY, zoom);
  }
  centerImage(options) {
    return this.viewport.centerImage(options);
  }
  zoomToMousePosition(newZoom, event, options) {
    return this.viewport.zoomToMousePosition(newZoom, event, options);
  }
  zoomToCenterPoint(newZoom, options) {
    return this.viewport.zoomToCenterPoint(newZoom, options);
  }
  applyAutoZoom(options) {
    return this.viewport.applyAutoZoom(options);
  }
  zoomToFit(options) {
    return this.viewport.zoomToFit(options);
  }
  canSetZoomPreset(detail) {
    return this.viewport.canSetZoomPreset(detail);
  }
  setZoomPreset(detail) {
    return this.viewport.setZoomPreset(detail);
  }
  zoomToSelection(options) {
    return this.viewport.zoomToSelection(options);
  }
  zoomOut() {
    return this.viewport.zoomOut();
  }
  zoomIn() {
    return this.viewport.zoomIn();
  }
  zoomPreviousLevel() {
    return this.viewport.zoomPreviousLevel();
  }
  zoomNextLevel() {
    return this.viewport.zoomNextLevel();
  }
  resetZoom() {
    return this.viewport.resetZoom();
  }
  disableAutoZoom() {
    return this.viewport.disableAutoZoom();
  }
  scrollUp() {
    return this.viewport.scrollUp();
  }
  scrollDown() {
    return this.viewport.scrollDown();
  }
  scrollLeft() {
    return this.viewport.scrollLeft();
  }
  scrollRight() {
    return this.viewport.scrollRight();
  }
  pageUp() {
    return this.viewport.pageUp();
  }
  pageDown() {
    return this.viewport.pageDown();
  }
  scrollToTop() {
    return this.viewport.scrollToTop();
  }
  scrollToBottom() {
    return this.viewport.scrollToBottom();
  }

  // EditController
  runImageEdit(label, run) {
    return this.edits.runImageEdit(label, run);
  }
  runImageOperation(label, run, options) {
    return this.edits.runImageOperation(label, run, options);
  }
  commitCanvas(canvas, options) {
    return this.edits.commitCanvas(canvas, options);
  }
  prepareCanvasEdit(recordHistory, source, viewport) {
    return this.edits.prepareCanvasEdit(recordHistory, source, viewport);
  }
  applyCanvas(canvas, options) {
    return this.edits.applyCanvas(canvas, options);
  }
  displayOperationImage(data, isCurrent, clearSelection) {
    return this.edits.displayOperationImage(data, isCurrent, clearSelection);
  }

  // Toolbar
  _syncZoomControls() {
    return this.toolbar._syncZoomControls();
  }

  // ImageBrowser
  nextImage() {
    return this.browser.nextImage();
  }
  previousImage() {
    return this.browser.previousImage();
  }
  showBoundaryOverlay(direction) {
    return this.browser.showBoundaryOverlay(direction);
  }
  firstImage() {
    return this.browser.firstImage();
  }
  lastImage() {
    return this.browser.lastImage();
  }
  getFileList() {
    return this.browser.getFileList();
  }
  refreshImagePosition() {
    return this.browser.refreshImagePosition();
  }
  canNavigateImage(action) {
    return this.browser.canNavigateImage(action);
  }
  canStepImage(direction) {
    return this.browser.canStepImage(direction);
  }
  showFileList() {
    return this.browser.showFileList();
  }

  // FilterController
  blurImage(blurLevel) {
    return this.filter.blurImage(blurLevel);
  }
  sharpenImage(strength) {
    return this.filter.sharpenImage(strength);
  }
  applyGrayscale(amount) {
    return this.filter.applyGrayscale(amount);
  }
  invertColors() {
    return this.filter.invertColors();
  }
  applySepia() {
    return this.filter.applySepia();
  }
  applyBrightnessContrast(brightness, contrast) {
    return this.filter.applyBrightnessContrast(brightness, contrast);
  }
  applySaturation(saturation) {
    return this.filter.applySaturation(saturation);
  }
  applyHueShift(hueShift) {
    return this.filter.applyHueShift(hueShift);
  }
  applyPosterize(levels) {
    return this.filter.applyPosterize(levels);
  }
  autoAdjustColors() {
    return this.filter.autoAdjustColors();
  }
  runFilterOperation(options) {
    return this.filter.runFilterOperation(options);
  }

  // ImageTransforms
  autoRotate() {
    return this.geometry.autoRotate();
  }
  rotate(degrees) {
    return this.geometry.rotate(degrees);
  }
  rotateInOperation(degrees, operation) {
    return this.geometry.rotateInOperation(degrees, operation);
  }
  freeRotate(degrees, trim, options) {
    return this.geometry.freeRotate(degrees, trim, options);
  }
  flipHorizontal() {
    return this.geometry.flipHorizontal();
  }
  flipVertical() {
    return this.geometry.flipVertical();
  }
  resizeImage(newWidth, newHeight) {
    return this.geometry.resizeImage(newWidth, newHeight);
  }

  // ImageFiles
  save() {
    return this.files.save();
  }
  saveWithPreflight(beforeSave, options) {
    return this.files.saveWithPreflight(beforeSave, options);
  }
  saveImage(destination) {
    return this.files.saveImage(destination);
  }
  copyPathToClipboard() {
    return this.files.copyPathToClipboard();
  }
  copyProjectPathToClipboard() {
    return this.files.copyProjectPathToClipboard();
  }

  // HistoryController
  historyViewport() {
    return this.history.historyViewport();
  }
  encodeHistoryFrame(canvas, viewport, history, release) {
    return this.history.encodeHistoryFrame(canvas, viewport, history, release);
  }
  saveToHistory() {
    return this.history.saveToHistory();
  }
  isModified() {
    return this.history.isModified();
  }
  undo() {
    return this.history.undo();
  }
  redo() {
    return this.history.redo();
  }

  // RotationDialog
  showFreeRotateDialog() {
    return this.rotationUI.showFreeRotateDialog();
  }
  applyRotatePreview(originalSrc, originalWidth, originalHeight, angle, expand, isCurrent) {
    return this.rotationUI.applyRotatePreview(
      originalSrc,
      originalWidth,
      originalHeight,
      angle,
      expand,
      isCurrent,
    );
  }
  restoreOriginalImage(
    originalSrc,
    originalWidth,
    originalHeight,
    originalZoom,
    originalTranslateX,
    originalTranslateY,
    originalAuto,
    originalZoomMode,
  ) {
    return this.rotationUI.restoreOriginalImage(
      originalSrc,
      originalWidth,
      originalHeight,
      originalZoom,
      originalTranslateX,
      originalTranslateY,
      originalAuto,
      originalZoomMode,
    );
  }
};
