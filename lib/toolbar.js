const OperationIndicator = require("./operation-indicator");
const { Disposable } = require("lumine");

module.exports = class Toolbar {
  constructor(view) {
    this.view = view;
  }

  installIndicator() {
    const view = this.view;
    this.operationIndicator = new OperationIndicator({
      element: view.refs.loadingSpinner,
      button: view.refs.operationCancelButton,
      badge: view.refs.operationQueueBadge,
      tooltips: lumine.tooltips,
      focusTarget: view.element,
      cancel: () => view.editor.document.operationQueue.cancel(),
    });
    view.disposables.add(this.operationIndicator);
    this.updateOperationIndicator();
  }
  bind() {
    this._setupTooltips();
    this._setupEventListeners();
    this._setupZoomControl();
  }

  createBreadcrumbControls(document, createIcon) {
    const view = this.view;
    const { imageControls, imageControlsGroup: group, loadingSpinner } = view.refs;
    const element = document.createElement("div");
    element.className = "image-editor-breadcrumb-controls";
    if (!this.breadcrumbIconsInstalled) {
      const icons = [
        [view.refs.firstImageButton, createIcon("first")],
        [view.refs.prevImageButton, createIcon("previous")],
        [view.refs.nextImageButton, createIcon("next")],
        [view.refs.lastImageButton, createIcon("last")],
        [view.refs.zoomOutButton, createIcon("minus")],
        [view.refs.zoomInButton, createIcon("plus")],
        [view.refs.undoButton, createIcon("undo")],
        [view.refs.redoButton, createIcon("redo")],
      ];
      for (const [button, icon] of icons) button.append(icon);
      this.breadcrumbIconsInstalled = true;
    }
    // The operation indicator stays on the image in either layout.
    this.overlayObserver?.disconnect();
    element.appendChild(group);
    if (group.hidden) group.hidden = false;
    else this.arrangeControls(false);
    view.browser.cancelPendingPositionChange();
    return {
      element,
      dispose: () => {
        // A transfer can already have put the group in a new pane's bar.
        if (group.parentNode !== element) return;
        if (view._destroyed) {
          group.remove();
          return;
        }
        if (view.element.isConnected && !view.element.hasAttribute("data-active-pane-item")) {
          this.resetFields();
          this.deferOverlay();
        } else {
          this.arrangeControls(true);
        }
        imageControls.insertBefore(group, loadingSpinner);
        view.browser.cancelPendingPositionChange();
      },
    };
  }

  deferOverlay() {
    const view = this.view;
    const group = view.refs.imageControlsGroup;
    group.hidden = true;
    // Core restores focus (and can force layout) before package listeners
    // receive the tab change. Only restore the overlay if the bar didn't
    // take the group back, e.g. if it was disabled while the tab was hidden.
    if (!this.overlayObserver) {
      this.overlayObserver = new view.window.MutationObserver(() => {
        if (!view.element.hasAttribute("data-active-pane-item")) return;
        this.overlayObserver.disconnect();
        this.arrangeControls(true);
        group.hidden = false;
      });
    }
    this.overlayObserver.observe(view.element, { attributeFilter: ["data-active-pane-item"] });
  }

  prepareWindowChange() {
    this.overlayObserver?.disconnect();
    this.overlayObserver = null;
    const group = this.view.refs.imageControlsGroup;
    if (group.hidden) {
      this.arrangeControls(true);
      group.hidden = false;
    }
  }

  resetFields() {
    // Removing a focused field can skip blur and leave a draft in the next bar.
    this.closeZoomMenu();
    const view = this.view;
    view.refs.zoomInput.value = view.zoomController.getZoomPercentage();
    view.browser.resetImagePositionInput();
  }

  arrangeControls(overlay) {
    this.resetFields();
    const {
      imageControlsGroup: group,
      imagePosition,
      zoomToFitButton,
      zoomOutButton,
      undoButton,
      redoButton,
      nextImageButton,
      lastImageButton,
    } = this.view.refs;
    // Match keyboard order to the navigation, zoom and history groups.
    if (overlay) {
      imagePosition.before(undoButton, zoomOutButton);
      group.append(redoButton, nextImageButton, lastImageButton);
    } else {
      zoomToFitButton.before(nextImageButton, lastImageButton, zoomOutButton);
      group.append(undoButton, redoButton);
    }
    for (const control of group.children) control.classList.toggle("btn", overlay);
  }

  _setupTooltips() {
    const view = this.view;
    const tooltips = [
      [
        view.refs.firstImageButton,
        {
          title: "Navigate to the first image in the current directory",
          keyBindingCommand: "image-editor:first-image",
        },
      ],
      [
        view.refs.prevImageButton,
        {
          title: "Navigate to the previous image",
          keyBindingCommand: "image-editor:previous-image",
        },
      ],
      [view.refs.undoButton, { title: "Undo last change", keyBindingCommand: "image-editor:undo" }],
      [
        view.refs.redoButton,
        { title: "Redo last undone change", keyBindingCommand: "image-editor:redo" },
      ],
      [
        view.refs.nextImageButton,
        { title: "Navigate to the next image", keyBindingCommand: "image-editor:next-image" },
      ],
      [
        view.refs.lastImageButton,
        {
          title: "Navigate to the last image in the current directory",
          keyBindingCommand: "image-editor:last-image",
        },
      ],
      [
        view.refs.zoomOutButton,
        { title: "Decrease zoom level", keyBindingCommand: "image-editor:zoom-out" },
      ],
      [
        view.refs.zoomToFitButton,
        {
          title:
            "Edit zoom percentage. Middle-click for Automatic Zoom. Right-click for zoom levels.",
          keyBindingCommand: "image-editor:automatic-zoom",
        },
      ],
      [
        view.refs.zoomInButton,
        { title: "Increase zoom level", keyBindingCommand: "image-editor:zoom-in" },
      ],
    ];

    tooltips.forEach(([element, options]) => {
      view.disposables.add(
        lumine.tooltips.add(element, { ...options, keyBindingTarget: view.element }),
      );
    });
  }

  _setupEventListeners() {
    const view = this.view;
    const controls = view.refs.imageControlsGroup;
    const { signal } = view.lifetime;
    const buttons = new Map([
      [view.refs.zoomInButton, "zoomIn"],
      [view.refs.zoomOutButton, "zoomOut"],
      [view.refs.undoButton, "undo"],
      [view.refs.redoButton, "redo"],
      [view.refs.prevImageButton, "previousImage"],
      [view.refs.firstImageButton, "firstImage"],
      [view.refs.nextImageButton, "nextImage"],
      [view.refs.lastImageButton, "lastImage"],
    ]);
    controls.addEventListener(
      "mousedown",
      (event) => {
        if (buttons.has(event.target.closest("button"))) event.preventDefault();
      },
      { capture: true, signal },
    );
    controls.addEventListener(
      "click",
      (event) => {
        const element = event.target.closest("button");
        const action = buttons.get(element);
        if (!action) return;
        const keyboard = event.detail === 0 && view.document.activeElement === element;
        view[action]();
        if (!keyboard && !view._destroyed) view.element.focus();
      },
      { capture: true, signal },
    );

    const controlsContextMenuHandler = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    controls.addEventListener("contextmenu", controlsContextMenuHandler, { signal });
    view.refs.imageControls.addEventListener("contextmenu", controlsContextMenuHandler, { signal });
  }

  _setupZoomControl() {
    const view = this.view;
    const { zoomToFitButton: field, zoomInput: input } = view.refs;
    input.disabled = !view.loaded;
    input.inputMode = "decimal";
    input.setAttribute("aria-label", "Zoom percentage");
    input.setAttribute("aria-haspopup", "menu");
    input.setAttribute("aria-expanded", "false");
    const focusImage = () => view.element.focus({ preventScroll: true });
    const reset = (event) => {
      if (event.button !== 1 || input.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      focusImage();
      lumine.commands.dispatch(view.element, "image-editor:automatic-zoom");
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
      if (event.key !== "Enter" || !view.loaded) return;
      if (value === this.zoomEditStart) return view.disableAutoZoom();
      const match = /^\s*(\d+(?:[.,]\d*)?|[.,]\d+)\s*%?\s*$/.exec(value);
      if (match) {
        const scale = Number(match[1].replace(",", ".")) / 100;
        lumine.commands.dispatch(view.element, "image-editor:set-zoom", { scale });
      }
    };
    const mousedown = (event) => {
      // Select the whole value on entry, then allow normal caret placement.
      if (event.button === 1 || (event.button === 0 && view.document.activeElement !== input))
        event.preventDefault();
    };
    const click = (event) => {
      if (event.button === 0 && !input.disabled && view.document.activeElement !== input) {
        event.preventDefault();
        input.focus({ preventScroll: true });
      } else reset(event);
    };
    const wheel = (event) => {
      if (view._destroyed || !view.loaded || event.defaultPrevented) return;
      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? view.refs.imageContainer.clientHeight
            : 1;
      const delta = event.deltaY * unit;
      if (!Number.isFinite(delta) || delta === 0) return;
      event.preventDefault();
      event.stopPropagation();
      view.zoomToCenterPoint(view.zoom * Math.exp(-delta * 0.002), { smooth: true });
    };
    const focus = () => {
      this.zoomEditStart = input.value;
      input.select();
    };
    const blur = () => (input.value = view.viewport.zoomController.getZoomPercentage());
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
      element.addEventListener(name, handler, { ...options, signal: view.lifetime.signal });
    view.disposables.add(
      view.onDidLoad(() => (input.disabled = false)),
      new Disposable(() => {
        this.overlayObserver?.disconnect();
        this.closeZoomMenu();
      }),
    );
  }

  showSpinner() {
    const view = this.view;
    if (view.refs.loadingSpinner) {
      view.refs.loadingSpinner.classList.add("visible");
    }
  }

  hideSpinner() {
    const view = this.view;
    if (view.refs.loadingSpinner) {
      view.refs.loadingSpinner.classList.remove("visible");
    }
  }

  updateOperationIndicator() {
    const view = this.view;
    const { running, waiting } = view.editor.document.operationQueue;
    this.operationIndicator.update({
      active:
        running && !running.signal.aborted
          ? { label: running.label, cancellable: running.canCancel }
          : null,
      waiting,
    });
    this.updateHistoryButtonState();
    lumine.commands.invalidateAvailability({ target: view.element });
  }

  _syncZoomControls() {
    const view = this.view;
    const input = view.refs.zoomInput;
    const percent = view.viewport.zoomController.getZoomPercentage();
    const editing = view.document.activeElement === input;
    if (input.value !== percent && (!editing || input.value === this.zoomEditStart)) {
      input.value = percent;
      if (editing) {
        this.zoomEditStart = percent;
        input.select();
      }
    }
    this.updateZoomButtonState();
  }

  updateZoomButtonState() {
    const view = this.view;
    const button = view.refs?.zoomToFitButton;
    if (!button) return;
    const mode = view.auto ? view.viewport.zoomMode || "auto" : undefined;
    button.classList.toggle("selected", mode === "auto");
    if (button.dataset.zoomMode === mode) return;
    if (mode) button.dataset.zoomMode = mode;
    else delete button.dataset.zoomMode;
  }

  closeZoomMenu() {
    this.zoomMenu?.close({ cancelled: true, restoreFocus: false });
  }

  showZoomMenu(event) {
    const view = this.view;
    if (!view.loaded || view._destroyed) return;
    const { zoomInput } = view.refs;
    const keyboardActivation = event.button !== 2 && view.document.activeElement === zoomInput;
    if (!keyboardActivation) view.element.focus({ preventScroll: true });
    this.closeZoomMenu();
    const modes = [
      ["Automatic Zoom", "auto", "automatic-zoom"],
      ["Fit to View", "fit-image", "fit-to-view"],
      ["Fit Width", "fit-width", "fit-width"],
    ];
    const mode = view.auto ? view.viewport.zoomMode || "auto" : null;
    const menu = lumine.menu.showPopup({
      target: view.element,
      anchor: view.refs.zoomToFitButton,
      placement: "below",
      alignment: "left",
      restoreFocusTarget: keyboardActivation ? zoomInput : view.element,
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
        ...view.levels.map((scale) => ({
          label: `${Math.round(scale * 100)}%`,
          type: "radio",
          checked: !mode && Math.abs(view.zoom - scale) < 0.0005,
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

  updateHistoryButtonState() {
    const view = this.view;
    const enabled = view.loaded && !view._destroyed && !view.readOnly;
    const editing = view.editor.document.operationQueue.hasPendingChanges;
    const undo = enabled && (editing || view.historyManager.canUndo());
    const redo = enabled && (editing || view.historyManager.canRedo());
    if (view.refs.undoButton.disabled === undo) view.refs.undoButton.disabled = !undo;
    if (view.refs.redoButton.disabled === redo) view.refs.redoButton.disabled = !redo;
  }
};
