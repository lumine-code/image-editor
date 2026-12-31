const transforms = require("./transforms");
const largeImage = require("./large-image");

const MAX_ORIENTATION_IMAGE_DIMENSION = 4096;
const MIN_ORIENTATION_CONFIDENCE = 15;
module.exports = class ImageTransforms {
  constructor(view) {
    this.view = view;
  }

  cancelOrientation() {
    if (!this.autoRotateController) return;
    const controller = this.autoRotateController;
    this.autoRotateController = null;
    controller.abort();
    if (!this.view._destroyed) lumine.commands.invalidateAvailability();
  }

  autoRotate() {
    if (this.autoRotateController) return;
    return this.view.runImageEdit("Auto Rotate", (operation) => this.detectAndRotate(operation));
  }

  async detectAndRotate(operation) {
    const view = this.view;
    if (view._destroyed || !view.loaded || view.readOnly) return;

    const documentModel = view.editor.document;
    const load = view.loader.loadingAbortController;

    const generation = view.documentGeneration;
    const displayUrl = view.sources.current;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, operation.signal]);
    const isCurrent = () =>
      !signal.aborted &&
      view.editor.document === documentModel &&
      view.documentGeneration === generation &&
      view.loader.loadingAbortController === load &&
      view.sources.current === displayUrl;

    this.autoRotateController = controller;
    lumine.commands.invalidateAvailability();
    const window = lumine.workspace.getWindowForElement(view.element);
    try {
      await view.refs.image.decode();
      if (!isCurrent()) return;
      const blob = await view.captureSnapshotPixels(MAX_ORIENTATION_IMAGE_DIMENSION);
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
        await view.rotateInOperation(degrees, operation);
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
        if (!view._destroyed) lumine.commands.invalidateAvailability();
      }
    }
  }

  rotate(degrees) {
    const view = this.view;
    return view.runImageEdit("Rotate Image", (operation) =>
      view.rotateInOperation(degrees, operation),
    );
  }

  rotateInOperation(degrees, operation) {
    return this.transformImage("rotateImage", [degrees], operation);
  }

  transformImage(name, args, operation) {
    const view = this.view;
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    if (largeImage.supported(view)) return largeImage.transform(view, name, args, operation);
    const canvas = transforms[name](view.refs.image, ...args, view.canvasPool);
    return view.applyCanvas(canvas, {
      operation,
      releaseCanvas: () => view.returnCanvasToPool(canvas),
      clearSelection: true,
    });
  }

  freeRotate(degrees, trim = true, { expandCanvas = true, original } = {}) {
    const view = this.view;
    return view.runImageEdit("Rotate Image", async (operation) => {
      if (!view.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }

      // Keep a live preview on screen until the final frame can replace it.
      // Both the edit and its undo baseline must read the pre-preview pixels.
      let source = view.refs.image;
      let edit;
      if (original) {
        if (view.sources.current !== original.previewUrl) return;
        source = await view._decodeImage(original.url, true, operation.signal);
        operation.signal.throwIfAborted();
        if (view._destroyed || view.sources.current !== original.previewUrl) return;
        edit = view.prepareCanvasEdit(true, source, original.viewport);
      }
      const canvas = transforms.freeRotateImage(
        source,
        degrees,
        { expandCanvas, trim },
        view.canvasPool,
      );
      return view.applyCanvas(canvas, {
        operation,
        edit,
        releaseCanvas: () => view.returnCanvasToPool(canvas),
        clearSelection: true,
      });
    });
  }

  flipHorizontal() {
    return this.view.runImageEdit("Flip Horizontally", (operation) =>
      this.transformImage("flipHorizontal", [], operation),
    );
  }

  flipVertical() {
    return this.view.runImageEdit("Flip Vertically", (operation) =>
      this.transformImage("flipVertical", [], operation),
    );
  }

  resizeImage(newWidth, newHeight) {
    const view = this.view;
    return view.runImageEdit("Resize Image", (operation) => {
      if (!view.loaded) {
        lumine.notifications.addError("Image not loaded");
        return;
      }
      if (newWidth < 1 || newHeight < 1 || newWidth > 10000 || newHeight > 10000) {
        lumine.notifications.addError("Invalid dimensions", {
          description: "Width and height must be between 1 and 10000 pixels.",
        });
        return;
      }

      const canvas = transforms.resizeImage(view.refs.image, newWidth, newHeight, view.canvasPool);

      return view.applyCanvas(canvas, {
        operation,
        releaseCanvas: () => view.returnCanvasToPool(canvas),
        clearSelection: true,
      });
    });
  }
};
