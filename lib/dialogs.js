/**
 * Dialog utilities module
 * Contains dialog creation helpers for image adjustments
 */

const documentAPIs = new WeakMap();

function sameArea(a, b) {
  return (
    a === b ||
    (a != null &&
      b != null &&
      a.hasSelection === b.hasSelection &&
      a.left === b.left &&
      a.top === b.top &&
      a.width === b.width &&
      a.height === b.height)
  );
}

function forDocument(document = globalThis.document) {
  if (!document) throw new Error("Image dialogs require a presentation document.");
  let api = documentAPIs.get(document);
  if (!api) {
    api = createDocumentAPI(document);
    documentAPIs.set(document, api);
  }
  return api;
}

function createDocumentAPI(document) {
  const window = document.defaultView;
  // Create a draggable dialog with backdrop
  function createDialogBackdrop() {
    const backdrop = document.createElement("div");
    backdrop.className = "image-editor-dialog-backdrop";
    return backdrop;
  }

  // Create dialog element with title and make it draggable
  function createDraggableDialog(title) {
    const dialogElement = document.createElement("div");
    dialogElement.className = "image-editor-adjustment-dialog dialog-form";
    dialogElement.setAttribute("role", "dialog");
    dialogElement.setAttribute("aria-label", title);

    let dragController;
    let currentX = 0;
    let currentY = 0;

    const headerElement = document.createElement("header");
    headerElement.className = "dialog-header";
    const titleElement = document.createElement("h2");
    titleElement.className = "dialog-title";
    titleElement.textContent = title;
    headerElement.append(titleElement);
    const bodyElement = document.createElement("div");
    bodyElement.className = "dialog-body";
    dialogElement.append(headerElement, bodyElement);

    const stopDrag = () => {
      dragController?.abort();
      dragController = null;
      dialogElement.style.cursor = "";
    };

    const dragStart = (event) => {
      if (event.button !== 0 || event.defaultPrevented || dragController) return;
      const initialX = event.clientX - currentX;
      const initialY = event.clientY - currentY;
      dialogElement.style.cursor = "grabbing";
      dragController = new window.AbortController();
      const { signal } = dragController;
      const move = (e) => {
        e.preventDefault();
        currentX = e.clientX - initialX;
        currentY = e.clientY - initialY;
        dialogElement.style.transform = `translate(calc(-50% + ${currentX}px), calc(-50% + ${currentY}px))`;
      };
      const options = { capture: true, signal };
      window.addEventListener(
        "mousemove",
        (e) => {
          if (!(e.buttons & 1)) return stopDrag();
          move(e);
        },
        options,
      );
      window.addEventListener(
        "mouseup",
        (e) => {
          if (e.button !== 0) return;
          move(e);
          stopDrag();
        },
        options,
      );
      window.addEventListener("blur", stopDrag, { signal });
      window.addEventListener("unload", stopDrag, { signal });
    };

    headerElement.addEventListener("mousedown", dragStart);
    const cleanup = () => {
      headerElement.removeEventListener("mousedown", dragStart);
      stopDrag();
    };

    return { dialogElement, bodyElement, titleElement, cleanup };
  }

  // Create a slider control for adjustments
  function createSliderControl(config) {
    const container = document.createElement("div");
    container.className = "dialog-slider-container dialog-field";

    const label = document.createElement("label");
    label.className = "dialog-label";
    label.textContent = config.label;
    container.appendChild(label);

    const controlsContainer = document.createElement("div");
    controlsContainer.className = "dialog-controls";

    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = config.min;
    slider.max = config.max;
    slider.step = config.step;
    slider.value = config.default;

    const valueLabel = document.createElement("span");
    valueLabel.className = "dialog-value-label";
    valueLabel.textContent = slider.value;

    slider.addEventListener("input", () => {
      valueLabel.textContent = slider.value;
    });

    controlsContainer.appendChild(slider);
    controlsContainer.appendChild(valueLabel);
    container.appendChild(controlsContainer);

    return { container, slider, valueLabel };
  }

  // Create button container with Cancel and Apply buttons
  function createButtonContainer(cancelText = "Cancel", applyText = "Apply") {
    const buttonContainer = document.createElement("div");
    buttonContainer.className = "dialog-buttons dialog-footer dialog-actions";

    const cancelButton = document.createElement("button");
    cancelButton.className = "btn";
    cancelButton.textContent = cancelText;

    const applyButton = document.createElement("button");
    applyButton.className = "btn btn-primary";
    applyButton.textContent = applyText;

    buttonContainer.appendChild(cancelButton);
    buttonContainer.appendChild(applyButton);

    return { buttonContainer, cancelButton, applyButton };
  }

  // Create info element for displaying selection info
  function createSelectionInfo(text) {
    const infoElement = document.createElement("div");
    infoElement.className = "dialog-selection-info dialog-status text-info";
    infoElement.setAttribute("role", "status");
    infoElement.textContent = text;
    return infoElement;
  }

  // Create a number input field
  function createNumberInput(config) {
    const container = document.createElement("div");
    container.className = "dialog-slider-container dialog-field";

    const label = document.createElement("label");
    label.className = "dialog-label";
    label.textContent = config.label;
    container.appendChild(label);

    const input = document.createElement("input");
    input.type = "number";
    input.className = "input-text native-key-bindings";
    input.value = config.default;
    input.min = config.min;
    input.max = config.max;
    container.appendChild(input);

    return { container, input };
  }

  // Create a checkbox control
  function createCheckbox(id, labelText, checked = false) {
    const container = document.createElement("div");
    container.className = "dialog-slider-container dialog-field";
    container.style.flexDirection = "row";
    container.style.alignItems = "center";
    container.style.gap = "calc(var(--ui-spacing) / 2)";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = id;
    checkbox.checked = checked;

    const label = document.createElement("label");
    label.htmlFor = id;
    label.textContent = labelText;
    label.style.margin = "0";

    container.appendChild(checkbox);
    container.appendChild(label);

    return { container, checkbox };
  }

  // Create a row of quick-select buttons
  function createQuickButtons(values, onClick, formatter = (v) => `${v}`) {
    const container = document.createElement("div");
    container.className = "dialog-quick-buttons";
    container.style.display = "flex";
    container.style.gap = "calc(var(--ui-spacing) / 2)";
    container.style.flexWrap = "wrap";

    values.forEach((value) => {
      const btn = document.createElement("button");
      btn.className = "btn btn-sm";
      btn.textContent = formatter(value);
      btn.addEventListener("click", () => onClick(value));
      container.appendChild(btn);
    });

    return container;
  }

  function createPreviewSourceCanvas(imageElement, maxSize = 1280) {
    const scale = Math.min(
      maxSize / imageElement.naturalWidth,
      maxSize / imageElement.naturalHeight,
      1,
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(imageElement.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(imageElement.naturalHeight * scale));
    canvas.getContext("2d").drawImage(imageElement, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function createPreviewPanel(options) {
    const {
      sourceImage,
      maxSourceSize = 1280,
      debounce: interval = 60,
      renderPreview,
      resizePreview,
      getOutputInfo = null,
      initialValues = [],
    } = options;
    const container = document.createElement("div");
    container.className = "dialog-preview-panel";

    const canvas = document.createElement("canvas");
    container.appendChild(canvas);

    const infoElement = createSelectionInfo("");
    let sourceCanvas = createPreviewSourceCanvas(sourceImage, maxSourceSize);
    let lastValues = initialValues;
    let pendingPreview = null;
    let closed = false;
    let rendered = false;

    const resizeCanvas = () => {
      const width = Math.max(160, Math.round(container.clientWidth - 16));
      const height = Math.max(120, Math.round(container.clientHeight - 16));
      if (canvas.width === width && canvas.height === height) return false;
      canvas.width = width;
      canvas.height = height;
      return true;
    };

    const cancelPreview = () => {
      if (pendingPreview) window.clearTimeout(pendingPreview.timer);
      pendingPreview = null;
    };

    const renderNow = (values = lastValues, resizeOnly = false) => {
      if (closed) return;
      // The first observer delivery usually describes the frame we already drew.
      if (resizeOnly && rendered) {
        if (!resizeCanvas()) return;
        // With no pending input, only the output dimensions have changed.
        if (resizePreview && !pendingPreview) return resizePreview(canvas);
      }
      cancelPreview();
      lastValues = values;
      if (getOutputInfo) {
        const info = getOutputInfo(values);
        if (infoElement.textContent !== info) infoElement.textContent = info;
      }
      // Give the output label its space before measuring the initial preview.
      if (!resizeOnly || !rendered) resizeCanvas();
      const result = renderPreview(sourceCanvas, canvas, values);
      result?.catch?.((error) => {
        if (!closed)
          lumine.notifications.addError("Image preview failed", { detail: error.message });
      });
      rendered = true;
    };

    const schedulePreview = (values = lastValues) => {
      if (closed) return;
      lastValues = values;
      // A sustained slider drag keeps the first deadline and replaces only
      // the requested values. A resize or reload can still render them early.
      if (pendingPreview) return;
      const request = (pendingPreview = {});
      request.timer = window.setTimeout(() => {
        if (pendingPreview !== request) return;
        pendingPreview = null;
        renderNow(lastValues);
      }, interval);
    };

    const refreshSource = (values = lastValues) => {
      if (closed) return;
      sourceCanvas = createPreviewSourceCanvas(sourceImage, maxSourceSize);
      renderNow(values);
    };

    const resizeObserver = new window.ResizeObserver(() => renderNow(lastValues, true));
    resizeObserver.observe(container);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      cancelPreview();
      options.cleanupPreview?.();
      resizeObserver.disconnect();
      window.removeEventListener("unload", cleanup);
    };
    window.addEventListener("unload", cleanup, { once: true });

    return {
      container,
      canvas,
      infoElement,
      get sourceCanvas() {
        return sourceCanvas;
      },
      renderNow,
      schedulePreview,
      refreshSource,
      cleanup,
    };
  }

  // Setup escape key handler for dialog
  function setupEscapeHandler(backdrop, cleanup) {
    const close = () => {
      escapeHandler.dispose();
      cleanup();
      if (document.body.contains(backdrop)) document.body.removeChild(backdrop);
    };
    const escapeHandler = (e) => {
      if (e.key === "Escape") close();
    };
    escapeHandler.dispose = () => {
      document.removeEventListener("keydown", escapeHandler);
      window.removeEventListener("unload", close);
    };
    document.addEventListener("keydown", escapeHandler);
    window.addEventListener("unload", close, { once: true });
    return escapeHandler;
  }

  // Show a generic adjustment dialog with sliders
  function showAdjustmentDialog(
    title,
    sliders,
    getSelectionArea,
    applyCallback,
    emitter,
    previewOptions = null,
    registerDialog = null,
  ) {
    const backdrop = createDialogBackdrop();
    const { dialogElement, bodyElement, cleanup: dialogCleanup } = createDraggableDialog(title);
    let previewPanel = null;

    if (previewOptions) {
      dialogElement.classList.add("image-editor-preview-dialog");
    }

    const { buttonContainer, cancelButton, applyButton } = createButtonContainer();
    const selectionInfo = createSelectionInfo("");
    let selectionArea;
    const updateSelectionInfo = () => {
      const area = getSelectionArea();
      if (sameArea(area, selectionArea)) return false;
      selectionArea = area;
      applyButton.disabled = area === null;
      const message =
        area === null
          ? "The selection does not overlap the image."
          : area.hasSelection
            ? `Will apply to selection: ${area.width}×${area.height}px`
            : "Will apply to entire image";
      if (selectionInfo.textContent !== message) selectionInfo.textContent = message;
      return true;
    };
    updateSelectionInfo();
    bodyElement.appendChild(selectionInfo);

    const selectionChanged = () => {
      if (updateSelectionInfo()) previewPanel?.schedulePreview();
    };
    const selectionSubscription = emitter.on("did-change-selection", selectionChanged);
    const visibilitySubscription = emitter.on("selection-visibility-changed", selectionChanged);
    const refreshSource = () => {
      updateSelectionInfo();
      previewPanel?.refreshSource();
    };
    const imageLoadDisposable = emitter.on("did-load", refreshSource);
    const displayDisposable = emitter.on("did-change-display", refreshSource);

    // Create slider controls
    const sliderElements = [];
    const sliderValues = () => sliderElements.map((slider) => parseFloat(slider.value));
    sliders.forEach((config) => {
      const { container, slider } = createSliderControl(config);
      sliderElements.push(slider);
      slider.addEventListener("input", () => {
        previewPanel?.schedulePreview(sliderValues());
      });
      bodyElement.appendChild(container);
    });

    if (previewOptions) {
      previewPanel = createPreviewPanel({
        ...previewOptions,
        initialValues: sliderValues(),
        renderPreview: (sourceCanvas, previewCanvas, values) =>
          previewOptions.renderPreview(sourceCanvas, previewCanvas, values, selectionArea),
      });
      bodyElement.appendChild(previewPanel.container);
      bodyElement.appendChild(previewPanel.infoElement);
    }

    let escapeHandler = null;
    let replacementDisposable = null;
    let closed = false;

    const fullCleanup = () => {
      if (closed) return;
      closed = true;
      dialogRegistration?.dispose();
      replacementDisposable?.dispose();
      if (previewPanel) previewPanel.cleanup();
      imageLoadDisposable.dispose();
      displayDisposable.dispose();
      dialogCleanup();
      escapeHandler?.dispose();
      selectionSubscription.dispose();
      visibilitySubscription.dispose();
      if (document.body.contains(backdrop)) {
        document.body.removeChild(backdrop);
      }
    };
    replacementDisposable = emitter.on("will-replace-document", fullCleanup);
    const dialogRegistration = registerDialog?.(fullCleanup);

    cancelButton.addEventListener("click", fullCleanup);

    applyButton.addEventListener("click", () => {
      if (closed || applyButton.disabled) return;
      applyCallback(sliderValues());
      fullCleanup();
    });

    dialogElement.appendChild(buttonContainer);
    backdrop.appendChild(dialogElement);
    document.body.appendChild(backdrop);

    previewPanel?.renderNow();

    // Setup escape handler
    escapeHandler = setupEscapeHandler(backdrop, fullCleanup);

    // Focus the first slider
    if (sliderElements.length > 0) {
      sliderElements[0].focus();
    }

    return { backdrop, dialogElement, cleanup: fullCleanup };
  }

  return {
    createDialogBackdrop,
    createDraggableDialog,
    createSliderControl,
    createButtonContainer,
    createSelectionInfo,
    createNumberInput,
    createCheckbox,
    createQuickButtons,
    createPreviewPanel,
    setupEscapeHandler,
    showAdjustmentDialog,
  };
}

module.exports = Object.assign(forDocument(), { forDocument });
