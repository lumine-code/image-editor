const transforms = require("./transforms");
const selection = require("./selection");
const MouseEventHandler = require("./view-mouse");

module.exports = class SelectionController {
  constructor(view) {
    this.view = view;
    this.selectionStartImg = { x: 0, y: 0 };
    this.selectionEndImg = { x: 0, y: 0 };
    this.selectionVisible = false;
    this.selectionRevision = 0;
    this.mouseHandler = new MouseEventHandler(view);
  }

  resetGesture() {
    this.mouseHandler.reset();
  }

  reset() {
    this.setSelectionVisibility(false);
    this.selectionStartImg = { x: 0, y: 0 };
    this.selectionEndImg = { x: 0, y: 0 };
    this.resetGesture();
  }

  bind() {
    const view = this.view;
    const { imageContainer } = view.refs;
    const mouse = this.mouseHandler;
    const { signal } = view.lifetime;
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
    for (const handle of ["nw", "ne", "se", "sw", "n", "e", "s", "w"]) {
      const prefix = handle.length === 1 ? "edge" : "handle";
      const element = view.refs[prefix + handle.toUpperCase()];
      element.addEventListener(
        "mousedown",
        (event) => {
          if (event.button === 1) return;
          event.preventDefault();
          event.stopPropagation();
          mouse.startResizing(handle, event);
        },
        { signal },
      );
    }
  }

  _normalizeSelection() {
    const minX = Math.min(this.selectionStartImg.x, this.selectionEndImg.x);
    const maxX = Math.max(this.selectionStartImg.x, this.selectionEndImg.x);
    const minY = Math.min(this.selectionStartImg.y, this.selectionEndImg.y);
    const maxY = Math.max(this.selectionStartImg.y, this.selectionEndImg.y);
    this.selectionStartImg = { x: minX, y: minY };
    this.selectionEndImg = { x: maxX, y: maxY };
    this.view.updateSelectionBox();
  }

  _checkSelectionSize() {
    const view = this.view;
    const selWidth = Math.abs(this.selectionEndImg.x - this.selectionStartImg.x);
    const selHeight = Math.abs(this.selectionEndImg.y - this.selectionStartImg.y);
    const minSize = 3 / view.zoom;
    if (selWidth < minSize && selHeight < minSize) {
      view.setSelectionVisibility(false);
    }
  }

  updateSelectionBox(translateX, translateY, zoom) {
    const view = this.view;
    if (!view.refs.selectionBox) return;
    const viewport = view.interactionViewport;
    selection.updateSelectionBoxStyle(
      view.refs.selectionBox,
      this.selectionStartImg,
      this.selectionEndImg,
      translateX ?? viewport.translateX,
      translateY ?? viewport.translateY,
      zoom ?? viewport.zoom,
    );
  }

  hideSelection() {
    const view = this.view;
    if (view.refs.selectionBox) {
      view.setSelectionVisibility(false);
    }
    this.mouseHandler.reset();
  }

  getSelectionArea() {
    const view = this.view;
    const hasVisibleSelection =
      view.refs.selectionBox && view.refs.selectionBox.style.display !== "none";
    return selection.getSelectionArea(
      this.selectionStartImg,
      this.selectionEndImg,
      view.refs.image.naturalWidth,
      view.refs.image.naturalHeight,
      hasVisibleSelection,
    );
  }

  // A flat drag acts like no selection. A real rectangle wholly outside the
  // image has no pixels to filter or copy.
  getFilterArea() {
    const view = this.view;
    const area = view.getSelectionArea();
    if (area || selection.getSelectionBounds(this.selectionStartImg, this.selectionEndImg))
      return area;
    const { naturalWidth: width, naturalHeight: height } = view.refs.image;
    return { left: 0, top: 0, width, height, hasSelection: false };
  }

  setSelectionVisibility(visible) {
    const view = this.view;
    this.selectionRevision++;
    this.selectionVisible = visible;
    view.refs.selectionBox.style.display = visible ? "block" : "none";
    view.emitter.emit("selection-visibility-changed", visible);
  }

  cropToSelection() {
    const view = this.view;
    return view.runImageEdit("Crop to Selection", (operation) => {
      if (!view.refs.selectionBox || view.refs.selectionBox.style.display === "none") {
        lumine.notifications.addWarning("No selection", {
          description: "Please create a selection first by dragging with the left mouse button.",
        });
        return;
      }
      if (!view.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }

      const area = view.getSelectionArea();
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
    const view = this.view;
    return view.runImageEdit("Resize Canvas to Selection", (operation) => {
      if (!view.refs.selectionBox || view.refs.selectionBox.style.display === "none") {
        lumine.notifications.addWarning("No selection", {
          description: "Please create a selection first by dragging with the left mouse button.",
        });
        return;
      }
      if (!view.loaded) {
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
    const view = this.view;
    const canvas = transforms.resizeCanvasToArea(
      view.refs.image,
      area.left,
      area.top,
      area.width,
      area.height,
      view.canvasPool,
    );
    return view.applyCanvas(canvas, {
      operation,
      area,
      clearSelection: true,
      releaseCanvas: () => view.returnCanvasToPool(canvas),
    });
  }

  copySelectionToClipboard() {
    const view = this.view;
    return view.runImageOperation("Copy Selection", (operation) => {
      if (!view.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }
      if (view.readOnly) return;

      const area = view.getFilterArea();
      if (!area) {
        lumine.notifications.addWarning("The selection does not overlap the image.");
        return;
      }

      return selection.copyToClipboard(
        view.refs.image,
        area.left,
        area.top,
        area.width,
        area.height,
        operation,
        view.displayedPng(),
      );
    });
  }

  autoSelect(borderPercent = 0) {
    const view = this.view;
    return view.runImageOperation(
      borderPercent ? "Auto Select With Border" : "Auto Select",
      async (operation) => {
        if (!view.loaded) {
          lumine.notifications.addError("Image not loaded");
          return;
        }
        if (view.readOnly) return;

        const tolerance = lumine.config.get("image-editor.autoSelectTolerance") ?? 30;
        const revision = this.selectionRevision;
        const generation = view.documentGeneration;
        const source = view.sources.current;
        const isCurrent = () =>
          !operation.signal.aborted &&
          source === view.sources.current &&
          !this.mouseHandler.selecting &&
          !this.mouseHandler.moving &&
          !this.mouseHandler.resizing &&
          !view._destroyed &&
          generation === view.documentGeneration &&
          revision === this.selectionRevision;
        const scan = selection.autoSelectContent(
          view.refs.image,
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
        view.setSelectionVisibility(true);
        view.updateSelectionBox();
      },
    );
  }

  selectAll() {
    const view = this.view;
    return view.runImageOperation("Select All", () => {
      if (!view.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }
      if (view.readOnly) return;

      this.selectionStartImg = { x: 0, y: 0 };
      this.selectionEndImg = {
        x: view.refs.image.naturalWidth,
        y: view.refs.image.naturalHeight,
      };
      view.setSelectionVisibility(true);
      view.updateSelectionBox();
    });
  }

  selectVisibleArea() {
    const view = this.view;
    return view.runImageOperation("Select Visible Area", () => {
      if (!view.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }
      if (view.readOnly) return;

      const result = selection.getVisibleArea(
        view.refs.imageContainer.offsetWidth,
        view.refs.imageContainer.offsetHeight,
        view.translateX,
        view.translateY,
        view.zoom,
        view.refs.image.naturalWidth,
        view.refs.image.naturalHeight,
      );

      if (!result) {
        lumine.notifications.addWarning("No visible area", {
          description: "Image is not visible in the current viewport.",
        });
        return;
      }

      this.selectionStartImg = result.start;
      this.selectionEndImg = result.end;
      view.setSelectionVisibility(true);
      view.updateSelectionBox();
    });
  }
};
