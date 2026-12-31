const { CompositeDisposable, Disposable } = require("lumine");
const transforms = require("./transforms");
const dialogUtils = require("./dialogs");

module.exports = class RotationDialog {
  constructor(view) {
    this.view = view;
  }

  showFreeRotateDialog() {
    const view = this.view;
    const presentationDocument = view.document;
    const presentationWindow = presentationDocument.defaultView;
    const dialogs = dialogUtils.forDocument(presentationDocument);
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }

    const documentGeneration = view.documentGeneration;
    const originalSrc = view.refs.image.src;
    // Held across the whole preview session and put back on cancel, so it has
    // to outlive every preview frame that replaces it in the meantime.
    view.pinImageUrl(originalSrc);
    const originalWidth = view.originalWidth;
    const originalHeight = view.originalHeight;
    const originalZoom = view.zoom;
    const originalTranslateX = view.translateX;
    const originalTranslateY = view.translateY;
    const originalAuto = view.auto;
    const originalZoomMode = view.viewport.zoomMode;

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
      view.edits.invalidatePreview();
      previewDecode?.dispose();
      previewDecode = null;
      if (previewTimeout != null) presentationWindow.clearTimeout(previewTimeout);
      previewTimeout = null;
    };
    const schedulePreview = () => {
      if (closed || documentGeneration !== view.documentGeneration) return;
      if (!autoPreviewCheckbox.checked) return;
      stopPreview();
      const timer = presentationWindow.setTimeout(() => {
        if (closed || documentGeneration !== view.documentGeneration || previewTimeout !== timer)
          return;
        previewTimeout = null;
        previewDecode = view.applyRotatePreview(
          originalSrc,
          originalWidth,
          originalHeight,
          parseFloat(angleSlider.value),
          expandCheckbox.checked,
          () => !closed && view.document === presentationDocument,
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
      if (closed || documentGeneration !== view.documentGeneration) return;
      if (autoPreviewCheckbox.checked) {
        schedulePreview();
      } else {
        restoreOriginal();
      }
    });

    const restoreOriginal = () => {
      if (view._destroyed || documentGeneration !== view.documentGeneration) return;
      stopPreview();
      view.restoreOriginalImage(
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
      if (!committingPreview) view.unpinImageUrl(originalSrc);
    };
    const replacementDisposable = new CompositeDisposable(
      view.emitter.on("will-replace-document", cleanup),
      view.emitter.on("did-change-display", cleanup),
    );
    const cancel = () => {
      if (closed) return;
      restoreOriginal();
      cleanup();
    };
    const dialogRegistration = view.registerDialog(cancel);

    cancelButton.addEventListener("click", cancel);
    applyButton.addEventListener("click", () => {
      if (closed || documentGeneration !== view.documentGeneration) return;
      const angle = parseFloat(angleSlider.value);
      if (angle === 0) {
        restoreOriginal();
        cleanup();
        return;
      }
      const expandCanvas = expandCheckbox.checked;
      const previewUrl = view.sources.current;
      committingPreview = view.refs.image.src !== originalSrc;
      cleanup();
      if (!committingPreview) {
        view.freeRotate(angle, false, { expandCanvas });
        return;
      }
      const viewport = {
        zoom: originalZoom,
        translateX: originalTranslateX,
        translateY: originalTranslateY,
        auto: originalAuto,
      };
      const original = { url: originalSrc, previewUrl, viewport };
      void view.freeRotate(angle, false, { expandCanvas, original }).finally(() => {
        if (view.sources.current === previewUrl) restoreOriginal();
        view.unpinImageUrl(originalSrc);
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
    const view = this.view;
    const documentGeneration = view.documentGeneration;
    const tempImg = new view.window.Image();
    let disposed = false;
    tempImg.crossOrigin = "anonymous";
    const replacementDisposable = view.emitter.on("will-replace-document", () => {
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
        view._destroyed ||
        documentGeneration !== view.documentGeneration ||
        !isCurrent()
      )
        return;
      const canvas = transforms.freeRotateImage(tempImg, angle, expand, view.canvasPool);
      // A preview frame, not an edit: it is replaced by the next tick of the
      // slider and undoing to it would mean nothing. Said outright here rather
      // than left implicit in what this happens not to call.
      view.commitCanvas(canvas, {
        recordHistory: false,
        releaseCanvas: () => view.returnCanvasToPool(canvas),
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
    const view = this.view;
    if (view.refs.image.src !== originalSrc) {
      view.setImageSource(originalSrc);
      view.edits.trackPixelSync(view.refs.image.decode());
    }
    view.originalWidth = originalWidth;
    view.originalHeight = originalHeight;
    view.zoom = originalZoom;
    view.translateX = originalTranslateX;
    view.translateY = originalTranslateY;
    view.viewport.zoomMode = originalZoomMode;
    view.auto = originalAuto;
    if (view.auto) {
      // The restored source has not decoded yet; fit its saved dimensions.
      Object.assign(view, view.viewport.fittedViewport(originalWidth, originalHeight));
    }
    view.viewport._applyTransform();
    view.emitter.emit("did-update");
  }
};
