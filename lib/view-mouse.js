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
    this.panMoved = false;
    this.panDistance = 0;
    this.suppressNextContextMenu = false;
    this.contextMenuSuppressTimeout = null;
    this.selecting = false;
    this.selectDistance = 0;
    this.selectStarted = false;
    this.moving = false;
    this.moveStarted = false;
    this.moveDistance = 0;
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
    this.drag = { button, controller, clientX, clientY };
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
    if (this.drag) {
      this.drag.clientX = event.clientX;
      this.drag.clientY = event.clientY;
    }
    if (this.middlePan) {
      this.handleMiddlePan(event);
    } else if (this.panning) {
      this.handlePanning(event);
    }
    const report =
      this.view.loaded &&
      this.view.emitter.listenerCountForEventName("mouse-position") &&
      event.target?.nodeType &&
      this.view.refs.imageContainer.contains(event.target);
    if (!report && !this.moving && !this.resizing && !this.selecting) return;
    const point = this.imagePosition(event);
    if (this.moving) this.handleMoving(event, point);
    else if (this.resizing) this.handleResizing(point);
    else if (this.selecting) this.handleSelecting(event, point);
    if (report) this.updateMousePosition(point);
  }

  /**
   * Handle panning movement
   * @param {MouseEvent} event
   */
  handlePanning(event) {
    this.panDistance += Math.abs(event.movementX) + Math.abs(event.movementY);
    if (!this.panMoved && this.panDistance > 5) {
      this.panMoved = true;
      this.view.disableAutoZoom();
      this.view.refs.imageContainer.classList.add("grabbing");
    }
    if (!this.panMoved) return;
    this.view.interruptSmoothTransform();
    this.view.translateX += event.movementX;
    this.view.translateY += event.movementY;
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
    pan.time = time;
    if (elapsed > 0) {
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

  handleMoving(event, imgCoords) {
    this.moveDistance += Math.abs(event.movementX) + Math.abs(event.movementY);
    if (!this.moveStarted && this.moveDistance > 3) {
      this.moveStarted = true;
    }
    if (!this.moveStarted) return;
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
    if (handle.includes("n")) this.view.selectionStartImg.y = imgCoords.y;
    if (handle.includes("s")) this.view.selectionEndImg.y = imgCoords.y;
    if (handle.includes("w")) this.view.selectionStartImg.x = imgCoords.x;
    if (handle.includes("e")) this.view.selectionEndImg.x = imgCoords.x;
    this.view.updateSelectionBox();
  }

  handleSelecting(event, imgCoords) {
    this.selectDistance += Math.abs(event.movementX) + Math.abs(event.movementY);
    if (!this.selectStarted && this.selectDistance > 3) {
      this.selectStarted = true;
      this.view.setSelectionVisibility(true);
    }
    if (!this.selectStarted || !this.selecting) return;
    this.view.selectionEndImg = imgCoords;
    this.view.updateSelectionBox();
  }

  clearMousePosition() {
    this.view.emitter.emit("mouse-position", { imgX: null, imgY: null });
  }

  updateMousePosition(imgCoords) {
    const imgX = Math.round(imgCoords.x);
    const imgY = Math.round(imgCoords.y);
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
      if (this.startDrag(event)) this.startPanning();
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

  /**
   * Start panning
   */
  startPanning() {
    this.panning = true;
    this.panMoved = false;
    this.panDistance = 0;
  }

  startMoving(imgCoords) {
    this.moving = true;
    this.moveStarted = false;
    this.moveDistance = 0;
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
    this.selectDistance = 0;
    this.selectStarted = false;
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
    // Grips are named for the visible edges, even after a reverse drag.
    const { selectionStartImg: start, selectionEndImg: end } = this.view;
    if (start.x > end.x || start.y > end.y) this.view._normalizeSelection();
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
      if (pan.dragged) this.stopMiddlePan();
      else pan.latched = true;
    } else if (event.button === this.drag?.button) {
      // The final movement may arrive only on mouseup. A blur or a lost
      // button has no such endpoint and still commits the last held sample.
      const owner = this.drag;
      const movementX = event.clientX - owner.clientX;
      const movementY = event.clientY - owner.clientY;
      if (movementX || movementY) {
        const delta = { movementX, movementY };
        if (this.panning) this.handlePanning(delta);
        else if (this.moving) this.handleMoving(delta, this.imagePosition(event));
        else if (this.resizing) this.handleResizing(this.imagePosition(event));
        else if (this.selecting) this.handleSelecting(delta, this.imagePosition(event));
      }
      if (this.drag === owner) this.finishDrag(true);
    }
  }

  finishDrag(released = false) {
    if (!this.drag) return;
    const { pausedFit } = this.drag;
    this.drag.controller.abort();
    this.drag = null;
    if (this.panning) {
      return this.stopPanning(released);
    }
    if (this.moving) {
      this.stopMoving();
    } else if (this.resizing) {
      this.stopResizing();
    } else if (this.selecting) {
      this.stopSelecting();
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
  stopPanning(released) {
    this.panning = false;
    if (this.panMoved) {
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
  stopSelecting() {
    this.selecting = false;
    if (this.selectStarted) {
      this.view._checkSelectionSize();
    }
  }

  /**
   * Handle context menu event
   * @param {MouseEvent} event
   */
  handleContextMenu(event) {
    if ((this.panning && this.panMoved) || this.suppressNextContextMenu) {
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
    this.panMoved = false;
    this.panDistance = 0;
    this.clearContextMenuSuppression();
    this.selecting = false;
    this.selectDistance = 0;
    this.selectStarted = false;
    this.moving = false;
    this.moveStarted = false;
    this.moveDistance = 0;
    this.resizing = false;
    this.resizeHandle = null;
  }
}

module.exports = MouseEventHandler;
