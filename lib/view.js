/**
 * ImageEditorView - Main view component for the image editor
 * Orchestrates all modules for image editing functionality
 */

const fs = require("fs");
const path = require("path");
const { AnimationFrame, Emitter, CompositeDisposable, Disposable } = require("lumine");
const etch = require("@lumine-code/etch");
const $ = etch.dom;

// Import modular components
const filters = require("./filters");
const canvasFilters = require("./canvas-filters");
const transforms = require("./transforms");
const dialogUtils = require("./dialogs");
const fileOps = require("./file-ops");
const ImageDocument = require("./document");
const ImageNavigator = require("./navigation");
const selection = require("./selection");
const CanvasPool = require("./canvas-pool");
const preview = require("./canvas-preview");
const ZoomController = require("./zoom-controller");
const MouseEventHandler = require("./view-mouse");
const OperationIndicator = require("./operation-indicator");
const paths = require("./paths");
const firstPaint = require("./first-paint");

const imageControlButton = (ref, label, glyph) =>
  $.button({ className: "btn", type: "button", ref, "aria-label": label }, glyph);

/** Only a blob: URL holds a reference that has to be handed back. */
/**
 * How long the record of what is on screen is taken at face value.
 *
 * Long enough to absorb the burst of watcher events one write raises, short
 * enough that a rewrite the timestamps cannot tell apart is picked up on the
 * next event rather than never.
 */
const SHOWN_FILE_TRUST_MS = 5000;
const MAX_ORIENTATION_IMAGE_DIMENSION = 4096;
const MIN_ORIENTATION_CONFIDENCE = 15;
const ASYNC_TRANSFORM_PIXELS = 4_000_000;
const PREDECODE_PIXELS = 4_000_000;

const isBlobUrl = (url) => typeof url === "string" && url.startsWith("blob:");

/**
 * toBlob arguments for a history frame: lossless unless it is a compact one.
 *
 * WebP rather than JPEG for the compact case, because JPEG carries no alpha
 * and composites what it cannot keep onto black — so undoing past a compressed
 * frame of an image with transparency brought back a black background. WebP is
 * lossy and keeps alpha, and compresses better besides. A platform that cannot
 * encode it hands back null, which the caller falls back from.
 */
const encodingFor = (entry) => (entry.compact ? ["image/webp", 0.92] : ["image/png"]);

