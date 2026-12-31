const { AnimationFrame } = require("lumine");
const filters = require("./filters");
const canvasFilters = require("./canvas-filters");
const transforms = require("./transforms");
const largeImage = require("./large-image");

module.exports = class FilterController {
  constructor(view) {
    this.view = view;
    this.deferredFilterFrame = new AnimationFrame();
    view.disposables.add(this.deferredFilterFrame);
  }

  suspend() {
    this.deferredFilterFrame.cancel();
  }
  resume() {
    if (this.deferredFilterRun) this.scheduleDeferredFilter();
  }
  scheduleDeferredFilter() {
    this.deferredFilterFrame.schedule(this.view.window, () => {
      if (--this.deferredFilterFramesLeft > 0) return this.scheduleDeferredFilter();
      this.deferredFilterRun();
    });
  }

  skipNeutralFilter(label) {
    const view = this.view;
    // Keep an awaited command behind earlier work, without marking the file
    // dirty, taking ownership of the pending tab or allocating a bitmap.
    if (view.editor.document.operationQueue.running || view.edits.pixelSyncPromise)
      return view.runImageOperation(label, () => {});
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
    return this.view.runFilterOperation({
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
    return this.view.runFilterOperation({
      label: "Sharpen",
      filter: "applySharpenKernel",
      args: (area) => [area.width, area.height, strength],
      defer: true,
    });
  }

  applyGrayscale(amount = 100) {
    if (amount <= 0) return this.skipNeutralFilter("Grayscale");
    return this.view.runFilterOperation({
      label: "Grayscale",
      filter: "applyGrayscaleAmount",
      args: [amount],
    });
  }

  invertColors() {
    return this.view.runFilterOperation({ label: "Invert Colors", filter: "invertColors" });
  }

  applySepia() {
    return this.view.runFilterOperation({ label: "Sepia", filter: "applySepia" });
  }

  applyBrightnessContrast(brightness, contrast) {
    if (brightness === 0 && contrast === 0) return this.skipNeutralFilter("Brightness / Contrast");
    return this.view.runFilterOperation({
      label: "Brightness / Contrast",
      filter: "applyBrightnessContrast",
      args: [brightness, contrast],
    });
  }

  applySaturation(saturation) {
    if (saturation === 0) return this.skipNeutralFilter("Saturation");
    return this.view.runFilterOperation({
      label: "Saturation",
      filter: "applySaturation",
      args: [saturation],
    });
  }

  applyHueShift(hueShift) {
    if (hueShift === 0 || hueShift === 360) return this.skipNeutralFilter("Hue Shift");
    return this.view.runFilterOperation({
      label: "Hue Shift",
      filter: "applyHueShift",
      args: [hueShift],
      defer: true,
    });
  }

  applyPosterize(levels) {
    return this.view.runFilterOperation({
      label: "Posterize",
      filter: "applyPosterize",
      args: [levels],
    });
  }

  autoAdjustColors() {
    return this.view.runFilterOperation({
      label: "Auto Adjust Colors",
      filter: "autoAdjustColors",
    });
  }

  runFilterOperation({ label = "Filter Image", apply, filter, args = [], defer = false }) {
    const view = this.view;
    return view.runImageEdit(label, (operation) => {
      if (!view.loaded || view.readOnly) return;
      const area = view.getFilterArea();
      if (!area) {
        lumine.notifications.addWarning("The selection does not overlap the image.");
        return;
      }
      if (defer) view.editor.terminatePendingState();

      const run = async () => {
        const parameters = filter && typeof args === "function" ? args(area) : args;
        if (filter && largeImage.supported(view)) {
          return largeImage.transform(view, "filter", [filter, ...parameters], operation, area);
        }
        const canvas = transforms.imageToCanvas(view.refs.image, view.canvasPool);
        const ctx = canvas.getContext("2d");
        let edit;
        try {
          edit = view.prepareCanvasEdit(true);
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
          view.returnCanvasToPool(canvas);
          throw error;
        }
        return view.applyCanvas(canvas, {
          edit,
          operation,
          releaseCanvas: () => view.returnCanvasToPool(canvas),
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
};
