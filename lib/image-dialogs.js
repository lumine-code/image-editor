const { CompositeDisposable, Disposable } = require("lumine");
const filters = require("./filters");
const canvasFilters = require("./canvas-filters");
const transforms = require("./transforms");
const dialogUtils = require("./dialogs");
const preview = require("./canvas-preview");

module.exports = class ImageDialogs {
  constructor(view) {
    this.view = view;
  }

  cancelAll() {
    for (const cancel of [...(this.activeDialogs ?? [])]) cancel();
  }

  registerDialog(cancel) {
    this.activeDialogs ??= new Set();
    this.activeDialogs.add(cancel);
    return new Disposable(() => this.activeDialogs.delete(cancel));
  }

  showAdjustmentDialog(title, sliders, getSelectionArea, apply, emitter, previewOptions = null) {
    const view = this.view;
    return view.dialogs.showAdjustmentDialog(
      title,
      sliders,
      getSelectionArea,
      apply,
      emitter,
      previewOptions,
      (cancel) => view.registerDialog(cancel),
    );
  }

  showResizeDialog() {
    const view = this.view;
    const presentationDocument = view.document;
    const presentationWindow = presentationDocument.defaultView;
    const dialogs = dialogUtils.forDocument(presentationDocument);
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }

    let currentWidth = view.refs.image.naturalWidth;
    let currentHeight = view.refs.image.naturalHeight;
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
      sourceImage: view.refs.image,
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
      const { naturalWidth, naturalHeight } = view.refs.image;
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
      view.onDidLoad(refreshSource),
      view.emitter.on("did-change-display", refreshSource),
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
    const replacementDisposable = view.emitter.on("will-replace-document", cleanup);
    const dialogRegistration = view.registerDialog(cleanup);

    cancelButton.addEventListener("click", cleanup);
    applyButton.addEventListener("click", () => {
      if (closed) return;
      const newWidth = parseInt(widthInput.value) || currentWidth;
      const newHeight = parseInt(heightInput.value) || currentHeight;
      if (newWidth !== currentWidth || newHeight !== currentHeight) {
        view.resizeImage(newWidth, newHeight);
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
    const view = this.view;
    const presentationDocument = view.document;
    const presentationWindow = presentationDocument.defaultView;
    const dialogs = dialogUtils.forDocument(presentationDocument);
    if (!view.loaded) {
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
      sourceImage: view.refs.image,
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
      view.onDidLoad(refreshSource),
      view.emitter.on("did-change-display", refreshSource),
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
    const replacementDisposable = view.emitter.on("will-replace-document", cleanup);
    const dialogRegistration = view.registerDialog(cleanup);

    cancelButton.addEventListener("click", cleanup);
    applyButton.addEventListener("click", () => {
      if (closed) return;
      const angle = parseFloat(angleSlider.value);
      if (angle !== 0) {
        view.freeRotate(angle, trimCheckbox.checked);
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
    const view = this.view;
    const outputSourceWidth = view.refs.image.naturalWidth;
    const outputSourceHeight = view.refs.image.naturalHeight;
    const outputSize = trim
      ? transforms.calculateTrimmedRotationSize(outputSourceWidth, outputSourceHeight, angle)
      : transforms.calculateRotatedBounds(outputSourceWidth, outputSourceHeight, angle);
    return `Output: ${outputSize.width} x ${outputSize.height} px`;
  }

  createCanvasPreviewOptions(apply, maxSourceSize) {
    const view = this.view;
    return preview.canvasOptions(view.document, view.refs.image, apply, maxSourceSize);
  }

  createAdjustmentPreviewOptions(apply, options) {
    const view = this.view;
    return preview.adjustmentOptions(view.document, view.refs.image, apply, options);
  }

  showBrightnessContrastDialog() {
    const view = this.view;
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    view.showAdjustmentDialog(
      "Brightness & Contrast",
      [
        { label: "Brightness", min: -100, max: 100, default: 0, step: 1 },
        { label: "Contrast", min: -100, max: 100, default: 0, step: 1 },
      ],
      () => view.getFilterArea(),
      (values) => view.applyBrightnessContrast(values[0], values[1]),
      view.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, _width, _height, values) =>
          filters.applyBrightnessContrast(imageData, values[0], values[1]),
        { isNeutral: ([brightness, contrast]) => brightness === 0 && contrast === 0 },
      ),
    );
  }

  showSaturationDialog() {
    const view = this.view;
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    view.showAdjustmentDialog(
      "Saturation",
      [{ label: "Saturation", min: -100, max: 100, default: 0, step: 1 }],
      () => view.getFilterArea(),
      (values) => view.applySaturation(values[0]),
      view.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, _width, _height, values) => filters.applySaturation(imageData, values[0]),
        { isNeutral: ([saturation]) => saturation === 0 },
      ),
    );
  }

  showHueShiftDialog() {
    const view = this.view;
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    view.showAdjustmentDialog(
      "Hue Shift",
      [{ label: "Hue", min: 0, max: 360, default: 0, step: 1 }],
      () => view.getFilterArea(),
      (values) => view.applyHueShift(values[0]),
      view.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, _width, _height, values) => filters.applyHueShift(imageData, values[0]),
        { isNeutral: ([hue]) => hue === 0 || hue === 360, bandPixels: 32768 },
      ),
    );
  }

  showPosterizeDialog() {
    const view = this.view;
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    view.showAdjustmentDialog(
      "Posterize",
      [{ label: "Levels", min: 2, max: 32, default: 8, step: 1 }],
      () => view.getFilterArea(),
      (values) => view.applyPosterize(values[0]),
      view.emitter,
      this.createAdjustmentPreviewOptions((imageData, _width, _height, values) =>
        filters.applyPosterize(imageData, values[0]),
      ),
    );
  }

  showGrayscaleDialog() {
    const view = this.view;
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    view.showAdjustmentDialog(
      "Grayscale",
      [{ label: "Amount", min: 0, max: 100, default: 100, step: 1 }],
      () => view.getFilterArea(),
      (values) => view.applyGrayscale(values[0]),
      view.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, _width, _height, values) => filters.applyGrayscaleAmount(imageData, values[0]),
        { isNeutral: ([amount]) => amount === 0 },
      ),
    );
  }

  showBlurDialog() {
    const view = this.view;
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    view.showAdjustmentDialog(
      "Blur",
      [{ label: "Radius", min: 1, max: 50, default: 12, step: 1 }],
      () => view.getFilterArea(),
      (values) => view.blurImage(values[0]),
      view.emitter,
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
    const view = this.view;
    if (!view.loaded) {
      lumine.notifications.addError("Image not loaded");
      return;
    }
    view.showAdjustmentDialog(
      "Sharpen",
      [{ label: "Strength", min: 0.1, max: 3.0, default: 1.0, step: 0.1 }],
      () => view.getFilterArea(),
      (values) => view.sharpenImage(values[0]),
      view.emitter,
      this.createAdjustmentPreviewOptions(
        (imageData, width, height, values) =>
          filters.applySharpenKernel(imageData, width, height, values[0]),
        { maxSourceSize: 768 },
      ),
    );
  }
};
