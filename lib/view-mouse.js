/**
 * Mouse event handling module
 * Manages mouse interactions for panning, selecting, moving, and resizing
 */

const { AnimationFrame } = require("lumine");
const selection = require("./selection");

const AUTOPAN_DEAD_ZONE = 15;

class MouseEventHandler {
  constructor(view) {
    this.view = view;
    this.panning = false;
    this.suppressNextContextMenu = false;
    this.contextMenuSuppressTimeout = null;
    this.selecting = false;
    this.moving = false;
    this.resizing = false;
    this.resizeHandle = null;
    this.moveStartMouse = { x: 0, y: 0 };
    this.moveStartSelection = { x1: 0, y1: 0, x2: 0, y2: 0 };
    this.clickInsideSelectionAtGestureStart = false;
  }

  /**
   * Handle double click event.
   * Double-click inside a selection zooms to that selection, double-click
   * anywhere else zooms to fit the whole image.
   * @param {MouseEvent} event
   */
  handleDoubleClick(event) {
    if (event.button !== 0) return;
    if (this.clickInsideSelectionAtGestureStart) {
      this.view.zoomToSelection();
    } else {
      this.view.setZoomPreset({ mode: "auto" });
    }
  }

  // Only an active gesture needs input outside this image. Idle views
  // must not force layout on every move in the rest of the workspace.
  watchGesture(controller, stop) {
    const { window } = this.view;
    const { signal } = controller;
    const options = { capture: true, signal };
    window.addEventListener("mousemove", (event) => this.handleMouseMove(event), options);
    window.addEventListener("mouseup", (event) => this.handleMouseUp(event), options);
    window.addEventListener("blur", stop, { signal });
    // A grip cancels mousedown. It can own a gesture in a visible split
    // without activating that pane. Watch both the local tab and the
    // active item of the surrounding window.
    const pane = lumine.workspace.paneForItem(this.view.editor);
    const changed = pane?.onDidChangeActiveItem((item) => {
      if (item !== this.view.editor) stop();
    });
    const activeItem = lumine.workspace
      .paneContainerForItem(this.view.editor)
      ?.onDidChangeActivePaneItem((item) => {
        if (item !== this.view.editor) stop();
      });
    signal.addEventListener(
      "abort",
      () => {
        changed?.dispose();
        activeItem?.dispose();
      },
      { once: true },
    );
  }

  startDrag({ button, clientX, clientY }) {
    if (this.drag || this.middlePan || !this.view.loaded || this.view._destroyed) return false;
    this.clearContextMenuSuppression();
    const controller = new this.view.window.AbortController();
    this.drag = { button, controller, clientX, clientY, started: false };
    this.watchGesture(controller, () => this.finishDrag());
    return true;
  }

  imagePosition(event) {
    const rect = this.view.refs.imageContainer.getBoundingClientRect();
    const viewport = this.view.interactionViewport;
    return selection.viewportToImage(
      event.clientX - rect.left,
      event.clientY - rect.top,
      viewport.translateX,
      viewport.translateY,
      viewport.zoom,
    );
  }

  handleMouseMove(event) {
    if (this.view._destroyed) return;
    // A release outside the window may never reach our mouseup listener.
    // Finish at the last held position before sampling any more coordinates.
    if (this.drag && !(event.buttons & (this.drag.button === 2 ? 2 : 1))) return this.finishDrag();
    if (this.middlePan) this.handleMiddlePan(event);
    const point = this.drag && this.advanceDrag(event);
    if (
      this.view.loaded &&
      !this.view._destroyed &&
      this.view.emitter.listenerCountForEventName("mouse-position") &&
      event.target?.nodeType &&
      this.view.refs.imageContainer.contains(event.target)
    )
      this.updateMousePosition(point ?? this.imagePosition(event));
  }

  // Both the move and the release report CSS pixels. Keep the press point
  // until the threshold is crossed so the first small steps are included.
  advanceDrag(event) {
    const drag = this.drag;
    const dx = event.clientX - drag.clientX;
    const dy = event.clientY - drag.clientY;
    if (!dx && !dy) return;
    const first = !drag.started;
    if (first && !this.resizing && Math.abs(dx) + Math.abs(dy) <= (this.panning ? 5 : 3)) return;
    drag.started = true;
    drag.clientX = event.clientX;
    drag.clientY = event.clientY;
    if (this.panning) return this.handlePanning(dx, dy, first);
    const point = this.imagePosition(event);
    if (this.moving) this.handleMoving(point);
    else if (this.resizing) this.handleResizing(point);
    else if (this.selecting) {
      if (first) this.view.setSelectionVisibility(true);
      if (this.drag !== drag) return;
      this.view.selectionEndImg = point;
      this.view.updateSelectionBox();
    }
    return point;
  }

