const { AnimationFrame } = require("lumine");
const ZoomController = require("./zoom-controller");

// Align the destination before interpolation, never the individual frames.
// Only at 1:1 can every source pixel line up with a display pixel.
function alignNativePixels(target, ratio) {
  if (Math.abs(target.zoom * ratio - 1) >= 1e-8) return false;
  target.translateX = Math.round(target.translateX * ratio) / ratio;
  target.translateY = Math.round(target.translateY * ratio) / ratio;
  return true;
}

module.exports = class Viewport {
  constructor(view) {
    this.view = view;
    this.zoomController = new ZoomController();
    this.zoomMode = "auto";
    this.transformFrame = new AnimationFrame();
    view.disposables.add(this.transformFrame);
  }

  setImageSize(width, height) {
    const view = this.view;
    view.originalWidth = width;
    view.originalHeight = height;
    // In Chromium a forced layer can drop thin lines if the quarter-size
    // texture has a fractional edge. Choose once per source, never mid-zoom.
    view.refs.image.style.willChange = width % 4 === 0 && height % 4 === 0 ? "transform" : "";
  }

  suspend() {
    const pending = this.transformFrame.pending;
    this.transformFrame.cancel();
    this.transformMotion = null;
    return pending;
  }
  dispose() {
    this.suspend();
    this.resizeObserver?.disconnect();
    this.reducedMotion = null;
  }
  observeSize() {
    const view = this.view;
    this.resizeObserver?.disconnect();
    this.reducedMotion = null;
    const observer = new view.window.ResizeObserver(([entry]) => {
      if (observer !== this.resizeObserver || view._destroyed) return;
      if (!entry.contentRect.width && !entry.contentRect.height) {
        // An inactive pane item keeps its displayed image and both offsets.
        // Release only scratch surfaces, without forcing a layout read.
        if (view.element.style.display === "none" || !view.element.isConnected) {
          view.canvasPool.clear();
          view.sources.cancelPrefetch();
        }
        return;
      }
      // ResizeObserver runs before paint, after this frame's animation callbacks.
      // Deferring the transform again would paint the old viewport for one frame.
      if (view.auto && view.originalWidth && view.originalHeight) {
        // The pane can finish resizing before the displayed image finishes
        // decoding. Its intrinsic size is already known at presentation time.
        if (view.loaded) view.applyAutoZoom({ immediate: true });
        else if (view.element.offsetHeight) {
          Object.assign(view, this.fittedViewport(view.originalWidth, view.originalHeight));
          this._applyTransform();
        }
      } else if (this.renderedTransform && this.frameRatio !== view.window.devicePixelRatio) {
        const { translateX, translateY, zoom } = this.renderedTransform;
        this._renderFrame(translateX, translateY, zoom);
      }
    });
    this.resizeObserver = observer;
    observer.observe(view.refs.imageContainer);
  }

  capturePaneViewState() {
    const view = this.view;
    return {
      zoom: view.zoom,
      auto: view.auto,
      zoomMode: this.zoomMode,
      translateX: view.translateX,
      translateY: view.translateY,
      selectionVisible: view.selection.selectionVisible,
      selectionStartImg: { ...view.selection.selectionStartImg },
      selectionEndImg: { ...view.selection.selectionEndImg },
    };
  }

  restoreCopyViewState() {
    const view = this.view;
    const state = view.editor.copyViewState;
    if (!state) return;
    view.editor.copyViewState = null;
    Object.assign(view, state);
    // A copy in a split may have a different size before the first paint.
    if (view.auto)
      Object.assign(view, this.fittedViewport(view.originalWidth, view.originalHeight));
    view.setSelectionVisibility(state.selectionVisible);
  }

  updateTransform({ smooth = false, immediate = false, duration, deadline } = {}) {
    const view = this.view;
    if (smooth && !immediate) return view.updateTransformSmooth(duration, deadline);
    this.transformMotion = null;
    if (immediate) this._applyTransform();
    else this.transformFrame.schedule(view.window, this._applyTransform);
  }

  get interactionViewport() {
    return this.transformMotion ? this.renderedTransform : this.view;
  }

  // A drag starts on the pixels under the pointer. The model may already
  // describe the end of a zoom, several frames ahead of those pixels.
  interruptSmoothTransform() {
    const view = this.view;
    if (!this.transformMotion) return;
    this.transformFrame.cancel();
    this.transformMotion = null;
    Object.assign(view, this.renderedTransform);
    view._syncZoomControls();
    if (view.auto) return this.renderedTransform;
  }

  updateTransformSmooth(duration = 120, deadline) {
    const view = this.view;
    const start = this.renderedTransform;
    const { translateX, translateY, zoom } = view;
    const reducedMotion = (this.reducedMotion ??= view.window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ));
    if (
      !view.loaded ||
      !start ||
      reducedMotion.matches ||
      duration <= 0 ||
      (start.translateX === translateX && start.translateY === translateY && start.zoom === zoom) ||
      view.element.offsetHeight === 0
    ) {
      view.updateTransform();
      return;
    }

    const ownerWindow = view.window;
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
        return view._renderTransform();
      }
      this.transformFrame.schedule(ownerWindow, animate);
      if (progress <= 0) return;
      motion.lastFrame = now;
      const eased = 1 - Math.pow(1 - progress, 3);
      view._renderTransform(
        start.translateX + (translateX - start.translateX) * eased,
        start.translateY + (translateY - start.translateY) * eased,
        start.zoom + (zoom - start.zoom) * eased,
      );
    };
    this.transformFrame.schedule(ownerWindow, (now) => {
      animate(now);
      // The toolbar shows the target zoom, independent of interpolation.
      view._syncZoomControls();
    });
  }

  _applyTransform = () => {
    const view = this.view;
    this.transformFrame.cancel();
    this.transformMotion = null;
    view._renderTransform();
    view._syncZoomControls();
  };

  _renderTransform(
    translateX = this.view.translateX,
    translateY = this.view.translateY,
    zoom = this.view.zoom,
  ) {
    const view = this.view;
    view.refs.image.style.transform = `translate(${translateX}px, ${translateY}px) scale(${zoom})`;
    this._renderFrame(translateX, translateY, zoom);
    this.renderedTransform = { translateX, translateY, zoom };
    if (view.selection.selectionVisible) view.updateSelectionBox(translateX, translateY, zoom);
  }

  // Stretch each one-pixel edge along its own axis. CSS anchor positioning
  // would trigger layout on every transform, including a pure translation.
  _renderFrame(x, y, zoom) {
    const view = this.view;
    // Snap the outline independently. Splitting its ink over two device pixels
    // makes it pulse as the image moves through fractional coordinates.
    const ratio = view.window.devicePixelRatio;
    this.frameRatio = ratio;
    const stroke = Math.max(1, Math.floor(ratio)) / ratio;
    const left = Math.round(x * ratio) / ratio;
    const top = Math.round(y * ratio) / ratio;
    const right = Math.round((x + view.originalWidth * zoom) * ratio) / ratio;
    const bottom = Math.round((y + view.originalHeight * zoom) * ratio) / ratio;
    const width = (right - left) / stroke + 2;
    const height = (bottom - top) / stroke;
    const { frameTop, frameBottom, frameLeft, frameRight } = view.refs;
    frameTop.style.transform = `matrix(${width},0,0,1,${left - stroke},${top - stroke})`;
    frameBottom.style.transform = `matrix(${width},0,0,1,${left - stroke},${bottom})`;
    frameLeft.style.transform = `matrix(1,0,0,${height},${left - stroke},${top})`;
    frameRight.style.transform = `matrix(1,0,0,${height},${right},${top})`;
  }

  centerImage({ smooth = false, immediate = false } = {}) {
    const view = this.view;
    if (!view.loaded || view.element.offsetHeight === 0) return;

    const { imageContainer, image } = view.refs;
    view.translateX = (imageContainer.offsetWidth - image.naturalWidth * view.zoom) / 2;
    view.translateY = (imageContainer.offsetHeight - image.naturalHeight * view.zoom) / 2;
    alignNativePixels(view, view.window.devicePixelRatio);

    view.updateTransform({ smooth, immediate });
  }

  zoomToMousePosition(newZoom, event, { smooth = false } = {}) {
    const view = this.view;
    if (!view.loaded) return;
    const { left, top, width, height } = view.refs.imageContainer.getBoundingClientRect();
    if (!width || !height) return;
    this.zoomAtPoint(newZoom, event.clientX - left, event.clientY - top, { smooth, duration: 72 });
  }

  zoomToCenterPoint(newZoom, { smooth = false } = {}) {
    const view = this.view;
    if (!view.loaded) return;
    const { offsetWidth, offsetHeight } = view.refs.imageContainer;
    if (!offsetWidth || !offsetHeight) return;
    this.zoomAtPoint(newZoom, offsetWidth / 2, offsetHeight / 2, { smooth, centered: true });
  }

  zoomAtPoint(newZoom, x, y, options) {
    const view = this.view;
    const target = this.zoomController.calculateZoomToPoint(
      newZoom,
      x,
      y,
      view.interactionViewport,
    );
    // Wheel gestures keep their exact moving pivot, including at a reversal.
    const align = options.centered && alignNativePixels(target, view.window.devicePixelRatio);
    if (view.auto) view.disableAutoZoom();
    // At a zoom limit the pointer can still move. Follow its new pivot
    // without extending the deadline or interrupting an unrelated pan.
    if (
      target.zoom === view.zoom &&
      (!align || (target.translateX === view.translateX && target.translateY === view.translateY))
    ) {
      if (!this.transformMotion || this.renderedTransform.zoom === view.zoom) return;
      options.deadline = this.transformMotion.endTime;
    }
    Object.assign(this.zoomController, target);
    view.updateTransform(options);
  }

  fittedViewport(width, height, mode = this.zoomMode || "auto") {
    const { offsetWidth, offsetHeight } = this.view.refs.imageContainer;
    const widthScale = offsetWidth / width;
    let zoom = mode === "fit-width" ? widthScale : Math.min(widthScale, offsetHeight / height);
    if (mode === "auto" && lumine.config.get("image-editor.autoZoomLimit"))
      zoom = Math.min(zoom, 1);
    zoom = Math.min(Math.max(zoom, 0.001), 100);
    const target = {
      zoom,
      translateX: (offsetWidth - width * zoom) / 2,
      translateY: (offsetHeight - height * zoom) / 2,
    };
    alignNativePixels(target, this.view.window.devicePixelRatio);
    return target;
  }

  applyAutoZoom({ smooth = false, immediate = false } = {}) {
    const view = this.view;
    if (!view.loaded || view.element.offsetHeight === 0) return;
    // Chromium can temporarily clear intrinsic dimensions while adopting
    // the same image in another window. Its decoded size is still valid.
    const width = view.refs.image.naturalWidth || view.originalWidth;
    const height = view.refs.image.naturalHeight || view.originalHeight;
    if (!width || !height) return;
    Object.assign(view, this.fittedViewport(width, height));
    view.auto = true;
    view.updateTransform({ smooth, immediate });
  }

  zoomToFit({ smooth = false, immediate = false } = {}) {
    this.zoomMode = "auto";
    this.view.applyAutoZoom({ smooth, immediate });
  }

  canSetZoomPreset(detail) {
    const view = this.view;
    return Boolean(
      view.loaded &&
      !view._destroyed &&
      (["auto", "fit-image", "fit-width"].includes(detail?.mode) ||
        (Number.isFinite(detail?.scale) && detail.scale >= 0.001 && detail.scale <= 100)),
    );
  }

  setZoomPreset(detail) {
    const view = this.view;
    if (!view.canSetZoomPreset(detail)) return;
    if (view.auto && this.zoomMode === detail.mode) return;
    switch (detail.mode) {
      case "auto":
        view.zoomToFit({ smooth: true });
        break;
      case "fit-image":
      case "fit-width":
        this.zoomMode = detail.mode;
        view.applyAutoZoom({ smooth: true });
        break;
      default:
        view.zoomToCenterPoint(detail.scale, { smooth: true });
    }
  }

  zoomToSelection({ smooth = true } = {}) {
    const view = this.view;
    return view.runImageOperation("Zoom to Selection", () => {
      if (!view.loaded || view.element.offsetHeight === 0) return;

      const area = view.getSelectionArea();
      if (!area || !area.hasSelection || area.width === 0 || area.height === 0) return;

      const containerWidth = view.refs.imageContainer.offsetWidth;
      const containerHeight = view.refs.imageContainer.offsetHeight;

      let zoom = Math.min(containerWidth / area.width, containerHeight / area.height);
      zoom = Math.min(Math.max(zoom, 0.001), 100);

      view.disableAutoZoom();
      view.zoom = zoom;

      // Center the selection within the viewport
      const selCenterX = area.left + area.width / 2;
      const selCenterY = area.top + area.height / 2;
      view.translateX = containerWidth / 2 - selCenterX * zoom;
      view.translateY = containerHeight / 2 - selCenterY * zoom;

      // Clear the selection once it has been zoomed to
      view.setSelectionVisibility(false);

      view.updateTransform({ smooth });
    });
  }

  zoomOut() {
    const view = this.view;
    view.zoomToCenterPoint(view.zoom / 1.1, { smooth: true });
  }

  zoomIn() {
    const view = this.view;
    view.zoomToCenterPoint(view.zoom * 1.1, { smooth: true });
  }

  zoomPreviousLevel() {
    const zoom = this.zoomController.getPreviousZoomLevel();
    if (zoom !== null) this.view.zoomToCenterPoint(zoom, { smooth: true });
  }

  zoomNextLevel() {
    const zoom = this.zoomController.getNextZoomLevel();
    if (zoom !== null) this.view.zoomToCenterPoint(zoom, { smooth: true });
  }

  resetZoom() {
    const view = this.view;
    if (!view.loaded || view.element.offsetHeight === 0) return;
    view.zoomToCenterPoint(1, { smooth: true });
  }

  disableAutoZoom() {
    this.view.auto = false;
  }

  scrollUp() {
    const view = this.view;
    view.disableAutoZoom();
    view.translateY += view.refs.imageContainer.offsetHeight / 10;
    view.updateTransform({ smooth: true });
  }

  scrollDown() {
    const view = this.view;
    view.disableAutoZoom();
    view.translateY -= view.refs.imageContainer.offsetHeight / 10;
    view.updateTransform({ smooth: true });
  }

  scrollLeft() {
    const view = this.view;
    view.disableAutoZoom();
    view.translateX += view.refs.imageContainer.offsetWidth / 10;
    view.updateTransform({ smooth: true });
  }

  scrollRight() {
    const view = this.view;
    view.disableAutoZoom();
    view.translateX -= view.refs.imageContainer.offsetWidth / 10;
    view.updateTransform({ smooth: true });
  }

  pageUp() {
    const view = this.view;
    view.disableAutoZoom();
    view.translateY += view.refs.imageContainer.offsetHeight;
    view.updateTransform();
  }

  pageDown() {
    const view = this.view;
    view.disableAutoZoom();
    view.translateY -= view.refs.imageContainer.offsetHeight;
    view.updateTransform();
  }

  scrollToTop() {
    const view = this.view;
    view.disableAutoZoom();
    view.translateY = 0;
    view.updateTransform();
  }

  scrollToBottom() {
    const view = this.view;
    view.disableAutoZoom();
    view.translateY =
      view.refs.imageContainer.offsetHeight - view.refs.image.naturalHeight * view.zoom;
    view.updateTransform();
  }

  calculateZoomForImage(
    img,
    encodedPath,
    { fit = this.view.auto, mode = this.zoomMode || "auto", area, restore } = {},
  ) {
    const view = this.view;
    const { naturalWidth: width, naturalHeight: height } = img;
    let { zoom, translateX, translateY } = view;
    if (fit) {
      ({ zoom, translateX, translateY } = this.fittedViewport(width, height, mode));
    } else if (area) {
      // Keep the selected pixels in place, including a padded canvas origin.
      translateX += area.left * zoom;
      translateY += area.top * zoom;
    } else if (restore && (width !== view.originalWidth || height !== view.originalHeight)) {
      ({ zoom, translateX, translateY } = restore);
    }
    return { img, encodedPath, width, height, zoom, translateX, translateY, auto: view.auto };
  }
};