module.exports = class ImageEditorView {
  get document() {
    return this.element?.ownerDocument ?? globalThis.document;
  }
  get window() {
    return this.document.defaultView;
  }

  get dialogs() {
    return dialogUtils.forDocument(this.document);
  }

  didAttachToWindow() {
    this._bindResizeObserver();
    if (this.deferredFilterRun) this.scheduleDeferredFilter();
  }

  didChangeWindow() {
    if (this.auto) this.applyAutoZoom({ immediate: true });
    else if (this.loaded) this.updateTransform({ immediate: true });
  }

  _bindResizeObserver() {
    this.resizeObserver?.disconnect();
    this.reducedMotion = null;
    this.resizeObserver = new this.window.ResizeObserver(() => {
      // ResizeObserver runs before paint, after this frame's animation callbacks.
      // Deferring the transform again would paint the old viewport for one frame.
      if (this.auto && this.originalWidth && this.originalHeight) {
        // The pane can finish resizing before the displayed image finishes
        // decoding. Its intrinsic size is already known at presentation time.
        if (this.loaded) this.applyAutoZoom({ immediate: true });
        else if (this.element.offsetHeight) {
          Object.assign(this, this.fittedViewport(this.originalWidth, this.originalHeight));
          this._applyTransform();
        }
      } else if (this.renderedTransform && this.frameRatio !== this.window.devicePixelRatio) {
        const { translateX, translateY, zoom } = this.renderedTransform;
        this._renderFrame(translateX, translateY, zoom);
      }
    });
    this.resizeObserver.observe(this.refs.imageContainer);
  }

  prepareWindowChange() {
    this.mouseHandler.reset();
    for (const cancel of [...(this.activeDialogs ?? [])]) cancel();
    this.clearBoundaryOverlay();
    this.fileListView?.destroy();
    this.fileListView = null;
    const pendingTransform = this.transformFrame.pending;
    this.transformFrame.cancel();
    this.transformMotion = null;
    this.deferredFilterFrame.cancel();
    return { pendingTransform };
  }

  cancelWindowChange({ state } = {}) {
    if (state?.pendingTransform) this.updateTransform();
    if (this.deferredFilterRun) this.scheduleDeferredFilter();
  }

  registerDialog(cancel) {
    this.activeDialogs ??= new Set();
    this.activeDialogs.add(cancel);
    return new Disposable(() => this.activeDialogs.delete(cancel));
  }

  showAdjustmentDialog(title, sliders, getSelectionArea, apply, emitter, previewOptions = null) {
    return this.dialogs.showAdjustmentDialog(
      title,
      sliders,
      getSelectionArea,
      apply,
      emitter,
      previewOptions,
      (cancel) => this.registerDialog(cancel),
    );
  }

  scheduleDeferredFilter() {
    this.deferredFilterFrame.schedule(this.window, () => {
      if (--this.deferredFilterFramesLeft > 0) return this.scheduleDeferredFilter();
      this.deferredFilterRun();
    });
  }

  constructor(editor) {
    this.editor = editor;
    this.emitter = new Emitter();
    this.transformFrame = new AnimationFrame();
    this.deferredFilterFrame = new AnimationFrame();
    this.disposables = new CompositeDisposable(this.transformFrame, this.deferredFilterFrame);
    this.imageSize = 0;
    this.loaded = false;
    this.navigationConfirmationPending = false;
    this.selectionStartImg = { x: 0, y: 0 };
    this.selectionEndImg = { x: 0, y: 0 };
    this.selectionVisible = false;
    this.selectionRevision = 0;
    Object.defineProperty(this, "isSaving", {
      get: () => this.editor.document.isSaving,
      set: (value) => {
        this.editor.document.setSaving(value);
      },
    });
    Object.defineProperty(this, "lastSelfWrite", {
      get: () => this.editor.document.lastSelfWrite,
      set: (value) => {
        this.editor.document.lastSelfWrite = value;
      },
    });
    this.shownFile = null;
    this._displayUrl = null;
    this._ownedImageUrl = null;
    this._pinnedImageUrls = new Set();
    this._destroyed = false;
    this.documentGeneration = 0;
    this.readOnly = editor.getPath() && path.extname(editor.getPath()).toLowerCase() === ".svg";

    // Initialize modular components
    this.canvasPool = new CanvasPool(3);
    this.zoomController = new ZoomController();
    this.zoomMode = "auto";
    this.mouseHandler = new MouseEventHandler(this);

    // Expose zoom/translate for compatibility
    Object.defineProperty(this, "zoom", {
      get: () => this.zoomController.zoom,
      set: (value) => {
        this.zoomController.zoom = value;
      },
    });
    Object.defineProperty(this, "translateX", {
      get: () => this.zoomController.translateX,
      set: (value) => {
        this.zoomController.translateX = value;
      },
    });
    Object.defineProperty(this, "translateY", {
      get: () => this.zoomController.translateY,
      set: (value) => {
        this.zoomController.translateY = value;
      },
    });
    Object.defineProperty(this, "auto", {
      get: () => this.zoomController.auto,
      set: (value) => {
        this.zoomController.auto = value;
        if (!value) this.zoomMode = null;
        else if (!this.zoomMode) this.zoomMode = "auto";
        this.updateZoomButtonState();
      },
    });
    Object.defineProperty(this, "levels", {
      get: () => this.zoomController.levels,
    });

    // Initialize history manager
    Object.defineProperty(this, "historyManager", {
      get: () => this.editor.document.historyManager,
    });
    this._syncHistoryLimits();

    // Initialize navigator
    this.navigator = new ImageNavigator({
      extensions: paths.NAVIGABLE_EXTENSIONS,
      listDirectoryFiles: (directory) => require("./main").listDirectoryFiles(directory),
      watchDirectory: (directory, callback) =>
        require("./main").watchDirectory(directory, callback),
    });

    // Performance optimizations - cache config values
    this.lastWheelTime = 0;
    this.wheelDebounceDelay = lumine.config.get("image-editor.wheelNavigationDelay") || 150;
    this.largeImageThreshold =
      (lumine.config.get("image-editor.largeImageThreshold") || 2) * 1024 * 1024;

    etch.initialize(this);
    this.disposables.add(require("./main").registerView(this));
    this.operationIndicator = new OperationIndicator({
      element: this.refs.loadingSpinner,
      button: this.refs.operationCancelButton,
      badge: this.refs.operationQueueBadge,
      tooltips: lumine.tooltips,
      focusTarget: this.element,
      cancel: () => this.editor.document.operationQueue.cancel(),
    });
    this.disposables.add(this.operationIndicator);
    this.updateOperationIndicator();

    this.refs.image.style.display = "none";
    this.refs.image.style.willChange = "transform";
    // The stylesheet hides the selection box, but getSelectionArea reads the
    // inline style, which starts empty and so read as "a selection is up" —
    // one of zero size, which every filter then refused as invalid. State it
    // inline so it agrees with the stylesheet and with selectionVisible.
    this.refs.selectionBox.style.display = "none";
    this.updateHistoryButtonState();
    this.updateImageURI();

    this._setupDisposables();
    this._setupTooltips();
    this._setupEventListeners();
    this._setupZoomControl();
    this._setupImagePosition();
    this.setupResizeHandles();
    this.disposables.add(lumine.views.addWindowParticipant(this.element, this));
  }

  _setupDisposables() {
    // Debounced reload for external file changes (wait for file to be fully written)
    const debouncedReload = () => {
      // Internal navigation calls updateImageURI directly after replacing the editor file.
      // Skip the extra delayed reload from the editor's did-replace-file event.
      if (this._skipNextReload) {
        this._skipNextReload = false;
        return;
      }
      if (this.reloadTimeout) clearTimeout(this.reloadTimeout);
      this.reloadTimeout = setTimeout(() => this.updateImageURI(), 500);
    };
    this.disposables.add(
      this.editor.onDidReplaceFile(() => {
        this.updateOperationIndicator();
        debouncedReload();
      }),
    );
    this.disposables.add(this.editor.onDidChange(debouncedReload));
    this.disposables.add(
      this.editor.onDidChangePixels((state) => {
        if (state.source !== this.editor) this.trackPixelSync(this.applySharedPixels(state));
      }),
    );
    this.disposables.add(this.editor.onDidChangeHistory(() => this.emitter.emit("did-update")));
    this.disposables.add(this.editor.onDidChangeOperations(() => this.updateOperationIndicator()));
    this.disposables.add(
      lumine.commands.add(
        this.element,
        require("./command-availability")(this, {
          "image-editor:reload": {
            description: "Read the image from disk again, discarding edits.",
            didDispatch: () => this.updateImageURI({ force: true }),
          },
          "image-editor:zoom-in": () => this.zoomIn(),
          "image-editor:zoom-out": () => this.zoomOut(),
          "image-editor:zoom-100": {
            isAvailable: () => this.canSetZoomPreset({ scale: 1 }),
            didDispatch: () => this.resetZoom(),
          },
          "image-editor:automatic-zoom": {
            description: "Fit the image automatically, respecting the auto zoom limit.",
            isAvailable: () => this.canSetZoomPreset({ mode: "auto" }),
            didDispatch: () => this.setZoomPreset({ mode: "auto" }),
          },
          "image-editor:zoom-to-selection": {
            description: "Zoom until the selected area fills the view.",
            didDispatch: () => this.zoomToSelection(),
          },
          "image-editor:center": {
            description: "Put the image back in the middle of the view.",
            didDispatch: () => this.centerImage(),
          },
          "image-editor:list": {
            description: "Search image filenames in this folder and open one.",
            didDispatch: () => this.showFileList(),
          },
          "image-editor:next-image": {
            description: "Open the next image in this folder.",
            didDispatch: () => this.nextImage(),
          },
          "image-editor:previous-image": {
            description: "Open the previous image in this folder.",
            didDispatch: () => this.previousImage(),
          },
          "image-editor:first-image": {
            description: "Open the first image in this folder.",
            didDispatch: () => this.firstImage(),
          },
          "image-editor:last-image": {
            description: "Open the last image in this folder.",
            didDispatch: () => this.lastImage(),
          },
          "core:cancel": () => this.hideSelection(),
          "core:move-up": () => this.scrollUp(),
          "core:move-down": () => this.scrollDown(),
          "core:move-left": () => this.scrollLeft(),
          "core:move-right": () => this.scrollRight(),
          "core:page-up": () => this.pageUp(),
          "core:page-down": () => this.pageDown(),
          "core:move-to-top": () => this.scrollToTop(),
          "core:move-to-bottom": () => this.scrollToBottom(),
          "image-editor:crop-to-selection": {
            description: "Throw away everything outside the selection.",
            didDispatch: () => this.cropToSelection(),
          },
          "image-editor:resize-canvas-to-selection": {
            description: "Make the selection the canvas, adding transparent space where needed.",
            didDispatch: () => this.resizeCanvasToSelection(),
          },
          "image-editor:blur-light": {
            description: "Blur the image a little.",
            didDispatch: () => this.blurImage(6),
          },
          "image-editor:blur-medium": {
            description: "Blur the image moderately.",
            didDispatch: () => this.blurImage(12),
          },
          "image-editor:blur-strong": {
            description: "Blur the image heavily.",
            didDispatch: () => this.blurImage(20),
          },
          "image-editor:blur": {
            description: "Blur the image by an amount you choose.",
            didDispatch: () => this.runImageOperation("Blur", () => this.showBlurDialog()),
          },
          "image-editor:auto-rotate": {
            description: "Turn the image so its text reads upright.",
            didDispatch: () => this.autoRotate(),
          },
          "image-editor:rotate-90-cw": {
            description: "Turn the image a quarter turn clockwise.",
            didDispatch: () => this.rotate(90),
          },
          "image-editor:rotate-90-ccw": {
            description: "Turn the image a quarter turn anticlockwise.",
            didDispatch: () => this.rotate(-90),
          },
          "image-editor:rotate-180": {
            description: "Turn the image upside down.",
            didDispatch: () => this.rotate(180),
          },
          "image-editor:rotate-free": {
            description: "Turn the image by an angle you type.",
            didDispatch: () =>
              this.runImageOperation("Rotate Image", () => this.showRotateAngleDialog()),
          },
          "image-editor:flip-horizontal": {
            description: "Mirror the image left to right.",
            didDispatch: () => this.flipHorizontal(),
          },
          "image-editor:flip-vertical": {
            description: "Mirror the image top to bottom.",
            didDispatch: () => this.flipVertical(),
          },
          "image-editor:resize": {
            description: "Scale the image to a size you type.",
            didDispatch: () =>
              this.runImageOperation("Resize Image", () => this.showResizeDialog()),
          },
          "image-editor:grayscale": {
            description: "Drop the colour, leaving the image in greys.",
            didDispatch: () =>
              this.runImageOperation("Grayscale", () => this.showGrayscaleDialog()),
          },
          "image-editor:invert-colors": {
            description: "Replace every colour with its opposite.",
            didDispatch: () => this.invertColors(),
          },
          "image-editor:sepia": {
            description: "Tint the image the brown of an old photograph.",
            didDispatch: () => this.applySepia(),
          },
          "image-editor:sharpen-light": {
            description: "Sharpen the image a little.",
            didDispatch: () => this.sharpenImage(0.5),
          },
          "image-editor:sharpen-medium": {
            description: "Sharpen the image moderately.",
            didDispatch: () => this.sharpenImage(1.0),
          },
          "image-editor:sharpen-strong": {
            description: "Sharpen the image heavily.",
            didDispatch: () => this.sharpenImage(1.5),
          },
          "image-editor:sharpen": {
            description: "Sharpen the image by an amount you choose.",
            didDispatch: () => this.runImageOperation("Sharpen", () => this.showSharpenDialog()),
          },
          "image-editor:brightness-contrast": {
            description: "Adjust the image's brightness and contrast together.",
            didDispatch: () =>
              this.runImageOperation("Brightness / Contrast", () =>
                this.showBrightnessContrastDialog(),
              ),
          },
          "image-editor:saturation": {
            description: "Adjust how strong the image's colours are.",
            didDispatch: () =>
              this.runImageOperation("Saturation", () => this.showSaturationDialog()),
          },
          "image-editor:hue-shift": {
            description: "Rotate every colour around the hue wheel.",
            didDispatch: () => this.runImageOperation("Hue Shift", () => this.showHueShiftDialog()),
          },
          "image-editor:posterize": {
            description: "Reduce the image to a few flat levels per channel.",
            didDispatch: () =>
              this.runImageOperation("Posterize", () => this.showPosterizeDialog()),
          },
          "image-editor:auto-adjust-colors": {
            description: "Stretch the levels so the image uses the full range.",
            didDispatch: () => this.autoAdjustColors(),
          },
          "image-editor:copy-selection": {
            description: "Copy the selected area of the image to the clipboard.",
            didDispatch: () => this.copySelectionToClipboard(),
          },
          "image-editor:copy-path": {
            description: "Copy this image's full path from the filesystem root.",
            didDispatch: () => this.copyPathToClipboard(),
          },
          "image-editor:copy-project-path": {
            description: "Copy this image's path relative to the project root.",
            didDispatch: () => this.copyProjectPathToClipboard(),
          },
          "image-editor:auto-select": {
            description: "Select the image's content, trimming the flat border away.",
            didDispatch: () => this.autoSelect(),
          },
          "image-editor:auto-select-with-border": {
            description: "Select the content and keep a margin of the border.",
            didDispatch: () => this.autoSelect(2),
          },
          "image-editor:select-all": {
            description: "Select the whole of the image.",
            didDispatch: () => this.selectAll(),
          },
          "image-editor:select-visible-area": {
            description: "Select just the part of the image now on screen.",
            didDispatch: () => this.selectVisibleArea(),
          },
          "image-editor:undo": () => this.undo(),
          "image-editor:redo": () => this.redo(),
          "image-editor:hide-selection": {
            description: "Clear the selection without changing the image.",
            didDispatch: () =>
              this.runImageOperation("Clear Selection", () => this.hideSelection()),
          },
        }),
      ),
    );

    this.disposables.add(
      this.onDidUpdate(() => {
        this.updateHistoryButtonState();
        lumine.commands.invalidateAvailability();
      }),
      this.emitter.on("selection-visibility-changed", () =>
        lumine.commands.invalidateAvailability(),
      ),
    );

    // Config observers for cached values
    this.disposables.add(
      lumine.config.onDidChange("image-editor.wheelNavigationDelay", ({ newValue }) => {
        this.wheelDebounceDelay = newValue || 150;
      }),
      lumine.config.onDidChange("image-editor.largeImagePixelThreshold", () =>
        this._syncHistoryLimits(),
      ),
      lumine.config.onDidChange("image-editor.maxHistorySize", () => this._syncHistoryLimits()),
      lumine.config.onDidChange("image-editor.largeImageThreshold", ({ newValue }) => {
        this.largeImageThreshold = (newValue || 2) * 1024 * 1024;
      }),
    );
  }

  _setupTooltips() {
    const tooltips = [
      [
        this.refs.firstImageButton,
        {
          title: "Navigate to the first image in the current directory",
          keyBindingCommand: "image-editor:first-image",
        },
      ],
      [
        this.refs.prevImageButton,
        {
          title: "Navigate to the previous image",
          keyBindingCommand: "image-editor:previous-image",
        },
      ],
      [this.refs.undoButton, { title: "Undo last change", keyBindingCommand: "image-editor:undo" }],
      [
        this.refs.redoButton,
        { title: "Redo last undone change", keyBindingCommand: "image-editor:redo" },
      ],
      [
        this.refs.nextImageButton,
        { title: "Navigate to the next image", keyBindingCommand: "image-editor:next-image" },
      ],
      [
        this.refs.lastImageButton,
        {
          title: "Navigate to the last image in the current directory",
          keyBindingCommand: "image-editor:last-image",
        },
      ],
      [
        this.refs.zoomOutButton,
        { title: "Decrease zoom level", keyBindingCommand: "image-editor:zoom-out" },
      ],
      [
        this.refs.zoomToFitButton,
        {
          title:
            "Edit zoom percentage. Middle-click for Automatic Zoom. Right-click for zoom levels.",
          keyBindingCommand: "image-editor:automatic-zoom",
        },
      ],
      [
        this.refs.zoomInButton,
        { title: "Increase zoom level", keyBindingCommand: "image-editor:zoom-in" },
      ],
    ];

    tooltips.forEach(([element, options]) => {
      this.disposables.add(lumine.tooltips.add(element, options));
    });
  }

  _setupEventListeners() {
    const buttonHandlers = [
      [this.refs.zoomInButton, "click", () => this.zoomIn()],
      [this.refs.zoomOutButton, "click", () => this.zoomOut()],
      [this.refs.undoButton, "click", () => this.undo()],
      [this.refs.redoButton, "click", () => this.redo()],
      [this.refs.prevImageButton, "click", () => this.previousImage()],
      [this.refs.firstImageButton, "click", () => this.firstImage()],
      [this.refs.nextImageButton, "click", () => this.nextImage()],
      [this.refs.lastImageButton, "click", () => this.lastImage()],
    ];

    buttonHandlers.forEach(([element, event, handler]) => {
      const handleMouseDown = (event) => event.preventDefault();
      const handleClick = (event) => {
        const keyboardActivation = event.detail === 0 && this.document.activeElement === element;
        handler(event);
        if (!keyboardActivation) this.element.focus();
      };
      element.addEventListener("mousedown", handleMouseDown);
      element.addEventListener(event, handleClick);
      this.disposables.add(
        new Disposable(() => {
          element.removeEventListener("mousedown", handleMouseDown);
          element.removeEventListener(event, handleClick);
        }),
      );
    });

    const controlsContextMenuHandler = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    this.refs.imageControls.addEventListener("contextmenu", controlsContextMenuHandler);
    this.disposables.add(
      new Disposable(() =>
        this.refs.imageControls.removeEventListener("contextmenu", controlsContextMenuHandler),
      ),
    );

    const wheelContainerHandler = (event) => {
      if (event.defaultPrevented || !Number.isFinite(event.deltaY) || event.deltaY === 0) return;
      const mouseScrollMode = lumine.config.get("image-editor.switchZoomAndNavigation");
      const isZoomAction = mouseScrollMode ? event.ctrlKey : !event.ctrlKey;
      if (isZoomAction && !this.loaded) return;

      event.preventDefault();
      event.stopPropagation();

      if (isZoomAction) {
        const zoom = this.zoomController.wheelZoom(event.deltaY, event.deltaMode === 0);
        this.zoomToMousePosition(zoom, event, { smooth: true });
      } else {
        const now = Date.now();
        if (this.lastWheelTime && now - this.lastWheelTime < this.wheelDebounceDelay) {
          return;
        }
        this.lastWheelTime = now;
        if (event.deltaY > 0) {
          this.nextImage();
        } else {
          this.previousImage();
        }
      }
    };
    this.refs.imageContainer.addEventListener("wheel", wheelContainerHandler, { passive: false });
    this.disposables.add(
      new Disposable(() =>
        this.refs.imageContainer.removeEventListener("wheel", wheelContainerHandler),
      ),
    );

    this._bindResizeObserver();

    this._setupMouseHandlers();
  }

  _setupZoomControl() {
    const { zoomToFitButton: field, zoomInput: input } = this.refs;
    input.disabled = !this.loaded;
    input.inputMode = "decimal";
    input.setAttribute("aria-label", "Zoom percentage");
    input.setAttribute("aria-haspopup", "menu");
    input.setAttribute("aria-expanded", "false");
    const focusImage = () => this.element.focus({ preventScroll: true });
    const reset = (event) => {
      if (event.button !== 1 || input.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      focusImage();
      lumine.commands.dispatch(this.element, "image-editor:automatic-zoom");
    };
    const menu = (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.showZoomMenu(event);
    };
    const keydown = (event) => {
      if (event.isComposing) return;
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        menu(event);
        return;
      }
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      const value = input.value;
      focusImage();
      if (event.key !== "Enter" || !this.loaded) return;
      if (value === this.zoomEditStart) return this.disableAutoZoom();
      const match = /^\s*(\d+(?:[.,]\d*)?|[.,]\d+)\s*%?\s*$/.exec(value);
      if (match) {
        const scale = Number(match[1].replace(",", ".")) / 100;
        lumine.commands.dispatch(this.element, "image-editor:set-zoom", { scale });
      }
    };
    const mousedown = (event) => {
      // Select the whole value on entry, then allow normal caret placement.
      if (event.button === 1 || (event.button === 0 && this.document.activeElement !== input))
        event.preventDefault();
    };
    const click = (event) => {
      if (event.button === 0 && !input.disabled && this.document.activeElement !== input) {
        event.preventDefault();
        input.focus({ preventScroll: true });
      } else reset(event);
    };
    const wheel = (event) => {
      if (this._destroyed || !this.loaded || event.defaultPrevented) return;
      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? this.refs.imageContainer.clientHeight
            : 1;
      const delta = event.deltaY * unit;
      if (!Number.isFinite(delta) || delta === 0) return;
      event.preventDefault();
      event.stopPropagation();
      this.zoomToCenterPoint(this.zoom * Math.exp(-delta * 0.002), { smooth: true });
    };
    const focus = () => {
      this.zoomEditStart = input.value;
      input.select();
    };
    const blur = () => (input.value = this.zoomController.getZoomPercentage());
    const listeners = [
      [field, "mousedown", mousedown],
      [field, "click", click],
      [field, "auxclick", reset],
      [field, "contextmenu", menu],
      [field, "wheel", wheel, { passive: false }],
      [input, "focus", focus],
      [input, "blur", blur],
      [input, "keydown", keydown],
    ];
    for (const [element, name, handler, options] of listeners)
      element.addEventListener(name, handler, options);
    this.disposables.add(
      this.onDidLoad(() => (input.disabled = false)),
      new Disposable(() => {
        for (const [element, name, handler] of listeners)
          element.removeEventListener(name, handler);
        this.zoomMenu?.close({ cancelled: true, restoreFocus: false });
      }),
    );
  }

  _setupMouseHandlers() {
    const { imageContainer } = this.refs;
    const mouse = this.mouseHandler;
    const controller = new this.window.AbortController();
    const { signal } = controller;
    this.disposables.add(new Disposable(() => controller.abort()));
    imageContainer.addEventListener("mousedown", (event) => mouse.handleMouseDown(event), {
      signal,
    });
    imageContainer.addEventListener("dblclick", (event) => mouse.handleDoubleClick(event), {
      signal,
    });
    imageContainer.addEventListener("contextmenu", (event) => mouse.handleContextMenu(event), {
      capture: true,
      signal,
    });
    imageContainer.addEventListener(
      "mousemove",
      (event) => {
        if (!mouse.drag && !mouse.middlePan) mouse.handleMouseMove(event);
      },
      { signal },
    );
    imageContainer.addEventListener("mouseleave", () => mouse.clearMousePosition(), { signal });
  }

  _normalizeSelection() {
    const minX = Math.min(this.selectionStartImg.x, this.selectionEndImg.x);
    const maxX = Math.max(this.selectionStartImg.x, this.selectionEndImg.x);
    const minY = Math.min(this.selectionStartImg.y, this.selectionEndImg.y);
    const maxY = Math.max(this.selectionStartImg.y, this.selectionEndImg.y);
    this.selectionStartImg = { x: minX, y: minY };
    this.selectionEndImg = { x: maxX, y: maxY };
    this.updateSelectionBox();
  }

  _checkSelectionSize() {
    const selWidth = Math.abs(this.selectionEndImg.x - this.selectionStartImg.x);
    const selHeight = Math.abs(this.selectionEndImg.y - this.selectionStartImg.y);
    const minSize = 3 / this.zoom;
    if (selWidth < minSize && selHeight < minSize) {
      this.setSelectionVisibility(false);
    }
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
  setImageSource(url, { own = true } = {}) {
    const previous = this._ownedImageUrl;
    this.displayedPixelRevision = null;
    this._displayUrl = url;
    this._ownedImageUrl = own && isBlobUrl(url) ? url : null;

    if (previous && previous !== url) {
      const image = this.refs.image;
      const release = () => {
        this.disposables.remove(retirement);
        image.removeEventListener("load", release);
        image.removeEventListener("error", release);
        this._releaseImageUrl(previous);
      };
      // Removing src on close need not dispatch either terminal event.
      const retirement = new Disposable(release);
      this.disposables.add(retirement);
      image.addEventListener("load", release);
      image.addEventListener("error", release);
    }

    this.refs.image.src = url;
    return url;
  }

  /**
   * Keep `url` alive across source swaps.
   *
   * The free-rotate dialog holds the pre-dialog source across a whole preview
   * session and puts it back on cancel, so it has to outlive every preview
   * frame that replaces it in the meantime.
   */
  pinImageUrl(url) {
    if (isBlobUrl(url)) this._pinnedImageUrls.add(url);
  }

  unpinImageUrl(url) {
    if (this._pinnedImageUrls.delete(url)) this._releaseImageUrl(url);
  }

  _releaseImageUrl(url) {
    if (!isBlobUrl(url)) return;
    if (url === this._displayUrl) return;
    if (this._pinnedImageUrls.has(url)) return;
    URL.revokeObjectURL(url);
  }

  destroy() {
    this.navigator.destroy();
    this._destroyed = true;
    this.editor.document.operationQueue.discardInvalid();
    this.updateHistoryButtonState();
    this.fileListView?.destroy();
    this._invalidateDocumentWork();
    if (this.loadingAbortController) {
      this.loadingAbortController.cancel();
      this.loadingAbortController = null;
    }
    if (this.refs.image) {
      this.refs.image.onload = null;
      this.refs.image.onerror = null;
      this.refs.image.removeAttribute("src");
    }
    if (this.reloadTimeout) clearTimeout(this.reloadTimeout);
    this.clearBoundaryOverlay();
    this.disposables.dispose();
    this.emitter.dispose();
    this.resizeObserver.disconnect();

    // Nothing is on screen any more, so the guard against revoking the current
    // source has nothing to protect.
    this._displayUrl = null;
    for (const url of this._pinnedImageUrls) URL.revokeObjectURL(url);
    this._pinnedImageUrls.clear();
    if (this._ownedImageUrl) URL.revokeObjectURL(this._ownedImageUrl);
    this._ownedImageUrl = null;

    etch.destroy(this);
  }

  showSpinner() {
    if (this.refs.loadingSpinner) {
      this.refs.loadingSpinner.classList.add("visible");
    }
  }

  hideSpinner() {
    if (this.refs.loadingSpinner) {
      this.refs.loadingSpinner.classList.remove("visible");
    }
  }

  setupResizeHandles() {
    const corners = ["nw", "ne", "se", "sw"];
    corners.forEach((handle) => {
      const refName = "handle" + handle.toUpperCase();
      const element = this.refs[refName];
      const handleMouseDown = (event) => {
        if (event.button === 1) return;
        event.preventDefault();
        event.stopPropagation();
        this.mouseHandler.startResizing(handle, event);
      };
      element.addEventListener("mousedown", handleMouseDown);
      this.disposables.add(
        new Disposable(() => element.removeEventListener("mousedown", handleMouseDown)),
      );
    });

    const edges = ["n", "e", "s", "w"];
    edges.forEach((edge) => {
      const refName = "edge" + edge.toUpperCase();
      const element = this.refs[refName];
      const handleMouseDown = (event) => {
        if (event.button === 1) return;
        event.preventDefault();
        event.stopPropagation();
        this.mouseHandler.startResizing(edge, event);
      };
      element.addEventListener("mousedown", handleMouseDown);
      this.disposables.add(
        new Disposable(() => element.removeEventListener("mousedown", handleMouseDown)),
      );
    });
  }

  render() {
    return $.div(
      { className: "image-editor", tabIndex: -1 },
      $.div(
        { className: "image-controls", ref: "imageControls" },
        $.span({ className: "image-controls-spacer" }),
        $.div(
          { className: "image-controls-group btn-group" },
          imageControlButton("firstImageButton", "First image", "<<"),
          imageControlButton("prevImageButton", "Previous image", "<"),
          imageControlButton("undoButton", "Undo", "↶"),
          imageControlButton("zoomOutButton", "Zoom out", "-"),
          $.label(
            { className: "btn image-position-field", ref: "imagePosition" },
            $.input({
              className: "image-position-input native-key-bindings",
              ref: "imagePositionInput",
              type: "number",
              min: "1",
              step: "1",
              inputmode: "numeric",
              "aria-label": "Image number",
              disabled: true,
            }),
            $.span({ className: "image-position-count", ref: "imagePositionCount" }, "/ –"),
          ),
          $.label(
            { className: "btn zoom-to-fit-button", ref: "zoomToFitButton" },
            $.input({
              className: "image-zoom-input native-key-bindings",
              ref: "zoomInput",
              type: "text",
            }),
          ),
          imageControlButton("zoomInButton", "Zoom in", "+"),
          imageControlButton("redoButton", "Redo", "↷"),
          imageControlButton("nextImageButton", "Next image", ">"),
          imageControlButton("lastImageButton", "Last image", ">>"),
        ),
        OperationIndicator.render($),
      ),
      $.div(
        { className: "image-container", ref: "imageContainer" },
        $.img({ ref: "image", crossOrigin: "anonymous" }),
        $.div(
          { className: "image-frame", "aria-hidden": "true" },
          ...["Top", "Bottom", "Left", "Right"].map((side) =>
            $.div({ className: "image-frame-edge", ref: `frame${side}` }),
          ),
        ),
        $.div({ className: "boundary-overlay", ref: "boundaryOverlay" }),
        $.div(
          { className: "selection-box", ref: "selectionBox" },
          $.div({ className: "selection-edge edge-n", ref: "edgeN" }),
          $.div({ className: "selection-edge edge-e", ref: "edgeE" }),
          $.div({ className: "selection-edge edge-s", ref: "edgeS" }),
          $.div({ className: "selection-edge edge-w", ref: "edgeW" }),
          $.div({ className: "selection-handle nw", ref: "handleNW" }),
          $.div({ className: "selection-handle ne", ref: "handleNE" }),
          $.div({ className: "selection-handle se", ref: "handleSE" }),
          $.div({ className: "selection-handle sw", ref: "handleSW" }),
        ),
      ),
    );
  }

  _beginImageLoad(signal) {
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
      if (!this._destroyed && load === this.loadingAbortController) this.hideSpinner();
    };
    signal?.addEventListener("abort", abort, { once: true });
    load.dispose = () => signal?.removeEventListener("abort", abort);
    this.loadingAbortController = load;
    if (signal?.aborted || this._destroyed) load.cancel();
    else this.showSpinner();
    return load;
  }

  _assertCurrentLoad(load) {
    if (this._destroyed || load.cancelled || load !== this.loadingAbortController) {
      throw new DOMException("Image load was cancelled", "AbortError");
    }
  }

  _finishImageLoad(load) {
    load.dispose();
    if (!this._destroyed && load === this.loadingAbortController) this.hideSpinner();
  }

  async updateImageURI(options = {}) {
    if (this._destroyed) return;
    const navigation = this.loadingAbortController;
    if (!options.force && navigation?.navigation && !navigation.cancelled) {
      // A watcher still belongs to the document being left. Let the explicit
      // replacement finish, and reread only if that document remains current.
      navigation.deferredReloadFile = this.editor.file;
      return;
    }
    if ((options.force || this.loaded) && !options.operation) {
      return this.runImageOperation("Reload Image", (operation) =>
        this.updateImageURI({ ...options, operation }),
      );
    }
    if (this.isSaving) return;
    // Include the offscreen decode in the first load, including a retry
    // triggered by the file watcher before the first image is visible.
    const loading = this._loadImageURI(options);
    if (!this.loaded) this.trackPixelSync(loading);
    return loading;
  }

  async _loadImageURI(options) {
    const currentLoad = this._beginImageLoad(options.operation?.signal);
    currentLoad.operation = options.operation;
    try {
      if (!options.force && !this.loaded && this.editor.document.pixelBlob) {
        await this.applySharedPixels({ blob: this.editor.document.pixelBlob }, currentLoad);
        return;
      }
      const snapshot = this.editor._initialImageSnapshot;
      if (snapshot) {
        await this.loadImageOptimized(snapshot.dataUrl, false, currentLoad, true);
        this._assertCurrentLoad(currentLoad);
        this.historyManager.baselineModified = snapshot.modified;
        this.historyManager.emitModifiedStateIfChanged();
        if (this.editor._initialImageSnapshot === snapshot)
          delete this.editor._initialImageSnapshot;
        return;
      }
      if (this.editor.isTemporary()) {
        await this.loadImageOptimized(this.editor.getDataUrl(), false, currentLoad);
        return;
      }

      const filePath = this.editor.getPath();
      const previousFile = this.editor.file;
      const previousHistoryEntry = this.historyManager.getCurrentState();
      const stats = await fs.promises.stat(filePath);
      this._assertCurrentLoad(currentLoad);
      if (
        this.editor.file !== previousFile ||
        this.historyManager.getCurrentState() !== previousHistoryEntry
      ) {
        throw new DOMException("Image changed while reloading", "AbortError");
      }

      // The view already holds this revision, either from disk or from its own
      // write. Re-reading it would unnecessarily reset the history and viewport.
      if (
        !options.force &&
        this.loaded &&
        (this.isSelfWrite(filePath, stats) || this.isAlreadyShown(filePath, stats))
      ) {
        this.editor.didObserveUnchangedFile();
        return;
      }
      if (!options.force && this.editor.getFileState() !== "unmodified") {
        this.editor.confirmExternalChange();
        return;
      }

      const imageUrl = `${this.editor.getEncodedURI()}?v=${
        options.force ? Date.now() : paths.cacheKeyForStats(stats)
      }`;
      currentLoad.imageSize = stats.size;
      await this.loadImageOptimized(imageUrl, stats.size > this.largeImageThreshold, currentLoad);
      this._assertCurrentLoad(currentLoad);
      this.noteShownFile(filePath, stats);
      this.editor.didReloadFromDisk();
      if (options.force) this.navigator.invalidateCache();
      this.emitter.emit("did-update");
    } catch (error) {
      if (!currentLoad.cancelled && !this._destroyed && error.name !== "AbortError") {
        if (!this.loaded) {
          lumine.notifications.addError(
            error.code === "ENOENT" ? "Image file not found" : "Failed to load image",
            {
              detail: `Path: ${this.editor.getPath()}\n\n${error.message}`,
              persistent: true,
            },
          );
        }
      }
    } finally {
      this._finishImageLoad(currentLoad);
    }
  }

  // Navigation, shared views and edits have different owners. Each checks its
  // revision after decoding and before changing the displayed image.
  _decodeImage(imageUrl, decodeBeforeDisplay, signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const owner = this._destroyed ? globalThis.window : this.window;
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

  async loadImageOptimized(imageUrl, isLargeImage, currentLoad, snapshot = false) {
    const previousFile = this.editor.file;
    const previousHistoryEntry = this.historyManager.getCurrentState();
    if (this.readOnly && !snapshot)
      imageUrl = await this._svgBlobUrl(imageUrl, this.editor.getPath(), currentLoad.signal);
    // Keep the old image and its transform together until a replacement is ready.
    const image = await this._decodeImage(
      imageUrl,
      this.loaded || isLargeImage,
      currentLoad.signal,
    );
    this._assertCurrentLoad(currentLoad);
    if (
      this.isSaving ||
      this.editor.file !== previousFile ||
      this.historyManager.getCurrentState() !== previousHistoryEntry
    ) {
      throw new DOMException("Image changed while reloading", "AbortError");
    }
    const keepViewport =
      this.loaded &&
      !this.auto &&
      this.originalWidth === image.naturalWidth &&
      this.originalHeight === image.naturalHeight;
    const imageData = this.calculateZoomForImage(image, imageUrl, { fit: !keepViewport });
    const replacing = this.loaded;
    const waitForPaint =
      !this._displayUrl &&
      !this.readOnly &&
      !this.editor.copyViewState &&
      firstPaint.canWaitForPaint(this.refs.imageContainer, imageData.width * imageData.height);
    currentLoad.operation?.commit();
    // Use the same stat as the media URL. The status bar sees size and
    // dimensions together, even on the first load notification.
    if (currentLoad.imageSize != null) this.imageSize = currentLoad.imageSize;
    this._applyLoadedImage(imageData);
    const presented = this.finishImagePresentation(currentLoad, waitForPaint);
    if (!this.editor.document.initialized || replacing) {
      this.historyManager.reset();
      let sharedUrl = imageUrl;
      if (isBlobUrl(imageUrl)) {
        const canvas = this.getPooledCanvas(image.naturalWidth, image.naturalHeight);
        canvas.getContext("2d").drawImage(image, 0, 0);
        sharedUrl = canvas.toDataURL("image/png");
        this.returnCanvasToPool(canvas);
      }
      this.editor.document.publishPixels({
        url: sharedUrl,
        width: image.naturalWidth,
        height: image.naturalHeight,
        source: this.editor,
      });
    }
    await presented;
  }

  finishImagePresentation(load, waitForPaint = false) {
    const ready = waitForPaint
      ? firstPaint.waitForPaint(this.refs.image, load.signal)
      : this.refs.image.decode();
    const presented = ready
      .finally(() => this._assertCurrentLoad(load))
      .then(() => {
        this.loaded = true;
        this.emitter.emit("did-update");
        this.emitter.emit("did-load");
      });
    this.trackPixelSync(presented);
    return presented;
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

  capturePaneViewState() {
    return {
      zoom: this.zoom,
      auto: this.auto,
      zoomMode: this.zoomMode,
      translateX: this.translateX,
      translateY: this.translateY,
      selectionVisible: this.selectionVisible,
      selectionStartImg: { ...this.selectionStartImg },
      selectionEndImg: { ...this.selectionEndImg },
    };
  }

  restoreCopyViewState() {
    const state = this.editor.copyViewState;
    if (!state) return;
    this.editor.copyViewState = null;
    Object.assign(this, state);
    // A copy in a split may have a different size before the first paint.
    if (this.auto)
      Object.assign(this, this.fittedViewport(this.originalWidth, this.originalHeight));
    this.setSelectionVisibility(state.selectionVisible);
  }

  async applySharedPixels(state, load = this._beginImageLoad()) {
    const url = state.blob ? URL.createObjectURL(state.blob) : state.url;
    if (!url) return;
    try {
      const image = await this._decodeImage(url, true, load.signal);
      this._assertCurrentLoad(load);
      const data = this.calculateZoomForImage(image, url, { fit: !this.loaded || this.auto });
      data.blob = state.blob;
      this._applyLoadedImage(data);
      if (this.refs.image.decode) await this.refs.image.decode();
      this._assertCurrentLoad(load);
      this.loaded = true;
      this.shownFile = null;
      this.emitter.emit("did-update");
      this.emitter.emit("did-load");
    } catch (error) {
      if (error.name !== "AbortError" && !this._destroyed) console.error(error);
    } finally {
      if (state.blob) this._releaseImageUrl(url);
      this._finishImageLoad(load);
    }
  }

  returnCanvasToPool(canvas) {
    if (this._destroyed) canvas.width = canvas.height = 0;
    else this.canvasPool.returnCanvas(canvas);
  }

  updateOperationIndicator() {
    const { running, waiting } = this.editor.document.operationQueue;
    this.operationIndicator.update({
      active:
        running && !running.signal.aborted
          ? { label: running.label, cancellable: running.canCancel }
          : null,
      waiting,
    });
    this.updateHistoryButtonState();
    lumine.commands.invalidateAvailability({ target: this.element });
  }

  trackPixelSync(promise) {
    this.pixelSyncPromise = promise;
    const clear = () => {
      if (this.pixelSyncPromise === promise) this.pixelSyncPromise = null;
    };
    void promise.then(clear, clear);
  }

  runImageEdit(label, run) {
    return this.runImageOperation(label, run, { affectsFile: !this.readOnly });
  }

  runImageOperation(
    label,
    run,
    { affectsFile = false, reportErrors = true, trackPath = false } = {},
  ) {
    const document = this.editor.document;
    // Queued pixel edits follow the document through a move. A save request
    // only applies to the destination for which it was accepted.
    const revision = () =>
      trackPath ? this.editor.getPaneItemRevision() : this.editor.documentGeneration;
    const expected = revision();
    const isValid = () =>
      !this._destroyed && this.editor.document === document && revision() === expected;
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
            await this.pixelSyncPromise;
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
          window: lumine.workspace.getWindowForElement(this.element),
          detail: error.message,
        });
      }
    });
  }

  updateTransform({ smooth = false, immediate = false, duration, deadline } = {}) {
    if (smooth && !immediate) return this.updateTransformSmooth(duration, deadline);
    this.transformMotion = null;
    if (immediate) this._applyTransform();
    else this.transformFrame.schedule(this.window, this._applyTransform);
  }

  get interactionViewport() {
    return this.transformMotion ? this.renderedTransform : this;
  }

  // A drag starts on the pixels under the pointer. The model may already
  // describe the end of a zoom, several frames ahead of those pixels.
  interruptSmoothTransform() {
    if (!this.transformMotion) return;
    this.transformFrame.cancel();
    this.transformMotion = null;
    Object.assign(this, this.renderedTransform);
    this._syncZoomControls();
    if (this.auto) return this.renderedTransform;
  }

  updateTransformSmooth(duration = 120, deadline) {
    const start = this.renderedTransform;
    const { translateX, translateY, zoom } = this;
    const reducedMotion = (this.reducedMotion ??= this.window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ));
    if (
      !this.loaded ||
      !start ||
      reducedMotion.matches ||
      duration <= 0 ||
      (start.translateX === translateX && start.translateY === translateY && start.zoom === zoom) ||
      this.element.offsetHeight === 0
    ) {
      this.updateTransform();
      return;
    }

    const ownerWindow = this.window;
    // Input can arrive just after every frame's timestamp. Retarget from
    // the last rendered sample while keeping the deadline of the new pulse.
    const inputTime = ownerWindow.performance.now();
    const startTime = this.transformMotion?.lastFrame ?? inputTime;
    const endTime = deadline ?? inputTime + duration;
    const segmentDuration = endTime - startTime;
    const motion = (this.transformMotion = { lastFrame: startTime, endTime });
    const animate = (now) => {
      const progress = (now - startTime) / segmentDuration;
      if (progress >= 1 || reducedMotion.matches) {
        this.transformMotion = null;
        return this._renderTransform();
      }
      this.transformFrame.schedule(ownerWindow, animate);
      if (progress <= 0) return;
      motion.lastFrame = now;
      const eased = 1 - Math.pow(1 - progress, 3);
      this._renderTransform(
        start.translateX + (translateX - start.translateX) * eased,
        start.translateY + (translateY - start.translateY) * eased,
        start.zoom + (zoom - start.zoom) * eased,
      );
    };
    this.transformFrame.schedule(ownerWindow, (now) => {
      animate(now);
      // The toolbar shows the target zoom, independent of interpolation.
      this._syncZoomControls();
    });
  }

  _applyTransform = () => {
    this.transformFrame.cancel();
    this.transformMotion = null;
    this._renderTransform();
    this._syncZoomControls();
  };

  _renderTransform(translateX = this.translateX, translateY = this.translateY, zoom = this.zoom) {
    this.refs.image.style.transform = `translate(${translateX}px, ${translateY}px) scale(${zoom})`;
    this._renderFrame(translateX, translateY, zoom);
    this.renderedTransform = { translateX, translateY, zoom };
    if (this.selectionVisible) this.updateSelectionBox(translateX, translateY, zoom);
  }

  // Stretch each one-pixel edge along its own axis. CSS anchor positioning
  // would trigger layout on every transform, including a pure translation.
  _renderFrame(x, y, zoom) {
    // Snap only the outline. Splitting its ink over two device pixels
    // makes it pulse as the image moves through fractional coordinates.
    const ratio = this.window.devicePixelRatio;
    this.frameRatio = ratio;
    const stroke = Math.max(1, Math.floor(ratio)) / ratio;
    const left = Math.round(x * ratio) / ratio;
    const top = Math.round(y * ratio) / ratio;
    const right = Math.round((x + this.originalWidth * zoom) * ratio) / ratio;
    const bottom = Math.round((y + this.originalHeight * zoom) * ratio) / ratio;
    const width = (right - left) / stroke + 2;
    const height = (bottom - top) / stroke;
    const { frameTop, frameBottom, frameLeft, frameRight } = this.refs;
    frameTop.style.transform = `matrix(${width},0,0,1,${left - stroke},${top - stroke})`;
    frameBottom.style.transform = `matrix(${width},0,0,1,${left - stroke},${bottom})`;
    frameLeft.style.transform = `matrix(1,0,0,${height},${left - stroke},${top})`;
    frameRight.style.transform = `matrix(1,0,0,${height},${right},${top})`;
  }

  _syncZoomControls() {
    const input = this.refs.zoomInput;
    const percent = this.zoomController.getZoomPercentage();
    const editing = this.document.activeElement === input;
    if (input.value !== percent && (!editing || input.value === this.zoomEditStart)) {
      input.value = percent;
      if (editing) {
        this.zoomEditStart = percent;
        input.select();
      }
    }
    this.updateZoomButtonState();
  }

  updateSelectionBox(translateX, translateY, zoom) {
    if (!this.refs.selectionBox) return;
    const viewport = this.interactionViewport;
    selection.updateSelectionBoxStyle(
      this.refs.selectionBox,
      this.selectionStartImg,
      this.selectionEndImg,
      translateX ?? viewport.translateX,
      translateY ?? viewport.translateY,
      zoom ?? viewport.zoom,
    );
  }

  centerImage({ smooth = false, immediate = false } = {}) {
    if (!this.loaded || this.element.offsetHeight === 0) return;

    const { imageContainer, image } = this.refs;
    this.translateX = (imageContainer.offsetWidth - image.naturalWidth * this.zoom) / 2;
    this.translateY = (imageContainer.offsetHeight - image.naturalHeight * this.zoom) / 2;

    this.updateTransform({ smooth, immediate });
  }

  zoomToMousePosition(newZoom, event, { smooth = false } = {}) {
    if (!this.loaded) return;
    const { left, top, width, height } = this.refs.imageContainer.getBoundingClientRect();
    if (!width || !height) return;
    this.zoomAtPoint(newZoom, event.clientX - left, event.clientY - top, { smooth, duration: 72 });
  }

  zoomToCenterPoint(newZoom, { smooth = false } = {}) {
    if (!this.loaded) return;
    const { offsetWidth, offsetHeight } = this.refs.imageContainer;
    if (!offsetWidth || !offsetHeight) return;
    this.zoomAtPoint(newZoom, offsetWidth / 2, offsetHeight / 2, { smooth });
  }

  zoomAtPoint(newZoom, x, y, options) {
    const target = this.zoomController.calculateZoomToPoint(
      newZoom,
      x,
      y,
      this.interactionViewport,
    );
    if (this.auto) this.disableAutoZoom();
    // At a zoom limit the pointer can still move. Follow its new pivot
    // without extending the deadline or interrupting an unrelated pan.
    if (target.zoom === this.zoom) {
      if (!this.transformMotion || this.renderedTransform.zoom === this.zoom) return;
      options.deadline = this.transformMotion.endTime;
    }
    Object.assign(this.zoomController, target);
    this.updateTransform(options);
  }

  fittedViewport(width, height, mode = this.zoomMode || "auto") {
    const { offsetWidth, offsetHeight } = this.refs.imageContainer;
    const widthScale = offsetWidth / width;
    let zoom = mode === "fit-width" ? widthScale : Math.min(widthScale, offsetHeight / height);
    if (mode === "auto" && lumine.config.get("image-editor.autoZoomLimit"))
      zoom = Math.min(zoom, 1);
    zoom = Math.min(Math.max(zoom, 0.001), 100);
    return {
      zoom,
      translateX: (offsetWidth - width * zoom) / 2,
      translateY: (offsetHeight - height * zoom) / 2,
    };
  }

  updateZoomButtonState() {
    const button = this.refs?.zoomToFitButton;
    if (!button) return;
    const mode = this.auto ? this.zoomMode || "auto" : undefined;
    button.classList.toggle("selected", mode === "auto");
    if (button.dataset.zoomMode === mode) return;
    if (mode) button.dataset.zoomMode = mode;
    else delete button.dataset.zoomMode;
  }

  applyAutoZoom({ smooth = false, immediate = false } = {}) {
    if (!this.loaded || this.element.offsetHeight === 0) return;
    // Chromium can temporarily clear intrinsic dimensions while adopting
    // the same image in another window. Its decoded size is still valid.
    const width = this.refs.image.naturalWidth || this.originalWidth;
    const height = this.refs.image.naturalHeight || this.originalHeight;
    if (!width || !height) return;
    Object.assign(this, this.fittedViewport(width, height));
    this.auto = true;
    this.updateTransform({ smooth, immediate });
  }

  zoomToFit({ smooth = false, immediate = false } = {}) {
    this.zoomMode = "auto";
    this.applyAutoZoom({ smooth, immediate });
  }

  canSetZoomPreset(detail) {
    return Boolean(
      this.loaded &&
      !this._destroyed &&
      (["auto", "fit-image", "fit-width"].includes(detail?.mode) ||
        (Number.isFinite(detail?.scale) && detail.scale >= 0.001 && detail.scale <= 100)),
    );
  }

  setZoomPreset(detail) {
    if (!this.canSetZoomPreset(detail)) return;
    if (this.auto && this.zoomMode === detail.mode) return;
    switch (detail.mode) {
      case "auto":
        this.zoomToFit({ smooth: true });
        break;
      case "fit-image":
      case "fit-width":
        this.zoomMode = detail.mode;
        this.applyAutoZoom({ smooth: true });
        break;
      default:
        this.zoomToCenterPoint(detail.scale, { smooth: true });
    }
  }

  showZoomMenu(event) {
    if (!this.loaded || this._destroyed) return;
    const { zoomInput } = this.refs;
    const keyboardActivation = event.button !== 2 && this.document.activeElement === zoomInput;
    if (!keyboardActivation) this.element.focus({ preventScroll: true });
    this.zoomMenu?.close({ cancelled: true, restoreFocus: false });
    const modes = [
      ["Automatic Zoom", "auto", "automatic-zoom"],
      ["Fit to View", "fit-image", "fit-to-view"],
      ["Fit Width", "fit-width", "fit-width"],
    ];
    const mode = this.auto ? this.zoomMode || "auto" : null;
    const menu = lumine.menu.showPopup({
      target: this.element,
      anchor: this.refs.zoomToFitButton,
      placement: "below",
      alignment: "left",
      restoreFocusTarget: keyboardActivation ? zoomInput : this.element,
      autoSelectFirstItem: true,
      className: "image-editor-zoom-menu",
      template: [
        ...modes.map(([label, presetMode, command]) => ({
          label,
          type: "radio",
          checked: mode === presetMode,
          command: `image-editor:${command}`,
        })),
        { type: "separator" },
        ...this.levels.map((scale) => ({
          label: `${Math.round(scale * 100)}%`,
          type: "radio",
          checked: !mode && Math.abs(this.zoom - scale) < 0.0005,
          command: scale === 1 ? "image-editor:zoom-100" : "image-editor:set-zoom",
          ...(scale === 1 ? { keyBindingLabel: "0" } : { commandDetail: { scale } }),
        })),
      ],
    });
    this.zoomMenu = menu;
    zoomInput.setAttribute("aria-expanded", "true");
    menu.onDidClose(() => {
      if (this.zoomMenu !== menu) return;
      this.zoomMenu = null;
      zoomInput.setAttribute("aria-expanded", "false");
    });
  }

  zoomToSelection({ smooth = true } = {}) {
    return this.runImageOperation("Zoom to Selection", () => {
      if (!this.loaded || this.element.offsetHeight === 0) return;

      const area = this.getSelectionArea();
      if (!area || !area.hasSelection || area.width === 0 || area.height === 0) return;

      const containerWidth = this.refs.imageContainer.offsetWidth;
      const containerHeight = this.refs.imageContainer.offsetHeight;

      let zoom = Math.min(containerWidth / area.width, containerHeight / area.height);
      zoom = Math.min(Math.max(zoom, 0.001), 100);

      this.disableAutoZoom();
      this.zoom = zoom;

      // Center the selection within the viewport
      const selCenterX = area.left + area.width / 2;
      const selCenterY = area.top + area.height / 2;
      this.translateX = containerWidth / 2 - selCenterX * zoom;
      this.translateY = containerHeight / 2 - selCenterY * zoom;

      // Clear the selection once it has been zoomed to
      this.setSelectionVisibility(false);

      this.updateTransform({ smooth });
    });
  }

  zoomOut() {
    this.zoomToCenterPoint(this.zoom / 1.1, { smooth: true });
  }

  zoomIn() {
    this.zoomToCenterPoint(this.zoom * 1.1, { smooth: true });
  }

  zoomPreviousLevel() {
    const zoom = this.zoomController.getPreviousZoomLevel();
    if (zoom !== null) this.zoomToCenterPoint(zoom, { smooth: true });
  }

  zoomNextLevel() {
    const zoom = this.zoomController.getNextZoomLevel();
    if (zoom !== null) this.zoomToCenterPoint(zoom, { smooth: true });
  }

  resetZoom() {
    if (!this.loaded || this.element.offsetHeight === 0) return;
    this.zoomToCenterPoint(1, { smooth: true });
  }

  hideSelection() {
    if (this.refs.selectionBox) {
      this.setSelectionVisibility(false);
    }
    this.mouseHandler.reset();
  }

  disableAutoZoom() {
    this.auto = false;
  }

  scrollUp() {
    this.disableAutoZoom();
    this.translateY += this.refs.imageContainer.offsetHeight / 10;
    this.updateTransform({ smooth: true });
  }
  scrollDown() {
    this.disableAutoZoom();
    this.translateY -= this.refs.imageContainer.offsetHeight / 10;
    this.updateTransform({ smooth: true });
  }
  scrollLeft() {
    this.disableAutoZoom();
    this.translateX += this.refs.imageContainer.offsetWidth / 10;
    this.updateTransform({ smooth: true });
  }
  scrollRight() {
    this.disableAutoZoom();
    this.translateX -= this.refs.imageContainer.offsetWidth / 10;
    this.updateTransform({ smooth: true });
  }
  pageUp() {
    this.disableAutoZoom();
    this.translateY += this.refs.imageContainer.offsetHeight;
    this.updateTransform();
  }
  pageDown() {
    this.disableAutoZoom();
    this.translateY -= this.refs.imageContainer.offsetHeight;
    this.updateTransform();
  }
  scrollToTop() {
    this.disableAutoZoom();
    this.translateY = 0;
    this.updateTransform();
  }
  scrollToBottom() {
    this.disableAutoZoom();
    this.translateY =
      this.refs.imageContainer.offsetHeight - this.refs.image.naturalHeight * this.zoom;
    this.updateTransform();
  }

  async nextImage() {
    return this._step(1, "right");
  }

  async previousImage() {
    return this._step(-1, "left");
  }

  /**
   * Move one image along, showing the boundary overlay when the step wraps.
   *
   * Both answers come from a single listing. Taken separately they could
   * disagree: a file event can invalidate the cache between two awaits, so the
   * overlay would describe a boundary the step no longer sees.
   */
  async _step(direction, boundary) {
    const now = Date.now();
    if (this.lastNavigationTime && now - this.lastNavigationTime < 50) return;
    this.lastNavigationTime = now;

    const currentLoad = this.loadingAbortController;
    const currentFile = this.editor.file;
    const currentPath = this.editor.getPath();
    const generation = this.navigator.listGeneration;
    const fileList = await this.navigator.getCursor(currentPath);
    if (
      this._destroyed ||
      generation !== this.navigator.listGeneration ||
      currentFile !== this.editor.file ||
      currentLoad !== this.loadingAbortController
    ) {
      return;
    }
    const cycle = lumine.config.get("image-editor.scrollCycle") !== false;

    // The displayed file stays put while decoding. Count further steps from
    // the requested file, using its position in the latest directory listing.
    const step = currentLoad?.step;
    const pendingIndex =
      step && step.from === currentFile && !currentLoad.cancelled
        ? (fileList.index?.get(paths.normalizePathKey(step.target)) ?? -1)
        : -1;
    const cursor = pendingIndex < 0 ? fileList : { ...fileList, currentIndex: pendingIndex };

    const atBoundary =
      cursor.files.length > 0 &&
      (direction > 0 ? cursor.currentIndex === cursor.files.length - 1 : cursor.currentIndex === 0);
    if (cycle && atBoundary) this.showBoundaryOverlay(boundary);

    const target = this.navigator.stepFrom(cursor, direction, { cycle });
    if (!target) return;
    // Use the listing's spelling to respect aliases on case-insensitive volumes.
    const displayed = fileList.files[fileList.currentIndex] ?? currentPath;
    if (paths.normalizePathKey(target) === paths.normalizePathKey(displayed)) {
      // Reversing or wrapping back to the visible file preserves its viewport.
      if (pendingIndex >= 0) currentLoad.cancel();
      return;
    }
    return this.loadImageFromNavigation(target, { step: true });
  }

  showBoundaryOverlay(direction) {
    if (!this.refs.boundaryOverlay) return;
    this.clearBoundaryOverlay();
    const overlay = this.refs.boundaryOverlay;
    const iconClass = direction === "left" ? "icon-move-down" : "icon-move-up";
    overlay.className = `boundary-overlay icon ${iconClass}`;
    overlay.offsetHeight;
    overlay.classList.add("active");
    const window = this.window;
    this.boundaryOverlayWindow = window;
    const timer = window.setTimeout(() => {
      if (this.boundaryOverlayWindow !== window || this.boundaryOverlayTimeout !== timer) return;
      this.boundaryOverlayTimeout = null;
      this.boundaryOverlayWindow = null;
      overlay.classList.remove("active");
    }, 800);
    this.boundaryOverlayTimeout = timer;
  }

  clearBoundaryOverlay() {
    if (this.boundaryOverlayTimeout != null)
      this.boundaryOverlayWindow?.clearTimeout(this.boundaryOverlayTimeout);
    this.boundaryOverlayTimeout = null;
    this.boundaryOverlayWindow = null;
    this.refs?.boundaryOverlay?.classList.remove("active");
  }

  async firstImage() {
    const currentLoad = this.loadingAbortController;
    const currentFile = this.editor.file;
    const generation = this.navigator.listGeneration;
    const firstPath = await this.navigator.getFirstImage(this.editor.getPath(), {
      skipCurrent: true,
    });
    if (
      this._destroyed ||
      generation !== this.navigator.listGeneration ||
      currentFile !== this.editor.file ||
      currentLoad !== this.loadingAbortController
    ) {
      return;
    }
    if (firstPath) return this.loadImageFromNavigation(firstPath);
  }

  async lastImage() {
    const currentLoad = this.loadingAbortController;
    const currentFile = this.editor.file;
    const generation = this.navigator.listGeneration;
    const lastPath = await this.navigator.getLastImage(this.editor.getPath(), {
      skipCurrent: true,
    });
    if (
      this._destroyed ||
      generation !== this.navigator.listGeneration ||
      currentFile !== this.editor.file ||
      currentLoad !== this.loadingAbortController
    ) {
      return;
    }
    if (lastPath) return this.loadImageFromNavigation(lastPath);
  }

  // Public API for external packages (e.g., navigation-panel)
  getFileList() {
    return this.navigator.getFileList(this.editor.getPath());
  }

  _setupImagePosition() {
    const refresh = () => this.refreshImagePosition();
    const field = this.refs.imagePosition;
    const input = this.refs.imagePositionInput;
    const select = () => input.select();
    const change = () => this.commitImagePosition(false);
    const keydown = (event) => {
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Enter") this.commitImagePosition(true);
      else {
        if (this.imagePositionListing)
          input.value = String(this.imagePositionListing.currentIndex + 1);
        this.element.focus();
      }
    };
    const wheel = async (event) => {
      if (
        this._destroyed ||
        !this.loaded ||
        event.defaultPrevented ||
        !Number.isFinite(event.deltaY) ||
        event.deltaY === 0
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      try {
        await (event.deltaY > 0 ? this.nextImage() : this.previousImage());
      } catch (error) {
        if (!this._destroyed && error.name !== "AbortError")
          lumine.notifications.addError("Failed to navigate images", {
            detail: error.message,
          });
      }
      if (!this._destroyed && this.imagePositionListing)
        input.value = String(this.imagePositionListing.currentIndex + 1);
    };
    input.addEventListener("focus", select);
    input.addEventListener("change", change);
    input.addEventListener("keydown", keydown);
    field.addEventListener("wheel", wheel, { passive: false });
    this.disposables.add(
      this.navigator.onDidInvalidate(refresh),
      this.editor.onDidChangePath(refresh),
      lumine.config.onDidChange("image-editor.scrollCycle", () =>
        this.updateImageNavigationButtons(),
      ),
      new Disposable(() => {
        input.removeEventListener("focus", select);
        input.removeEventListener("change", change);
        input.removeEventListener("keydown", keydown);
        field.removeEventListener("wheel", wheel);
      }),
    );
    this.updateImagePosition(null);
    refresh();
  }

  async refreshImagePosition() {
    if (this._destroyed) return;
    const generation = (this.imagePositionGeneration = (this.imagePositionGeneration ?? 0) + 1);
    const currentPath = this.editor.getPath();
    if (!currentPath) {
      if (this.navigator.requestedDirectoryKey) void this.navigator.getCursor(null);
      this.updateImagePosition(null);
      return;
    }
    const cached = this.navigator.getCachedCursor(currentPath);
    if (cached) {
      this.updateImagePosition(cached);
      return;
    }
    // Keep the last counter in place while the directory is loading. Commands
    // must not use a previous image's position, and disabling a focused input
    // would blur it before the replacement arrives.
    if (this.imagePositionListing && this.imagePositionListing.path !== currentPath) {
      this.imagePositionListing = null;
      this.refs.imagePositionInput.readOnly = true;
      this.updateImageNavigationButtons();
    }
    const listing = await this.navigator.getCursor(currentPath);
    if (
      this._destroyed ||
      generation !== this.imagePositionGeneration ||
      currentPath !== this.editor.getPath()
    )
      return;
    this.updateImagePosition(listing);
  }

  updateImagePosition(listing) {
    const ready = listing?.currentIndex >= 0 && listing.currentIndex < listing.files.length;
    const previous = this.imagePositionListing;
    const total = ready ? listing.files.length : 0;
    this.imagePositionListing = ready
      ? { path: this.editor.getPath(), currentIndex: listing.currentIndex, total }
      : null;
    const input = this.refs.imagePositionInput;
    const editing =
      ready &&
      previous?.path === this.imagePositionListing.path &&
      this.document.activeElement === input &&
      input.value !== String(previous.currentIndex + 1);
    if (input.readOnly) input.readOnly = false;
    if (input.disabled === ready) input.disabled = !ready;
    const max = String(total || 1);
    const width = `${Math.max(2, max.length) + 1}ch`;
    const value = ready ? String(listing.currentIndex + 1) : "";
    const count = `/ ${total || "–"}`;
    if (input.max !== max) input.max = max;
    if (input.style.width !== width) input.style.width = width;
    if (!editing && input.value !== value) input.value = value;
    if (this.refs.imagePositionCount.textContent !== count)
      this.refs.imagePositionCount.textContent = count;
    this.updateImageNavigationButtons();
  }

  updateImageNavigationButtons() {
    let availabilityChanged = false;
    for (const [button, action] of [
      [this.refs.firstImageButton, "firstImage"],
      [this.refs.prevImageButton, "previousImage"],
      [this.refs.nextImageButton, "nextImage"],
      [this.refs.lastImageButton, "lastImage"],
    ]) {
      const disabled = !this.canNavigateImage(action);
      if (button.disabled !== disabled) {
        availabilityChanged = true;
        button.disabled = disabled;
      }
    }
    if (availabilityChanged) lumine.commands.invalidateAvailability();
  }

  canNavigateImage(action) {
    const listing = this.imagePositionListing;
    if (this._destroyed || !listing) return false;
    switch (action) {
      case "firstImage":
        return listing.currentIndex > 0;
      case "previousImage":
        return this.canStepImage(-1);
      case "nextImage":
        return this.canStepImage(1);
      case "lastImage":
        return listing.currentIndex < listing.total - 1;
      default:
        return false;
    }
  }

  canStepImage(direction) {
    const listing = this.imagePositionListing;
    if (this._destroyed || !listing || listing.total < 2) return false;
    const index = listing.currentIndex + direction;
    return (
      lumine.config.get("image-editor.scrollCycle") !== false ||
      (index >= 0 && index < listing.total)
    );
  }

  async commitImagePosition(focus) {
    if (!this.imagePositionListing) return;
    const input = this.refs.imagePositionInput;
    const entered = Number(input.value);
    if (focus) this.element.focus();
    if (this.imagePositionCommit) return this.imagePositionCommit;
    const currentPath = this.editor.getPath();
    const currentLoad = this.loadingAbortController;
    const generation = this.imagePositionGeneration;
    const navigate = async () => {
      const listing = await this.navigator.getCursor(currentPath);
      if (
        this._destroyed ||
        currentPath !== this.editor.getPath() ||
        currentLoad !== this.loadingAbortController ||
        generation !== this.imagePositionGeneration ||
        listing.currentIndex < 0
      )
        return;
      const index =
        Number.isInteger(entered) && entered >= 1
          ? Math.min(entered, listing.files.length) - 1
          : listing.currentIndex;
      input.value = String(index + 1);
      if (index !== listing.currentIndex) await this.loadImageFromNavigation(listing.files[index]);
      if (!this._destroyed) await this.refreshImagePosition();
    };
    const pending = (this.imagePositionCommit = navigate());
    try {
      await pending;
    } finally {
      if (this.imagePositionCommit === pending) this.imagePositionCommit = null;
    }
  }

  showFileList() {
    if (this._destroyed) return;
    if (!this.editor.getPath()) {
      lumine.notifications.addWarning("Save this image before browsing its folder.");
      return;
    }
    this.fileListView ||= new (require("./file-list"))(this, {
      getLauncher: () => require("./main").getLauncher(),
      getOpenExternal: () => require("./main").getOpenExternal(),
    });
    return this.fileListView.show();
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
    if (this.editor.getFileState() === "unmodified") return true;

    const source = this.editor.document;
    const revision = this.editor.getPaneItemRevision();
    const pixels = source.pixelRevision;
    const historyEntry = source.historyManager.getCurrentState();
    const state = source.fileState;
    this.navigationConfirmationPending = true;
    try {
      const window = lumine.workspace.getWindowForElement(this.element);
      const response = await window.confirm({
        message: `Save changes to ${this.editor.getTitle()}?`,
        detail: "Your changes will be lost if you move to another image without saving.",
        buttons: ["Save", "Cancel", "Don't Save"],
      });

      this._assertCurrentLoad(load);
      // Another split can edit or retarget the document during this prompt.
      // Neither Save nor Don't Save applies to those later changes.
      if (
        source !== this.editor.document ||
        revision !== this.editor.getPaneItemRevision() ||
        pixels !== source.pixelRevision ||
        historyEntry !== source.historyManager.getCurrentState() ||
        state !== source.fileState ||
        source.operationQueue.running ||
        this.isSaving
      )
        return false;
      // A failed save keeps the user where their work is.
      if (response === 0) return (await this.save()) === true && source.fileState === "unmodified";
      return response === 2;
    } finally {
      this.navigationConfirmationPending = false;
    }
  }

  async loadImageFromNavigation(imagePath, { signal, pending = false, step = false } = {}) {
    // Keep the original navigation alive while its save question is awaiting an answer.
    if (!imagePath || this._destroyed || this.isSaving || this.navigationConfirmationPending)
      return false;
    const source = this.editor.document;
    if (source.operationQueue.running) {
      const revision = this.editor.getPaneItemRevision();
      await source.operationQueue.whenIdle();
      if (
        this._destroyed ||
        this.editor.document !== source ||
        revision !== this.editor.getPaneItemRevision() ||
        signal?.aborted ||
        this.isSaving
      )
        return false;
    }
    const currentLoad = this._beginImageLoad(signal);
    currentLoad.navigation = true;
    let encodedPath;
    try {
      this._assertCurrentLoad(currentLoad);
      if (pending) {
        if (this.editor.getFileState() !== "unmodified" || this.editor.isTemporary()) return false;
      } else if (!(await this.confirmDiscardingEdits(currentLoad))) {
        return false;
      }
      this._assertCurrentLoad(currentLoad);
      const previousFile = this.editor.file;
      if (step) currentLoad.step = { from: previousFile, target: imagePath };
      const previousPixels = source.pixelRevision;
      const previousHistoryEntry = this.historyManager.getCurrentState();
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
      encodedPath = sharedPixels
        ? URL.createObjectURL(sharedPixels)
        : await this._svgBlobUrl(
            `${lumine.application.getMediaURL(imagePath)}?v=${paths.cacheKeyForStats(stats)}`,
            imagePath,
            currentLoad.signal,
          );
      // Even a small compressed file can take several frames to decode. Keep
      // its pixels and fit off screen until this request is ready and current.
      const image = await this._decodeImage(encodedPath, true, currentLoad.signal);
      this._assertCurrentLoad(currentLoad);
      // A save, relocation or edit during decoding belongs to the existing
      // document. Never discard it on behalf of an earlier navigation request.
      if (
        this.isSaving ||
        source.operationQueue.running ||
        source.pixelRevision !== previousPixels ||
        this.editor.file !== previousFile ||
        this.historyManager.getCurrentState() !== previousHistoryEntry ||
        (pending && this.editor.getFileState() !== "unmodified")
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

      const imageData = this.calculateZoomForImage(image, encodedPath, {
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
      if (!currentLoad.cancelled && !this._destroyed && error.name !== "AbortError") {
        lumine.notifications.addError(
          error.code === "ENOENT" ? "Image file not found" : "Failed to load image",
          { detail: `Path: ${imagePath}\n\n${error.message}`, persistent: true },
        );
      }
      return false;
    } finally {
      this._releaseImageUrl(encodedPath);
      currentLoad.step = null;
      currentLoad.navigation = false;
      this._finishImageLoad(currentLoad);
      // Starting navigation cancelled the original load. If we never left
      // that document, it may still need its very first image.
      const needsFirstImage = !this.loaded && this.editor.document === source;
      if (
        !this._destroyed &&
        currentLoad === this.loadingAbortController &&
        (needsFirstImage ||
          (currentLoad.deferredReloadFile && currentLoad.deferredReloadFile === this.editor.file))
      ) {
        await this.updateImageURI();
      }
    }
  }

  calculateZoomForImage(
    img,
    encodedPath,
    { fit = this.auto, mode = this.zoomMode || "auto", area, restore } = {},
  ) {
    const { naturalWidth: width, naturalHeight: height } = img;
    let { zoom, translateX, translateY } = this;
    if (fit) {
      ({ zoom, translateX, translateY } = this.fittedViewport(width, height, mode));
    } else if (area) {
      // Keep the selected pixels in place, including a padded canvas origin.
      translateX += area.left * zoom;
      translateY += area.top * zoom;
    } else if (restore && (width !== this.originalWidth || height !== this.originalHeight)) {
      ({ zoom, translateX, translateY } = restore);
    }
    return { img, encodedPath, width, height, zoom, translateX, translateY, auto: this.auto };
  }

  _applyLoadedImage(imageData, { replaceDocument = true, clearSelection = false } = {}) {
    if (replaceDocument) this._invalidateDocumentWork();
    this.originalWidth = imageData.width;
    this.originalHeight = imageData.height;
    this.zoom = imageData.zoom;
    this.translateX = imageData.translateX;
    this.translateY = imageData.translateY;

    // Apply the source and viewport in one turn, before the next paint.
    this.setImageSource(imageData.encodedPath);
    if (imageData.blob && imageData.blob === this.editor.document.pixelBlob) {
      this.displayedPixelRevision = this.editor.document.pixelRevision;
      this.displayedDocumentGeneration = this.editor.documentGeneration;
    }
    if (replaceDocument) this.restoreCopyViewState();
    this._applyTransform();
    this.refs.image.style.display = "";
    if (clearSelection) this.setSelectionVisibility(false);
  }

  _invalidateDocumentWork() {
    this.canvasPool.clear();
    this.mouseHandler.reset();
    this.documentGeneration++;
    if (this.autoRotateController) {
      this.autoRotateController.abort();
      this.autoRotateController = null;
      if (!this._destroyed) lumine.commands.invalidateAvailability();
    }
    this.cancelDeferredFilter?.();
    this.previewRevision = (this.previewRevision ?? 0) + 1;
    this.refs.image.onload = null;
    this.refs.image.onerror = null;
    this.emitter.emit("will-replace-document");
  }

  applyImageWithMetadata(imagePath, imageData, stats, fromSharedPixels, currentLoad) {
    let presented;
    this.editor.load(imagePath, () => {
      this.readOnly = path.extname(imagePath).toLowerCase() === ".svg";
      this.imageSize = stats.size;
      this.noteShownFile(imagePath, fromSharedPixels ? null : stats);
      this.zoomMode = "auto";
      this.auto = true;
      this._applyLoadedImage(imageData);
      presented = this.finishImagePresentation(currentLoad);
      this._skipNextReload = true;
      this.setSelectionVisibility(false);
      this.selectionStartImg = { x: 0, y: 0 };
      this.selectionEndImg = { x: 0, y: 0 };
      this.mouseHandler.reset();
    });
    this.emitter.emit("mouse-position", { imgX: null, imgY: null });
    return presented;
  }

  ensureInitialHistorySaved() {
    if (this.readOnly) return false;
    this.editor.terminatePendingState();
    this.historyManager.ensureInitialSaved(() => this.saveToHistory());
    return true;
  }

  async _svgBlobUrl(imageUrl, filePath, signal) {
    if (!filePath || path.extname(filePath).toLowerCase() !== ".svg") return imageUrl;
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

  getSelectionArea() {
    const hasVisibleSelection =
      this.refs.selectionBox && this.refs.selectionBox.style.display !== "none";
    return selection.getSelectionArea(
      this.selectionStartImg,
      this.selectionEndImg,
      this.refs.image.naturalWidth,
      this.refs.image.naturalHeight,
      hasVisibleSelection,
    );
  }

  // A flat drag acts like no selection. A real rectangle wholly outside the
  // image has no pixels to filter or copy.
  getFilterArea() {
    const area = this.getSelectionArea();
    if (area || selection.getSelectionBounds(this.selectionStartImg, this.selectionEndImg))
      return area;
    const { naturalWidth: width, naturalHeight: height } = this.refs.image;
    return { left: 0, top: 0, width, height, hasSelection: false };
  }

  setSelectionVisibility(visible) {
    this.selectionRevision++;
    this.selectionVisible = visible;
    this.refs.selectionBox.style.display = visible ? "block" : "none";
    this.emitter.emit("selection-visibility-changed", visible);
  }

  cropToSelection() {
    if (this.readOnly) return;
    return this.runImageEdit("Crop to Selection", (operation) => {
      if (!this.refs.selectionBox || this.refs.selectionBox.style.display === "none") {
        lumine.notifications.addWarning("No selection", {
          description: "Please create a selection first by dragging with the left mouse button.",
        });
        return;
      }
      if (!this.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }

      const area = this.getSelectionArea();
      if (!area || area.width === 0 || area.height === 0) {
        lumine.notifications.addWarning("Invalid selection", {
          description: "Selection has no area.",
        });
        return;
      }

      return this.applySelectionCanvas(area, operation);
    });
  }

  resizeCanvasToSelection() {
    if (this.readOnly) return;
    return this.runImageEdit("Resize Canvas to Selection", (operation) => {
      if (!this.refs.selectionBox || this.refs.selectionBox.style.display === "none") {
        lumine.notifications.addWarning("No selection", {
          description: "Please create a selection first by dragging with the left mouse button.",
        });
        return;
      }
      if (!this.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }

      const area = selection.getSelectionBounds(this.selectionStartImg, this.selectionEndImg);
      if (!area) {
        lumine.notifications.addWarning("Invalid selection", {
          description: "Selection has no area.",
        });
        return;
      }
      if (area.width > 10000 || area.height > 10000) {
        lumine.notifications.addError("Invalid dimensions", {
          description: "The selected canvas must be no larger than 10000×10000 pixels.",
        });
        return;
      }

      return this.applySelectionCanvas(area, operation);
    });
  }

  applySelectionCanvas(area, operation) {
    const canvas = transforms.resizeCanvasToArea(
      this.refs.image,
      area.left,
      area.top,
      area.width,
      area.height,
      this.canvasPool,
    );
    return this.applyCanvas(canvas, {
      operation,
      area,
      clearSelection: true,
      releaseCanvas: () => this.returnCanvasToPool(canvas),
    });
  }

  skipNeutralFilter(label) {
    // Keep an awaited command behind earlier work, without marking the file
    // dirty, taking ownership of the pending tab or allocating a bitmap.
    if (this.editor.document.operationQueue.running || this.pixelSyncPromise)
      return this.runImageOperation(label, () => {});
    return Promise.resolve();
  }

  blurImage(blurLevel) {
    if (blurLevel <= 0) return this.skipNeutralFilter("Blur");
    if (!canvasFilters.supportsCanvasFilter()) {
      lumine.notifications.addError("Blur is unavailable", {
        description: "This platform does not support canvas filters.",
      });
      return;
    }
    return this.runFilterOperation({
      label: "Blur",
      // The slider is a standard deviation, which is what blur() takes, so the
      // doubling that fed the old approximation carries over unchanged.
      apply: (ctx, area) =>
        canvasFilters.blurRegion(ctx, area, blurLevel * 2, {
          // A selection blurs from its own pixels. The old loop could not
          // reach past the buffer it was handed, and a selection that pulled
          // in its surroundings would dissolve rather than soften.
          sampleWithinArea: area.hasSelection,
        }),
      defer: true,
    });
  }

  sharpenImage(strength) {
    if (strength === 0) return this.skipNeutralFilter("Sharpen");
    return this.runFilterOperation({
      label: "Sharpen",
      filter: "applySharpenKernel",
      args: (area) => [area.width, area.height, strength],
      defer: true,
    });
  }

  applyGrayscale(amount = 100) {
    if (amount <= 0) return this.skipNeutralFilter("Grayscale");
    return this.runFilterOperation({
      label: "Grayscale",
      filter: "applyGrayscaleAmount",
      args: [amount],
    });
  }

  invertColors() {
    return this.runFilterOperation({ label: "Invert Colors", filter: "invertColors" });
  }

  applySepia() {
    return this.runFilterOperation({ label: "Sepia", filter: "applySepia" });
  }

  applyBrightnessContrast(brightness, contrast) {
    if (brightness === 0 && contrast === 0) return this.skipNeutralFilter("Brightness / Contrast");
    return this.runFilterOperation({
      label: "Brightness / Contrast",
      filter: "applyBrightnessContrast",
      args: [brightness, contrast],
    });
  }

  applySaturation(saturation) {
    if (saturation === 0) return this.skipNeutralFilter("Saturation");
    return this.runFilterOperation({
      label: "Saturation",
      filter: "applySaturation",
      args: [saturation],
    });
  }

  applyHueShift(hueShift) {
    if (hueShift === 0 || hueShift === 360) return this.skipNeutralFilter("Hue Shift");
    return this.runFilterOperation({
      label: "Hue Shift",
      filter: "applyHueShift",
      args: [hueShift],
      defer: true,
    });
  }

  applyPosterize(levels) {
    return this.runFilterOperation({
      label: "Posterize",
      filter: "applyPosterize",
      args: [levels],
    });
  }

  autoAdjustColors() {
    return this.runFilterOperation({ label: "Auto Adjust Colors", filter: "autoAdjustColors" });
  }

  runFilterOperation({ label = "Filter Image", apply, filter, args = [], defer = false }) {
    return this.runImageEdit(label, (operation) => {
      if (!this.loaded || this.readOnly) return;
      const area = this.getFilterArea();
      if (!area) {
        lumine.notifications.addWarning("The selection does not overlap the image.");
        return;
      }
      if (defer) this.editor.terminatePendingState();

      const run = async () => {
        const parameters = filter && typeof args === "function" ? args(area) : args;
        // A clipped selection can cover the entire image. Keep the selection
        // in place, but avoid the renderer readback and the one-shot worker.
        if (
          filter &&
          area.width === this.refs.image.naturalWidth &&
          area.height === this.refs.image.naturalHeight &&
          this.canTransformInWorker()
        ) {
          return this.transformLargeImage("filter", [filter, ...parameters], operation);
        }
        const canvas = transforms.imageToCanvas(this.refs.image, this.canvasPool);
        const ctx = canvas.getContext("2d");
        let edit;
        try {
          edit = this.prepareCanvasEdit(true);
          if (filter) {
            const data = ctx.getImageData(area.left, area.top, area.width, area.height);
            if (area.width * area.height >= 1_000_000) {
              const { applyFilter } = require("./async-filter");
              const pixels = await applyFilter(data, filter, parameters, operation.signal);
              operation.signal.throwIfAborted();
              ctx.putImageData(
                new ImageData(pixels, area.width, area.height, { colorSpace: data.colorSpace }),
                area.left,
                area.top,
              );
            } else {
              filters[filter](data, ...parameters);
              ctx.putImageData(data, area.left, area.top);
            }
          } else {
            apply(ctx, area);
          }
          operation.signal.throwIfAborted();
        } catch (error) {
          this.returnCanvasToPool(canvas);
          throw error;
        }
        return this.applyCanvas(canvas, {
          edit,
          operation,
          releaseCanvas: () => this.returnCanvasToPool(canvas),
        });
      };
      if (!defer) return run();
      return this.runAfterSpinnerPaint(run, operation.signal);
    });
  }

  runAfterSpinnerPaint(run, signal) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", cancel);
        this.cancelDeferredFilter = this.deferredFilterRun = null;
        this.filterInProgress = false;
      };
      const cancel = () => {
        this.deferredFilterFrame.cancel();
        cleanup();
        resolve();
      };
      this.cancelDeferredFilter = cancel;
      signal.addEventListener("abort", cancel, { once: true });
      this.filterInProgress = true;
      this.deferredFilterRun = () => {
        cleanup();
        run().then(resolve, reject);
      };
      // Animation frame callbacks run before paint. Give the spinner a frame
      // on screen before entering synchronous canvas operations.
      this.deferredFilterFramesLeft = 2;
      this.scheduleDeferredFilter();
    });
  }

  commitCanvas(canvas, options = {}) {
    if (options.operation || options.recordHistory === false) {
      return this.applyCanvas(canvas, options);
    }
    let started = false;
    return this.runImageEdit("Edit Image", (operation) => {
      started = true;
      return this.applyCanvas(canvas, { ...options, operation });
    }).finally(() => {
      if (!started) options.releaseCanvas?.();
    });
  }

  prepareCanvasEdit(recordHistory, source = this.refs.image, viewport = this.historyViewport()) {
    const document = this.editor.document;
    const history = document.historyManager;
    const shared = recordHistory && !this.readOnly;
    if (shared) this.editor.terminatePendingState();
    // Stage the undo baseline without updating history before the commit.
    // A worker can return the baseline together with its transformed bitmap.
    const initial =
      shared && history.needsInitialSave ? this.captureHistoryFrame(source, viewport) : null;
    return {
      document,
      generation: this.documentGeneration,
      initial,
      shared,
      viewport,
    };
  }

  async applyCanvas(
    canvas,
    { operation, recordHistory = true, releaseCanvas, area, clearSelection, edit } = {},
  ) {
    let releaseAfterEncode = releaseCanvas;
    try {
      const { document, generation, initial, shared, viewport } =
        edit ?? this.prepareCanvasEdit(recordHistory);
      const history = document.historyManager;
      const previewRevision = shared
        ? null
        : (this.previewRevision = (this.previewRevision ?? 0) + 1);
      const viewIsCurrent = () =>
        !this._destroyed &&
        this.editor.document === document &&
        generation === this.documentGeneration &&
        (shared || this.previewRevision === previewRevision);
      const { width, height } = canvas;
      const blob = await transforms.canvasToBlob(canvas);
      operation?.signal.throwIfAborted();
      if (!blob) throw new Error("Could not encode the image");
      if (document.destroyed || (!shared && !viewIsCurrent())) return;

      const publish = (nextViewport) => {
        history.ensureInitialSaved(() => this.recordHistoryFrame(history, initial));
        history.updateCurrentState(viewport);
        const entry = history.beginEntry(nextViewport ?? viewport, { width, height });
        if (entry?.compact) {
          releaseAfterEncode = null;
          void transforms
            .canvasToBlob(canvas, ...encodingFor(entry))
            .then(
              (compactBlob) => history.settleEntry(entry, compactBlob || blob),
              () => history.settleEntry(entry, blob),
            )
            .finally(() => releaseCanvas?.());
        } else {
          history.settleEntry(entry, blob);
        }
        document.publishPixels({
          blob,
          width,
          height,
          source: this.editor,
          historyEntry: entry,
          transformed: edit?.transformed,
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
    // The edit belongs to the document even if the initiating pane closes.
    // Previews belong only to their view and can be superseded during decode.
    const url = URL.createObjectURL(blob);
    try {
      const image = await this._decodeImage(url, true, operation?.signal);
      operation?.signal.throwIfAborted();
      if (document.destroyed) return;
      const data = isCurrent() ? this.calculateZoomForImage(image, url, { area, restore }) : null;
      if (!data && !publish) return;

      operation?.commit();
      publish?.(data);
      if (data && isCurrent()) {
        data.blob = blob;
        if (restore) this.shownFile = null;
        await this.displayOperationImage(data, isCurrent, clearSelection);
        if (publish && isCurrent()) this.emitter.emit("did-change-display");
      }
    } finally {
      this._releaseImageUrl(url);
    }
  }

  async displayOperationImage(data, isCurrent, clearSelection) {
    this._applyLoadedImage(data, { replaceDocument: false, clearSelection });
    // The queue must still wait for the displayed element before reading pixels.
    try {
      await this.refs.image.decode();
    } catch (error) {
      if (isCurrent()) throw error;
      return;
    }
    if (isCurrent()) this.emitter.emit("did-update");
  }

  autoRotate() {
    if (this.autoRotateController) return;
    return this.runImageEdit("Auto Rotate", (operation) => this.detectAndRotate(operation));
  }

  async detectAndRotate(operation) {
    if (this._destroyed || !this.loaded || this.readOnly) return;

    const documentModel = this.editor.document;
    const load = this.loadingAbortController;

    const generation = this.documentGeneration;
    const displayUrl = this._displayUrl;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, operation.signal]);
    const isCurrent = () =>
      !signal.aborted &&
      this.editor.document === documentModel &&
      this.documentGeneration === generation &&
      this.loadingAbortController === load &&
      this._displayUrl === displayUrl;

    this.autoRotateController = controller;
    lumine.commands.invalidateAvailability();
    const window = lumine.workspace.getWindowForElement(this.element);
    try {
      await this.refs.image.decode();
      if (!isCurrent()) return;
      const blob = await this.captureSnapshotPixels(MAX_ORIENTATION_IMAGE_DIMENSION);
      if (!isCurrent()) return;
      if (!blob) throw new Error("Could not read image pixels");

      const { detectOrientation } = require("./auto-orientation");
      const image = Buffer.from(await blob.arrayBuffer());
      if (!isCurrent()) return;
      const { degrees, confidence } = await detectOrientation(image, { signal });
      if (!isCurrent()) return;

      if (degrees == null || !(confidence >= MIN_ORIENTATION_CONFIDENCE)) {
        lumine.notifications.addWarning("Could not determine image orientation", { window });
      } else if (degrees === 0) {
        lumine.notifications.addInfo("No rotation needed", { window });
      } else {
        await this.rotateInOperation(degrees, operation);
      }
    } catch (error) {
      if (isCurrent()) {
        lumine.notifications.addError("Failed to detect image orientation", {
          window,
          detail: error.message,
        });
      }
    } finally {
      if (this.autoRotateController === controller) {
        this.autoRotateController = null;
        if (!this._destroyed) lumine.commands.invalidateAvailability();
      }
    }
  }

  rotate(degrees) {
    return this.runImageEdit("Rotate Image", (operation) =>
      this.rotateInOperation(degrees, operation),
    );
  }

  rotateInOperation(degrees, operation) {
    return this.transformImage("rotateImage", [degrees], operation);
  }

  canTransformInWorker() {
    const image = this.refs.image;
    return (
      !this.readOnly &&
      image.naturalWidth * image.naturalHeight >= ASYNC_TRANSFORM_PIXELS &&
      typeof this.window.Worker === "function" &&
      typeof createImageBitmap === "function" &&
      typeof OffscreenCanvas === "function" &&
      typeof ImageBitmapRenderingContext === "function"
    );
  }

  transformImage(name, args, operation) {
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    if (this.canTransformInWorker()) return this.transformLargeImage(name, args, operation);
    const canvas = transforms[name](this.refs.image, ...args, this.canvasPool);
    return this.applyCanvas(canvas, {
      operation,
      releaseCanvas: () => this.returnCanvasToPool(canvas),
      clearSelection: true,
    });
  }

  async transformLargeImage(name, args, operation) {
    const { signal } = operation;
    const edit = this.prepareCanvasEdit(true, null);
    const { document, viewport } = edit;
    const initial = document.historyManager.needsInitialSave && !edit.initial;
    // Never reopen the path. Pending navigation, previews and an external
    // rewrite can all differ from the accepted pixels in this pane.
    let blob = this.displayedBlob();
    // Plot previews often carry a small PNG describing millions of pixels.
    // Pass those exact bytes to the worker without decoding them in the UI.
    if (
      !blob &&
      this._displayUrl?.length <= 2 * 1024 * 1024 &&
      this._displayUrl.startsWith("data:image/png;base64,")
    ) {
      blob = require("./snapshot").decodeDataUrl(this._displayUrl);
    }
    const image = this.refs.image;
    const capture = blob ? null : () => createImageBitmap(image);
    let result;
    try {
      result = await document.transform({ name, args, capture, blob, initial }, signal);
      signal.throwIfAborted();
      if (initial) {
        const baseline = transforms.canvasFromBitmap(result.original);
        edit.initial = this.encodeHistoryFrame(baseline, viewport, document.historyManager, () => {
          baseline.width = 0;
        });
      }
      const canvas = transforms.canvasFromBitmap(result.output);
      edit.transformed = true;
      return this.applyCanvas(canvas, {
        edit,
        operation,
        clearSelection: name !== "filter",
        releaseCanvas: () => {
          canvas.width = 0;
        },
      });
    } finally {
      result?.output.close();
      result?.original?.close();
    }
  }

  freeRotate(degrees, trim = true, { expandCanvas = true, original } = {}) {
    return this.runImageEdit("Rotate Image", async (operation) => {
      if (!this.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }

      // Keep a live preview on screen until the final frame can replace it.
      // Both the edit and its undo baseline must read the pre-preview pixels.
      let source = this.refs.image;
      let edit;
      if (original) {
        if (this._displayUrl !== original.previewUrl) return;
        source = await this._decodeImage(original.url, true, operation.signal);
        operation.signal.throwIfAborted();
        if (this._destroyed || this._displayUrl !== original.previewUrl) return;
        edit = this.prepareCanvasEdit(true, source, original.viewport);
      }
      const canvas = transforms.freeRotateImage(
        source,
        degrees,
        { expandCanvas, trim },
        this.canvasPool,
      );
      return this.applyCanvas(canvas, {
        operation,
        edit,
        releaseCanvas: () => this.returnCanvasToPool(canvas),
        clearSelection: true,
      });
    });
  }

  flipHorizontal() {
    return this.runImageEdit("Flip Horizontally", (operation) =>
      this.transformImage("flipHorizontal", [], operation),
    );
  }

  flipVertical() {
    return this.runImageEdit("Flip Vertically", (operation) =>
      this.transformImage("flipVertical", [], operation),
    );
  }

  resizeImage(newWidth, newHeight) {
    return this.runImageEdit("Resize Image", (operation) => {
      if (!this.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }
      if (newWidth < 1 || newHeight < 1 || newWidth > 10000 || newHeight > 10000) {
        lumine.notifications.addError("Invalid dimensions", {
          description: "Width and height must be between 1 and 10000 pixels.",
        });
        return;
      }

      const canvas = transforms.resizeImage(this.refs.image, newWidth, newHeight, this.canvasPool);

      return this.applyCanvas(canvas, {
        operation,
        releaseCanvas: () => this.returnCanvasToPool(canvas),
        clearSelection: true,
      });
    });
  }

  async save() {
    if (!this.editor.getPath()) return this.saveImage();
    return (
      (await this.runImageOperation(
        "Save Image",
        (operation) => this.saveToPath(this.editor.getPath(), operation),
        { trackPath: true },
      )) ?? false
    );
  }

  async saveWithPreflight(beforeSave, { onlyIfModified = false } = {}) {
    return (
      (await this.runImageOperation(
        "Save Image",
        (operation) => {
          const document = this.editor.document;
          const filePath = document.getPath();
          if (!filePath || !this.loaded) return false;
          if (onlyIfModified && document.fileState === "unmodified") return true;
          const revision = this.editor.getPaneItemRevision();
          const isCurrent = () =>
            !this._destroyed &&
            this.editor.document === document &&
            this.editor.getPaneItemRevision() === revision &&
            document.getPath() === filePath;
          return this.saveToPath(filePath, operation, {
            beforeWrite: async () => {
              if (!isCurrent()) return false;
              document.reconcileFile();
              if (document.externalChangePending) document.confirmExternalChange();
              await beforeSave();
              return isCurrent();
            },
          });
        },
        { reportErrors: false, trackPath: true },
      )) ?? false
    );
  }

  async saveImage(destination) {
    const document = this.editor.document;
    const useDialog = destination == null;
    if (this._destroyed || !this.loaded || (useDialog && document.saveDialogPending)) return false;
    this.editor.terminatePendingState();
    const revision = this.editor.getPaneItemRevision();
    const currentPath = this.editor.getPath();
    if (useDialog) document.setSaveDialogPending(true);
    try {
      const filePath = destination ?? (await fileOps.chooseSavePath(this.refs.image, currentPath));
      if (
        !filePath ||
        this._destroyed ||
        this.editor.document !== document ||
        this.editor.getPaneItemRevision() !== revision ||
        document.getPath() !== currentPath
      )
        return false;
      return (
        (await this.runImageOperation(
          "Save Image As",
          (operation) => this.saveToPath(filePath, operation, { saveAs: true }),
          { reportErrors: useDialog, trackPath: true },
        )) ?? false
      );
    } catch (error) {
      if (!useDialog) throw error;
      if (!this._destroyed)
        lumine.notifications.addError("Failed to save image", { detail: error.message });
      return false;
    } finally {
      if (useDialog) document.setSaveDialogPending(false);
    }
  }

  async saveToPath(filePath, operation, { saveAs = false, beforeWrite } = {}) {
    if (!this.loaded || !filePath) return false;
    if (this.readOnly && !saveAs) {
      lumine.notifications.addWarning("This image is read-only");
      return false;
    }
    this.editor.terminatePendingState();
    const document = this.editor.document;
    const originalPath = document.getPath();
    const originalFile = document.file;
    const currentBinding = () => !document.destroyed && document.file === originalFile;
    if (saveAs) document.assertSaveDestination(filePath);
    let releaseDestination;
    document.setSaving(true);
    try {
      const prepareWrite = () => {
        if (!currentBinding()) return false;
        if (saveAs) releaseDestination = document.reserveSaveDestination(filePath);
        return beforeWrite ? beforeWrite() : true;
      };
      const result = await fileOps.saveImage(
        this.refs.image,
        filePath,
        operation,
        prepareWrite,
        this.displayedPng(),
      );
      if (!result) return false;
      if (!currentBinding()) return true;
      const { stats } = result;
      document.historyManager.reset();
      document.lastSelfWrite = stats
        ? { path: filePath, mtimeMs: stats.mtimeMs, size: stats.size }
        : null;
      if (!this._destroyed && this.editor.document === document) {
        this.noteShownFile(filePath, stats);
        if (originalPath !== filePath) this._skipNextReload = true;
      }
      if (originalPath !== filePath) document.setPath(filePath);
      document.didSave();
      return true;
    } finally {
      releaseDestination?.();
      document.setSaving(false);
    }
  }

  // Record the file this view just wrote, so the watcher event that write raises
  // can be told apart from a genuine external change.
  noteSelfWrite(filePath, stats) {
    this.lastSelfWrite = stats
      ? { path: filePath, mtimeMs: stats.mtimeMs, size: stats.size }
      : null;
  }

  isSelfWrite(filePath, stats) {
    const write = this.lastSelfWrite;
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

  copyPathToClipboard() {
    this.copyFilePathToClipboard({
      getPath: (filePath) => filePath,
    });
  }

  copyProjectPathToClipboard() {
    this.copyFilePathToClipboard({
      getPath: (filePath) => {
        const [_projectPath, relativePath] = lumine.project.relativizePath(filePath);
        return relativePath || filePath;
      },
    });
  }

  copyFilePathToClipboard({ getPath }) {
    const filePath = this.editor.getPath();
    if (!filePath) {
      lumine.notifications.addError("No file path available");
      return;
    }

    const text = getPath(filePath);
    lumine.clipboard.write(text);
  }

  displayedBlob() {
    // Revision numbers are local to a document. The pane can already have
    // a new document while still presenting the old image.
    const { document, documentGeneration } = this.editor;
    if (
      this.displayedDocumentGeneration !== documentGeneration ||
      this.displayedPixelRevision !== document.pixelRevision ||
      this.refs.image.src !== this._displayUrl
    )
      return null;
    return document.pixelBlob;
  }

  displayedPng() {
    const blob = this.displayedBlob();
    return transforms.isCanvasPng(blob) ? blob : null;
  }

  copySelectionToClipboard() {
    return this.runImageOperation("Copy Selection", (operation) => {
      if (!this.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }
      if (this.readOnly) return;

      const area = this.getFilterArea();
      if (!area) {
        lumine.notifications.addWarning("The selection does not overlap the image.");
        return;
      }

      return selection.copyToClipboard(
        this.refs.image,
        area.left,
        area.top,
        area.width,
        area.height,
        operation,
        this.displayedPng(),
      );
    });
  }

  autoSelect(borderPercent = 0) {
    return this.runImageOperation(
      borderPercent ? "Auto Select With Border" : "Auto Select",
      async (operation) => {
        if (!this.loaded) {
          lumine.notifications.addError("Image not loaded");
          return;
        }
        if (this.readOnly) return;

        const tolerance = lumine.config.get("image-editor.autoSelectTolerance") ?? 30;
        const revision = this.selectionRevision;
        const generation = this.documentGeneration;
        const source = this._displayUrl;
        const isCurrent = () =>
          !operation.signal.aborted &&
          source === this._displayUrl &&
          !this.mouseHandler.selecting &&
          !this.mouseHandler.moving &&
          !this.mouseHandler.resizing &&
          !this._destroyed &&
          generation === this.documentGeneration &&
          revision === this.selectionRevision;
        const scan = selection.autoSelectContent(
          this.refs.image,
          tolerance,
          borderPercent,
          isCurrent,
        );
        const result = scan?.then ? await scan : scan;
        if (!result || !isCurrent()) return;

        if (!result.success) {
          if (result.reason === "no-content") {
            lumine.notifications.addWarning("No content detected", {
              description:
                "Could not detect content boundaries. Try adjusting the tolerance in settings.",
            });
          } else if (result.reason === "entire-image") {
            lumine.notifications.addInfo("Entire image is content", {
              description: "No background detected. The entire image appears to be content.",
            });
          }
          return;
        }

        this.selectionStartImg = result.start;
        this.selectionEndImg = result.end;
        this.setSelectionVisibility(true);
        this.updateSelectionBox();
      },
    );
  }

  selectAll() {
    return this.runImageOperation("Select All", () => {
      if (!this.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }
      if (this.readOnly) return;

      this.selectionStartImg = { x: 0, y: 0 };
      this.selectionEndImg = {
        x: this.refs.image.naturalWidth,
        y: this.refs.image.naturalHeight,
      };
      this.setSelectionVisibility(true);
      this.updateSelectionBox();
    });
  }

  selectVisibleArea() {
    return this.runImageOperation("Select Visible Area", () => {
      if (!this.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }
      if (this.readOnly) return;

      const result = selection.getVisibleArea(
        this.refs.imageContainer.offsetWidth,
        this.refs.imageContainer.offsetHeight,
        this.translateX,
        this.translateY,
        this.zoom,
        this.refs.image.naturalWidth,
        this.refs.image.naturalHeight,
      );

      if (!result) {
        lumine.notifications.addWarning("No visible area", {
          description: "Image is not visible in the current viewport.",
        });
        return;
      }

      this.selectionStartImg = result.start;
      this.selectionEndImg = result.end;
      this.setSelectionVisibility(true);
      this.updateSelectionBox();
    });
  }

  /**
   * Push the current settings into the history manager.
   *
   * Both limits used to be read once at construction and never again, so
   * changing either setting had no effect on an open editor for the rest of
   * the session.
   */
  _syncHistoryLimits() {
    this.historyManager.maxHistorySize = lumine.config.get("image-editor.maxHistorySize") || 50;
    this.historyManager.largeImagePixels =
      (lumine.config.get("image-editor.largeImagePixelThreshold") || 4) * 1e6;
  }

  historyViewport() {
    return {
      translateX: this.translateX,
      translateY: this.translateY,
      zoom: this.zoom,
      auto: this.auto,
    };
  }

  captureHistoryFrame(source = this.refs.image, viewport = this.historyViewport()) {
    const image = source ?? this.refs.image;
    const { naturalWidth: width, naturalHeight: height } = image;
    // After Save the previous history is gone, but the displayed lossless
    // PNG is still the exact baseline of the next edit.
    if (image === this.refs.image && width * height <= this.historyManager.largeImagePixels) {
      const png = this.displayedPng();
      if (png) return { width, height, viewport, pixels: Promise.resolve(png) };
    }
    if (!source) return null; // Capture on the transform worker instead.
    const canvas = this.getPooledCanvas(width, height);
    canvas.getContext("2d").drawImage(source, 0, 0);
    return this.encodeHistoryFrame(canvas, viewport, this.historyManager, () =>
      this.returnCanvasToPool(canvas),
    );
  }

  encodeHistoryFrame(canvas, viewport, history, release) {
    const { width, height } = canvas;
    const compact = width * height > history.largeImagePixels;
    const pixels = transforms
      .canvasToBlob(canvas, ...encodingFor({ compact }))
      .then((blob) => blob || (compact ? transforms.canvasToBlob(canvas) : null))
      .catch(() => null)
      .finally(release);
    return { width, height, viewport, pixels };
  }

  recordHistoryFrame(history, frame) {
    if (!frame) return;
    const entry = history.beginEntry(frame.viewport, frame);
    void frame.pixels.then((blob) => history.settleEntry(entry, blob));
  }

  saveToHistory() {
    if (!this.loaded || this.readOnly) return;
    this.recordHistoryFrame(this.historyManager, this.captureHistoryFrame());
  }

  isModified() {
    return this.historyManager.isModified();
  }

  updateHistoryButtonState() {
    const enabled = this.loaded && !this._destroyed && !this.readOnly;
    const editing = this.editor.document.operationQueue.hasPendingChanges;
    const undo = enabled && (editing || this.historyManager.canUndo());
    const redo = enabled && (editing || this.historyManager.canRedo());
    if (this.refs.undoButton.disabled === undo) this.refs.undoButton.disabled = !undo;
    if (this.refs.redoButton.disabled === redo) this.refs.redoButton.disabled = !redo;
  }

  undo() {
    return this.runImageEdit("Undo", (operation) => this.moveHistory(-1, operation));
  }

  redo() {
    return this.runImageEdit("Redo", (operation) => this.moveHistory(1, operation));
  }

  async moveHistory(direction, operation) {
    if (!this.loaded || this.readOnly) return;
    const document = this.editor.document;
    const generation = this.documentGeneration;
    const history = document.historyManager;
    const entry = history.history[history.historyIndex + direction];
    if (!entry) return;
    const blob = await history.blobFor(entry);
    operation.signal.throwIfAborted();
    if (!blob) throw new Error("That undo state could not be restored");
    if (document.destroyed) return;

    await this.commitOperationImage(blob, {
      document,
      operation,
      isCurrent: () =>
        !this._destroyed &&
        this.editor.document === document &&
        this.documentGeneration === generation,
      restore: entry,
      clearSelection: true,
      publish: () => {
        if (direction < 0) history.undo();
        else history.redo();
        document.publishPixels({
          blob,
          width: entry.imageWidth,
          height: entry.imageHeight,
          source: this.editor,
          historyEntry: entry,
        });
      },
    });
  }

  showResizeDialog() {
    const presentationDocument = this.document;
    const presentationWindow = presentationDocument.defaultView;
    const dialogs = dialogUtils.forDocument(presentationDocument);
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }

    let currentWidth = this.refs.image.naturalWidth;
    let currentHeight = this.refs.image.naturalHeight;
    let aspectRatio = currentWidth / currentHeight;

    const backdrop = dialogs.createDialogBackdrop();
    const {
      dialogElement,
      bodyElement,
      cleanup: dialogCleanup,
    } = dialogs.createDraggableDialog("Resize Image");
    dialogElement.classList.add("image-editor-preview-dialog");

    const infoElement = dialogs.createSelectionInfo(
      `Current size: ${currentWidth} × ${currentHeight} px`,
    );
    bodyElement.appendChild(infoElement);

    const { container: widthContainer, input: widthInput } = dialogs.createNumberInput({
      label: "Width (px)",
      default: currentWidth,
      min: 1,
      max: 10000,
    });
    const { container: heightContainer, input: heightInput } = dialogs.createNumberInput({
      label: "Height (px)",
      default: currentHeight,
      min: 1,
      max: 10000,
    });
    bodyElement.appendChild(widthContainer);
    bodyElement.appendChild(heightContainer);

    const { container: lockContainer, checkbox: lockCheckbox } = dialogs.createCheckbox(
      "lock-aspect-ratio",
      "Lock aspect ratio",
      true,
    );
    bodyElement.appendChild(lockContainer);

    const percentButtons = dialogs.createQuickButtons(
      [25, 50, 75, 100, 150, 200],
      (percent) => {
        widthInput.value = Math.round(currentWidth * (percent / 100));
        heightInput.value = Math.round(currentHeight * (percent / 100));
        scheduleResizePreview();
      },
      (v) => `${v}%`,
    );
    bodyElement.appendChild(percentButtons);

    const getResizeValues = () => [
      parseInt(widthInput.value) || currentWidth,
      parseInt(heightInput.value) || currentHeight,
    ];
    const previewPanel = dialogs.createPreviewPanel({
      sourceImage: this.refs.image,
      maxSourceSize: 1280,
      initialValues: getResizeValues(),
      renderPreview: (sourceCanvas, previewCanvas, values) => {
        preview.drawResized(sourceCanvas, previewCanvas, values[0], values[1]);
      },
      getOutputInfo: (values) => `Output: ${values[0]} x ${values[1]} px`,
    });
    bodyElement.appendChild(previewPanel.container);
    bodyElement.appendChild(previewPanel.infoElement);
    const scheduleResizePreview = () => previewPanel.schedulePreview(getResizeValues());
    const refreshSource = () => {
      const { naturalWidth, naturalHeight } = this.refs.image;
      if (currentWidth !== naturalWidth || currentHeight !== naturalHeight) {
        currentWidth = naturalWidth;
        currentHeight = naturalHeight;
        aspectRatio = currentWidth / currentHeight;
        infoElement.textContent = `Current size: ${currentWidth} × ${currentHeight} px`;
        widthInput.value = currentWidth;
        heightInput.value = currentHeight;
      }
      previewPanel.refreshSource(getResizeValues());
    };
    const imageLoadDisposable = new CompositeDisposable(
      this.onDidLoad(refreshSource),
      this.emitter.on("did-change-display", refreshSource),
    );

    let isUpdating = false;
    widthInput.addEventListener("input", () => {
      if (lockCheckbox.checked && !isUpdating) {
        isUpdating = true;
        heightInput.value = Math.round((parseInt(widthInput.value) || 1) / aspectRatio);
        isUpdating = false;
      }
      scheduleResizePreview();
    });
    heightInput.addEventListener("input", () => {
      if (lockCheckbox.checked && !isUpdating) {
        isUpdating = true;
        widthInput.value = Math.round((parseInt(heightInput.value) || 1) * aspectRatio);
        isUpdating = false;
      }
      scheduleResizePreview();
    });

    const { buttonContainer, cancelButton, applyButton } = dialogs.createButtonContainer(
      "Cancel",
      "Resize",
    );

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      dialogRegistration.dispose();
      replacementDisposable.dispose();
      previewPanel.cleanup();
      imageLoadDisposable.dispose();
      dialogCleanup();
      presentationDocument.removeEventListener("keydown", escapeHandler);
      presentationWindow.removeEventListener("unload", onPresentationClosed);
      if (presentationDocument.body.contains(backdrop))
        presentationDocument.body.removeChild(backdrop);
    };
    const replacementDisposable = this.emitter.on("will-replace-document", cleanup);
    const dialogRegistration = this.registerDialog(cleanup);

    cancelButton.addEventListener("click", cleanup);
    applyButton.addEventListener("click", () => {
      if (closed) return;
      const newWidth = parseInt(widthInput.value) || currentWidth;
      const newHeight = parseInt(heightInput.value) || currentHeight;
      if (newWidth !== currentWidth || newHeight !== currentHeight) {
        this.resizeImage(newWidth, newHeight);
      }
      cleanup();
    });

    dialogElement.appendChild(buttonContainer);
    backdrop.appendChild(dialogElement);
    presentationDocument.body.appendChild(backdrop);

    const escapeHandler = (e) => {
      if (e.key === "Escape") cleanup();
    };
    presentationDocument.addEventListener("keydown", escapeHandler);
    const onPresentationClosed = cleanup;
    presentationWindow.addEventListener("unload", onPresentationClosed, { once: true });

    previewPanel.renderNow(getResizeValues());
    widthInput.focus();
    widthInput.select();
  }

  showRotateAngleDialog() {
    const presentationDocument = this.document;
    const presentationWindow = presentationDocument.defaultView;
    const dialogs = dialogUtils.forDocument(presentationDocument);
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }

    const backdrop = dialogs.createDialogBackdrop();
    const {
      dialogElement,
      bodyElement,
      cleanup: dialogCleanup,
    } = dialogs.createDraggableDialog("Rotate Image");
    dialogElement.classList.add("image-editor-rotate-dialog");

    const formatAngle = (value) => `${Number.parseFloat(value || 0).toFixed(1)} deg`;

    const {
      container: sliderContainer,
      slider: angleSlider,
      valueLabel,
    } = dialogs.createSliderControl({
      label: "Angle (degrees)",
      min: -180,
      max: 180,
      default: 0,
      step: 0.1,
    });
    valueLabel.textContent = formatAngle(0);
    valueLabel.classList.add("dialog-angle-value");
    valueLabel.parentElement.removeChild(valueLabel);
    bodyElement.appendChild(sliderContainer);

    const quickButtons = dialogs.createQuickButtons(
      [-45, -30, -15, 0, 15, 30, 45],
      (angle) => {
        angleSlider.value = angle;
        valueLabel.textContent = formatAngle(angle);
        schedulePreview();
      },
      (angle) => formatAngle(angle),
    );
    quickButtons.classList.add("dialog-quick-angle-buttons");
    quickButtons.appendChild(valueLabel);
    bodyElement.appendChild(quickButtons);

    const { container: trimContainer, checkbox: trimCheckbox } = dialogs.createCheckbox(
      "trim-rotated-image",
      "Trim empty corners",
      true,
    );
    trimContainer.classList.add("dialog-checkbox-row");
    trimContainer.style.gap = "3px";
    trimCheckbox.style.margin = "0";
    bodyElement.appendChild(trimContainer);

    const previewPanel = dialogs.createPreviewPanel({
      sourceImage: this.refs.image,
      maxSourceSize: 1280,
      initialValues: [parseFloat(angleSlider.value), trimCheckbox.checked],
      renderPreview: (sourceCanvas, previewCanvas, values) => {
        this.renderRotatePreview(sourceCanvas, previewCanvas, values[0], values[1]);
      },
      getOutputInfo: (values) => this.getRotateOutputInfo(values[0], values[1]),
    });
    bodyElement.appendChild(previewPanel.container);
    bodyElement.appendChild(previewPanel.infoElement);

    const getPreviewValues = () => [parseFloat(angleSlider.value), trimCheckbox.checked];
    const schedulePreview = () => {
      previewPanel.schedulePreview(getPreviewValues());
    };

    angleSlider.addEventListener("input", () => {
      valueLabel.textContent = formatAngle(angleSlider.value);
      schedulePreview();
    });
    trimCheckbox.addEventListener("change", schedulePreview);
    const refreshSource = () => previewPanel.refreshSource(getPreviewValues());
    const imageLoadDisposable = new CompositeDisposable(
      this.onDidLoad(refreshSource),
      this.emitter.on("did-change-display", refreshSource),
    );

    const { buttonContainer, cancelButton, applyButton } = dialogs.createButtonContainer(
      "Cancel",
      "Rotate",
    );

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      dialogRegistration.dispose();
      replacementDisposable.dispose();
      previewPanel.cleanup();
      imageLoadDisposable.dispose();
      dialogCleanup();
      presentationDocument.removeEventListener("keydown", escapeHandler);
      presentationWindow.removeEventListener("unload", onPresentationClosed);
      if (presentationDocument.body.contains(backdrop))
        presentationDocument.body.removeChild(backdrop);
    };
    const replacementDisposable = this.emitter.on("will-replace-document", cleanup);
    const dialogRegistration = this.registerDialog(cleanup);

    cancelButton.addEventListener("click", cleanup);
    applyButton.addEventListener("click", () => {
      if (closed) return;
      const angle = parseFloat(angleSlider.value);
      if (angle !== 0) {
        this.freeRotate(angle, trimCheckbox.checked);
      }
      cleanup();
    });

    dialogElement.appendChild(buttonContainer);
    backdrop.appendChild(dialogElement);
    presentationDocument.body.appendChild(backdrop);

    const escapeHandler = (e) => {
      if (e.key === "Escape") cleanup();
    };
    presentationDocument.addEventListener("keydown", escapeHandler);
    const onPresentationClosed = cleanup;
    presentationWindow.addEventListener("unload", onPresentationClosed, { once: true });

    previewPanel.renderNow(getPreviewValues());
    angleSlider.focus();
  }

  renderRotatePreview(sourceCanvas, previewCanvas, angle, trim) {
    const rotatedCanvas = transforms.freeRotateImage(sourceCanvas, angle, {
      expandCanvas: true,
      trim,
    });
    preview.drawFitted(rotatedCanvas, previewCanvas);
  }

  getRotateOutputInfo(angle, trim) {
    const outputSourceWidth = this.refs.image.naturalWidth;
    const outputSourceHeight = this.refs.image.naturalHeight;
    const outputSize = trim
      ? transforms.calculateTrimmedRotationSize(outputSourceWidth, outputSourceHeight, angle)
      : transforms.calculateRotatedBounds(outputSourceWidth, outputSourceHeight, angle);
    return `Output: ${outputSize.width} x ${outputSize.height} px`;
  }

  createCanvasPreviewOptions(apply, maxSourceSize) {
    return preview.canvasOptions(this.document, this.refs.image, apply, maxSourceSize);
  }

  createAdjustmentPreviewOptions(apply, options) {
    return preview.adjustmentOptions(this.document, this.refs.image, apply, options);
  }

  showFreeRotateDialog() {
    const presentationDocument = this.document;
    const presentationWindow = presentationDocument.defaultView;
    const dialogs = dialogUtils.forDocument(presentationDocument);
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }

    const documentGeneration = this.documentGeneration;
    const originalSrc = this.refs.image.src;
    // Held across the whole preview session and put back on cancel, so it has
    // to outlive every preview frame that replaces it in the meantime.
    this.pinImageUrl(originalSrc);
    const originalWidth = this.originalWidth;
    const originalHeight = this.originalHeight;
    const originalZoom = this.zoom;
    const originalTranslateX = this.translateX;
    const originalTranslateY = this.translateY;
    const originalAuto = this.auto;
    const originalZoomMode = this.zoomMode;

    const backdrop = dialogs.createDialogBackdrop();
    const {
      dialogElement,
      bodyElement,
      cleanup: dialogCleanup,
    } = dialogs.createDraggableDialog("Free Rotate");

    const {
      container: sliderContainer,
      slider: angleSlider,
      valueLabel,
    } = dialogs.createSliderControl({
      label: "Angle (degrees)",
      min: -180,
      max: 180,
      default: 0,
      step: 0.5,
    });
    bodyElement.appendChild(sliderContainer);

    const quickButtons = dialogs.createQuickButtons(
      [-45, -30, -15, 0, 15, 30, 45],
      (angle) => {
        angleSlider.value = angle;
        valueLabel.textContent = `${angle}°`;
        schedulePreview();
      },
      (v) => `${v}°`,
    );
    bodyElement.appendChild(quickButtons);

    const { container: expandContainer, checkbox: expandCheckbox } = dialogs.createCheckbox(
      "expand-canvas",
      "Expand canvas to fit rotated image",
      true,
    );
    bodyElement.appendChild(expandContainer);

    const { container: autoPreviewContainer, checkbox: autoPreviewCheckbox } =
      dialogs.createCheckbox("auto-preview", "Auto preview", false);
    bodyElement.appendChild(autoPreviewContainer);

    let previewTimeout = null;
    let previewDecode = null;
    const stopPreview = () => {
      this.previewRevision = (this.previewRevision ?? 0) + 1;
      previewDecode?.dispose();
      previewDecode = null;
      if (previewTimeout != null) presentationWindow.clearTimeout(previewTimeout);
      previewTimeout = null;
    };
    const schedulePreview = () => {
      if (closed || documentGeneration !== this.documentGeneration) return;
      if (!autoPreviewCheckbox.checked) return;
      stopPreview();
      const timer = presentationWindow.setTimeout(() => {
        if (closed || documentGeneration !== this.documentGeneration || previewTimeout !== timer)
          return;
        previewTimeout = null;
        previewDecode = this.applyRotatePreview(
          originalSrc,
          originalWidth,
          originalHeight,
          parseFloat(angleSlider.value),
          expandCheckbox.checked,
          () => !closed && this.document === presentationDocument,
        );
      }, 150);
      previewTimeout = timer;
    };
    expandCheckbox.addEventListener("change", schedulePreview);

    angleSlider.addEventListener("input", () => {
      valueLabel.textContent = `${angleSlider.value}°`;
      schedulePreview();
    });

    autoPreviewCheckbox.addEventListener("change", () => {
      if (closed || documentGeneration !== this.documentGeneration) return;
      if (autoPreviewCheckbox.checked) {
        schedulePreview();
      } else {
        restoreOriginal();
      }
    });

    const restoreOriginal = () => {
      if (this._destroyed || documentGeneration !== this.documentGeneration) return;
      stopPreview();
      this.restoreOriginalImage(
        originalSrc,
        originalWidth,
        originalHeight,
        originalZoom,
        originalTranslateX,
        originalTranslateY,
        originalAuto,
        originalZoomMode,
      );
    };

    const { buttonContainer, cancelButton, applyButton } = dialogs.createButtonContainer(
      "Cancel",
      "Rotate",
    );

    let closed = false;
    let committingPreview = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      dialogRegistration.dispose();
      stopPreview();
      replacementDisposable.dispose();
      dialogCleanup();
      presentationDocument.removeEventListener("keydown", escapeHandler);
      presentationWindow.removeEventListener("unload", onPresentationClosed);
      if (presentationDocument.body.contains(backdrop))
        presentationDocument.body.removeChild(backdrop);
      if (!committingPreview) this.unpinImageUrl(originalSrc);
    };
    const replacementDisposable = new CompositeDisposable(
      this.emitter.on("will-replace-document", cleanup),
      this.emitter.on("did-change-display", cleanup),
    );
    const cancel = () => {
      if (closed) return;
      restoreOriginal();
      cleanup();
    };
    const dialogRegistration = this.registerDialog(cancel);

    cancelButton.addEventListener("click", cancel);
    applyButton.addEventListener("click", () => {
      if (closed || documentGeneration !== this.documentGeneration) return;
      const angle = parseFloat(angleSlider.value);
      if (angle === 0) {
        restoreOriginal();
        cleanup();
        return;
      }
      const expandCanvas = expandCheckbox.checked;
      const previewUrl = this._displayUrl;
      committingPreview = this.refs.image.src !== originalSrc;
      cleanup();
      if (!committingPreview) {
        this.freeRotate(angle, false, { expandCanvas });
        return;
      }
      const viewport = {
        zoom: originalZoom,
        translateX: originalTranslateX,
        translateY: originalTranslateY,
        auto: originalAuto,
      };
      const original = { url: originalSrc, previewUrl, viewport };
      void this.freeRotate(angle, false, { expandCanvas, original }).finally(() => {
        if (this._displayUrl === previewUrl) restoreOriginal();
        this.unpinImageUrl(originalSrc);
      });
    });

    dialogElement.appendChild(buttonContainer);
    backdrop.appendChild(dialogElement);
    presentationDocument.body.appendChild(backdrop);

    const escapeHandler = (e) => {
      if (e.key === "Escape") cancel();
    };
    presentationDocument.addEventListener("keydown", escapeHandler);
    const onPresentationClosed = cancel;
    presentationWindow.addEventListener("unload", onPresentationClosed, { once: true });

    angleSlider.focus();
  }

  applyRotatePreview(
    originalSrc,
    originalWidth,
    originalHeight,
    angle,
    expand,
    isCurrent = () => true,
  ) {
    const documentGeneration = this.documentGeneration;
    const tempImg = new this.window.Image();
    let disposed = false;
    tempImg.crossOrigin = "anonymous";
    const replacementDisposable = this.emitter.on("will-replace-document", () => {
      tempImg.onload = null;
      tempImg.onerror = null;
      tempImg.removeAttribute("src");
      replacementDisposable.dispose();
    });
    tempImg.onload = () => {
      replacementDisposable.dispose();
      tempImg.onload = null;
      tempImg.onerror = null;
      if (
        disposed ||
        this._destroyed ||
        documentGeneration !== this.documentGeneration ||
        !isCurrent()
      )
        return;
      const canvas = transforms.freeRotateImage(tempImg, angle, expand, this.canvasPool);
      // A preview frame, not an edit: it is replaced by the next tick of the
      // slider and undoing to it would mean nothing. Said outright here rather
      // than left implicit in what this happens not to call.
      this.commitCanvas(canvas, {
        recordHistory: false,
        releaseCanvas: () => this.returnCanvasToPool(canvas),
      });
    };
    tempImg.onerror = () => {
      replacementDisposable.dispose();
      tempImg.onload = null;
      tempImg.onerror = null;
    };
    tempImg.src = originalSrc;
    return new Disposable(() => {
      disposed = true;
      tempImg.onload = null;
      tempImg.onerror = null;
      tempImg.removeAttribute("src");
      replacementDisposable.dispose();
    });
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
    if (this.refs.image.src !== originalSrc) {
      this.setImageSource(originalSrc);
      this.trackPixelSync(this.refs.image.decode());
    }
    this.originalWidth = originalWidth;
    this.originalHeight = originalHeight;
    this.zoom = originalZoom;
    this.translateX = originalTranslateX;
    this.translateY = originalTranslateY;
    this.zoomMode = originalZoomMode;
    this.auto = originalAuto;
    if (this.auto) {
      // The restored source has not decoded yet; fit its saved dimensions.
      Object.assign(this, this.fittedViewport(originalWidth, originalHeight));
    }
    this._applyTransform();
    this.emitter.emit("did-update");
  }

  showBrightnessContrastDialog() {
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    this.showAdjustmentDialog(
      "Brightness & Contrast",
      [
        { label: "Brightness", min: -100, max: 100, default: 0, step: 1 },
        { label: "Contrast", min: -100, max: 100, default: 0, step: 1 },
      ],
      () => this.getFilterArea(),
      (values) => this.applyBrightnessContrast(values[0], values[1]),
      this.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, _width, _height, values) =>
          filters.applyBrightnessContrast(imageData, values[0], values[1]),
        { isNeutral: ([brightness, contrast]) => brightness === 0 && contrast === 0 },
      ),
    );
  }

  showSaturationDialog() {
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    this.showAdjustmentDialog(
      "Saturation",
      [{ label: "Saturation", min: -100, max: 100, default: 0, step: 1 }],
      () => this.getFilterArea(),
      (values) => this.applySaturation(values[0]),
      this.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, _width, _height, values) => filters.applySaturation(imageData, values[0]),
        { isNeutral: ([saturation]) => saturation === 0 },
      ),
    );
  }

  showHueShiftDialog() {
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    this.showAdjustmentDialog(
      "Hue Shift",
      [{ label: "Hue", min: 0, max: 360, default: 0, step: 1 }],
      () => this.getFilterArea(),
      (values) => this.applyHueShift(values[0]),
      this.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, _width, _height, values) => filters.applyHueShift(imageData, values[0]),
        { isNeutral: ([hue]) => hue === 0 || hue === 360, bandPixels: 32768 },
      ),
    );
  }

  showPosterizeDialog() {
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    this.showAdjustmentDialog(
      "Posterize",
      [{ label: "Levels", min: 2, max: 32, default: 8, step: 1 }],
      () => this.getFilterArea(),
      (values) => this.applyPosterize(values[0]),
      this.emitter,
      this.createAdjustmentPreviewOptions((imageData, _width, _height, values) =>
        filters.applyPosterize(imageData, values[0]),
      ),
    );
  }

  showGrayscaleDialog() {
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    this.showAdjustmentDialog(
      "Grayscale",
      [{ label: "Amount", min: 0, max: 100, default: 100, step: 1 }],
      () => this.getFilterArea(),
      (values) => this.applyGrayscale(values[0]),
      this.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, _width, _height, values) => filters.applyGrayscaleAmount(imageData, values[0]),
        { isNeutral: ([amount]) => amount === 0 },
      ),
    );
  }

  showBlurDialog() {
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    this.showAdjustmentDialog(
      "Blur",
      [{ label: "Radius", min: 1, max: 50, default: 12, step: 1 }],
      () => this.getFilterArea(),
      (values) => this.blurImage(values[0]),
      this.emitter,
      this.createCanvasPreviewOptions((ctx, area, values, scale) =>
        // Scaled by the same factor as the source it is being shown on, or the
        // preview would blur a 768px copy by a radius meant for the full image.
        canvasFilters.blurRegion(ctx, area, values[0] * 2 * scale, {
          sampleWithinArea: area.hasSelection,
        }),
      ),
    );
  }

  showSharpenDialog() {
    if (!this.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    this.showAdjustmentDialog(
      "Sharpen",
      [{ label: "Strength", min: 0.1, max: 3.0, default: 1.0, step: 0.1 }],
      () => this.getFilterArea(),
      (values) => this.sharpenImage(values[0]),
      this.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, width, height, values) =>
          filters.applySharpenKernel(imageData, width, height, values[0]),
        { maxSourceSize: 768 },
      ),
    );
  }
};