  handlePanning(dx, dy, first) {
    if (first) {
      this.view.disableAutoZoom();
      this.view.refs.imageContainer.classList.add("grabbing");
    }
    this.view.interruptSmoothTransform();
    this.view.translateX += dx;
    this.view.translateY += dy;
    // updateTransform batches both transform and selection box updates in RAF
    this.view.updateTransform();
  }

  startMiddlePan(event) {
    if (!this.view.loaded || this.view._destroyed || event.defaultPrevented) return;
    event.preventDefault();
    if (this.middlePan) return this.stopMiddlePan();
    if (this.drag) return;

    const { element, window } = this.view;
    const { imageContainer } = this.view.refs;
    element.focus({ preventScroll: true });
    if (this.view._destroyed || this.view.window !== window) return;
    const controller = new window.AbortController();
    const { signal } = controller;
    this.middlePan = {
      controller,
      window,
      x: event.clientX,
      y: event.clientY,
      dragged: false,
      latched: false,
      frame: new AnimationFrame(),
    };
    imageContainer.classList.add("middle-autopan");
    const stop = () => this.stopMiddlePan();
    this.watchGesture(controller, stop);
    element.addEventListener("blur", stop, { signal });
    window.addEventListener("wheel", stop, { capture: true, passive: true, signal });
    window.document.documentElement.addEventListener("mouseleave", stop, { signal });
    window.addEventListener(
      "mousedown",
      (event) => {
        if (event.button !== 1 && event.buttons & 4) return;
        if (event.button !== 1 || !event.composedPath().includes(imageContainer)) stop();
      },
      { capture: true, signal },
    );
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        stop();
      },
      { capture: true, signal },
    );
  }

  handleMiddlePan(event) {
    const pan = this.middlePan;
    if (!pan.latched && !(event.buttons & 4)) return this.stopMiddlePan();

    // Pulling away from the click changes the rate, as in browser autoscroll.
    const rate = (distance) =>
      -Math.sign(distance) *
      Math.min(2400, Math.max(0, Math.abs(distance) - AUTOPAN_DEAD_ZONE) * 6);
    pan.velocityX = rate(event.clientX - pan.x);
    pan.velocityY = rate(event.clientY - pan.y);
    if (!pan.velocityX && !pan.velocityY) {
      pan.frame.cancel();
    } else if (!pan.frame.pending) {
      if (!pan.latched) pan.dragged = true;
      pan.time = pan.window.performance.now();
      pan.frame.schedule(pan.window, this.animateMiddlePan);
    }
  }

  animateMiddlePan = (time) => {
    const pan = this.middlePan;
    pan.frame.schedule(pan.window, this.animateMiddlePan);
    const elapsed = Math.max(0, Math.min(time - pan.time, 32)) / 1000;
    if (elapsed > 0) {
      pan.time = time;
      this.view.interruptSmoothTransform();
      if (this.view.auto) this.view.disableAutoZoom();
      this.view.translateX += pan.velocityX * elapsed;
      this.view.translateY += pan.velocityY * elapsed;
      this.view.updateTransform({ immediate: true });
    }
  };

  stopMiddlePan() {
    const pan = this.middlePan;
    if (!pan) return;
    this.middlePan = null;
    pan.frame.dispose();
    pan.controller.abort();
    this.view.refs.imageContainer.classList.remove("middle-autopan");
  }

  handleMoving(imgCoords) {
    const deltaX = imgCoords.x - this.moveStartMouse.x;
    const deltaY = imgCoords.y - this.moveStartMouse.y;
    this.view.selectionStartImg.x = this.moveStartSelection.x1 + deltaX;
    this.view.selectionStartImg.y = this.moveStartSelection.y1 + deltaY;
    this.view.selectionEndImg.x = this.moveStartSelection.x2 + deltaX;
    this.view.selectionEndImg.y = this.moveStartSelection.y2 + deltaY;
    this.view.updateSelectionBox();
  }

  handleResizing(imgCoords) {
    const handle = this.resizeHandle;
    const { zoom } = this.view.interactionViewport;
    const x = imgCoords.x - this.drag.grabX / zoom;
    const y = imgCoords.y - this.drag.grabY / zoom;
    if (handle.includes("n")) this.view.selectionStartImg.y = y;
    if (handle.includes("s")) this.view.selectionEndImg.y = y;
    if (handle.includes("w")) this.view.selectionStartImg.x = x;
    if (handle.includes("e")) this.view.selectionEndImg.x = x;
    this.view.updateSelectionBox();
  }

  clearMousePosition() {
    this.view.emitter.emit("mouse-position", { imgX: null, imgY: null });
  }

  updateMousePosition(imgCoords) {
    const imgX = Math.floor(imgCoords.x);
    const imgY = Math.floor(imgCoords.y);
    if (
      imgX >= 0 &&
      imgX < this.view.refs.image.naturalWidth &&
      imgY >= 0 &&
      imgY < this.view.refs.image.naturalHeight
    ) {
      this.view.emitter.emit("mouse-position", { imgX, imgY });
    } else {
      this.clearMousePosition();
    }
  }

  /**
   * Handle mouse down event
   * @param {MouseEvent} event
   */
  handleMouseDown(event) {
    if (event.button === 1) {
      this.startMiddlePan(event);
    } else if (event.button === 2) {
      if (this.startDrag(event)) this.panning = true;
    } else if (event.button === 0) {
      if (event.target.classList.contains("selection-handle")) return;
      if (this.view.readOnly || !this.startDrag(event)) return;
      this.drag.pausedFit = this.view.interruptSmoothTransform();
      const point = this.imagePosition(event);
      this.view.selectionRevision++;
      const hasSelection = this.view.selectionVisible;
      const inside = hasSelection && this.isClickInsideSelection(point);

      // Remember whether the start of a (potential) double-click gesture
      // landed inside a selection, so handleDoubleClick can choose between
      // zoom-to-selection and automatic-zoom.
      if (event.detail <= 1) {
        this.clickInsideSelectionAtGestureStart = inside;
      }

      if (inside) {
        this.startMoving(point);
        return;
      }

      if (hasSelection) {
        this.view.setSelectionVisibility(false);
        if (!this.drag) return;
      }

      this.startSelecting(point);
    }
  }

  isClickInsideSelection(imgCoords) {
    const minX = Math.min(this.view.selectionStartImg.x, this.view.selectionEndImg.x);
    const maxX = Math.max(this.view.selectionStartImg.x, this.view.selectionEndImg.x);
    const minY = Math.min(this.view.selectionStartImg.y, this.view.selectionEndImg.y);
    const maxY = Math.max(this.view.selectionStartImg.y, this.view.selectionEndImg.y);

    return imgCoords.x >= minX && imgCoords.x <= maxX && imgCoords.y >= minY && imgCoords.y <= maxY;
  }

  startMoving(imgCoords) {
    this.moving = true;
    this.moveStartMouse = { x: imgCoords.x, y: imgCoords.y };
    this.moveStartSelection = {
      x1: this.view.selectionStartImg.x,
      y1: this.view.selectionStartImg.y,
      x2: this.view.selectionEndImg.x,
      y2: this.view.selectionEndImg.y,
    };
  }

  startSelecting(imgCoords) {
    this.selecting = true;
    this.view.selectionStartImg = imgCoords;
    this.view.selectionEndImg = { ...this.view.selectionStartImg };
  }

  /**
   * Start resizing
   * @param {string} handle - Resize handle (nw, ne, se, sw, n, e, s, w)
   * @param {MouseEvent} event - Mouse press on the handle
   */
  startResizing(handle, event) {
    if ((event.button !== 0 && event.button !== 2) || !this.startDrag(event)) return;
    this.drag.pausedFit = this.view.interruptSmoothTransform();
    const point = this.imagePosition(event);
    // Grips are named for the visible edges, even after a reverse drag.
    const { selectionStartImg: start, selectionEndImg: end } = this.view;
    if (start.x > end.x || start.y > end.y) this.view._normalizeSelection();
    // Grips keep their CSS size across zoom changes. Preserve where within
    // the hit target the pointer landed, even when it misses the exact edge.
    const { selectionStartImg, selectionEndImg } = this.view;
    const { zoom } = this.view.interactionViewport;
    this.drag.grabX =
      (point.x - (handle.includes("w") ? selectionStartImg.x : selectionEndImg.x)) * zoom;
    this.drag.grabY =
      (point.y - (handle.includes("n") ? selectionStartImg.y : selectionEndImg.y)) * zoom;
    this.view.selectionRevision++;
    this.resizing = true;
    this.resizeHandle = handle;
  }

  /**
   * Handle mouse up event
   */
  handleMouseUp(event) {
    if (event.button === 1) {
      const pan = this.middlePan;
      if (!pan) return;
      if (
        pan.dragged ||
        Math.abs(event.clientX - pan.x) > AUTOPAN_DEAD_ZONE ||
        Math.abs(event.clientY - pan.y) > AUTOPAN_DEAD_ZONE
      )
        this.stopMiddlePan();
      else pan.latched = true;
    } else if (event.button === this.drag?.button) {
      // The final movement may arrive only on mouseup. A blur or a lost
      // button has no such endpoint and still commits the last held sample.
      const owner = this.drag;
      this.advanceDrag(event);
      if (this.drag === owner) this.finishDrag(true);
    }
  }

  finishDrag(released = false) {
    if (!this.drag) return;
    const { pausedFit, started } = this.drag;
    this.drag.controller.abort();
    this.drag = null;
    if (this.panning) {
      return this.stopPanning(released, started);
    }
    if (this.moving) {
      this.stopMoving();
    } else if (this.resizing) {
      this.stopResizing();
    } else if (this.selecting) {
      this.stopSelecting(started);
    }
    this.view.selectionRevision++;
    this.view.emitter.emit("did-change-selection");
    // Let an interrupted fit finish unless a newer viewport has taken over.
    if (
      pausedFit &&
      !this.view._destroyed &&
      this.view.auto &&
      this.view.renderedTransform === pausedFit &&
      !this.view.transformFrame.pending
    )
      this.view.applyAutoZoom({ smooth: released, immediate: !released });
  }

  /**
   * Stop panning
   */
  stopPanning(released, started) {
    this.panning = false;
    if (started) {
      this.view.refs.imageContainer.classList.remove("grabbing");
      if (released) this.suppressUpcomingContextMenu();
    }
  }

  /**
   * Stop moving
   */
  stopMoving() {
    this.moving = false;
    this.view._normalizeSelection();
  }

  /**
   * Stop resizing
   */
  stopResizing() {
    this.resizing = false;
    this.resizeHandle = null;
    this.view._normalizeSelection();
    this.view._checkSelectionSize();
  }

  /**
   * Stop selecting
   */
  stopSelecting(started) {
    this.selecting = false;
    if (started) {
      this.view._checkSelectionSize();
    }
  }

  /**
   * Handle context menu event
   * @param {MouseEvent} event
   */
  handleContextMenu(event) {
    if ((this.panning && this.drag?.started) || this.suppressNextContextMenu) {
      event.preventDefault();
      event.stopPropagation();
      this.clearContextMenuSuppression();
    }
  }

  /**
   * Suppress the context menu produced by finishing a right-click drag.
   */
  suppressUpcomingContextMenu() {
    this.suppressNextContextMenu = true;
    if (this.contextMenuSuppressTimeout) {
      clearTimeout(this.contextMenuSuppressTimeout);
    }
    this.contextMenuSuppressTimeout = setTimeout(() => {
      this.suppressNextContextMenu = false;
      this.contextMenuSuppressTimeout = null;
    }, 1000);
  }

  /**
   * Clear pending context menu suppression.
   */
  clearContextMenuSuppression() {
    this.suppressNextContextMenu = false;
    if (this.contextMenuSuppressTimeout) {
      clearTimeout(this.contextMenuSuppressTimeout);
      this.contextMenuSuppressTimeout = null;
    }
  }

  /**
   * Reset all mouse states
   */
  reset() {
    this.stopMiddlePan();
    this.finishDrag();
    this.panning = false;
    this.clearContextMenuSuppression();
    this.selecting = false;
    this.moving = false;
    this.resizing = false;
    this.resizeHandle = null;
  }
}

module.exports = MouseEventHandler;
