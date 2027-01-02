const ImageNavigator = require("./navigation");
const paths = require("./paths");

module.exports = class ImageBrowser {
  constructor(view) {
    this.view = view;
    this.navigator = new ImageNavigator({
      extensions: paths.NAVIGABLE_EXTENSIONS,
      listDirectoryFiles: (directory) => require("./main").listDirectoryFiles(directory),
      watchDirectory: (directory, callback) =>
        require("./main").watchDirectory(directory, callback),
    });
  }

  async nextImage() {
    return this._step(1, "right");
  }

  async previousImage() {
    return this._step(-1, "left");
  }

  /**
   * Move one image along, showing the boundary overlay when the step wraps.
   *
   * Both answers come from a single listing. Taken separately they could
   * disagree: a file event can invalidate the cache between two awaits, so the
   * overlay would describe a boundary the step no longer sees.
   */
  async _step(direction, boundary) {
    const view = this.view;
    const now = Date.now();
    if (this.lastNavigationTime && now - this.lastNavigationTime < 50) return;
    this.lastNavigationTime = now;

    const currentLoad = view.loader.loadingAbortController;
    const currentFile = view.editor.file;
    const currentPath = view.editor.getPath();
    const generation = this.navigator.listGeneration;
    const fileList = await this.navigator.getCursor(currentPath);
    if (
      view._destroyed ||
      generation !== this.navigator.listGeneration ||
      currentFile !== view.editor.file ||
      currentLoad !== view.loader.loadingAbortController
    ) {
      return;
    }
    const cycle = lumine.config.get("image-editor.scrollCycle") !== false;

    // The displayed file stays put while decoding. Count further steps from
    // the requested file, using its position in the latest directory listing.
    const step = currentLoad?.step;
    const pendingIndex =
      step && step.from === currentFile && !currentLoad.cancelled
        ? (fileList.index?.get(paths.normalizePathKey(step.target)) ?? -1)
        : -1;
    const cursor = pendingIndex < 0 ? fileList : { ...fileList, currentIndex: pendingIndex };

    const atBoundary =
      cursor.files.length > 0 &&
      (direction > 0 ? cursor.currentIndex === cursor.files.length - 1 : cursor.currentIndex === 0);
    if (cycle && atBoundary) view.showBoundaryOverlay(boundary);

    const target = this.navigator.stepFrom(cursor, direction, { cycle });
    if (!target) return;
    // Use the listing's spelling to respect aliases on case-insensitive volumes.
    const displayed = fileList.files[fileList.currentIndex] ?? currentPath;
    if (paths.normalizePathKey(target) === paths.normalizePathKey(displayed)) {
      // Reversing or wrapping back to the visible file preserves its viewport.
      if (pendingIndex >= 0) currentLoad.cancel();
      return;
    }
    const changed = await view.loadImageFromNavigation(target, { step: true });
    if (
      changed &&
      !view._destroyed &&
      generation === this.navigator.listGeneration &&
      view.editor.getPath() === target &&
      lumine.workspace.getActivePaneItem() === view.editor
    ) {
      const index = fileList.index?.get(paths.normalizePathKey(target));
      const adjacent = index == null ? null : fileList.files[index + direction];
      if (adjacent && adjacent !== displayed) view.sources.prefetch(adjacent);
    }
    return changed;
  }

  showBoundaryOverlay(direction) {
    const view = this.view;
    const overlay = view.refs.boundaryOverlay;
    if (!overlay) return;
    const restart = overlay.classList.contains("active");
    this.clearBoundaryOverlay();
    const name = direction === "left" ? "move-down" : "move-up";
    if (this.boundaryIcon !== name) {
      overlay.replaceChildren(
        lumine.icons.create(name, { set: "svg", document: overlay.ownerDocument }),
      );
      this.boundaryIcon = name;
    }
    // Only interrupting a flash needs a style flush to restart the animation.
    if (restart) overlay.offsetHeight;
    overlay.classList.add("active");
    const window = view.window;
    this.boundaryOverlayWindow = window;
    const timer = window.setTimeout(() => {
      if (this.boundaryOverlayWindow !== window || this.boundaryOverlayTimeout !== timer) return;
      this.boundaryOverlayTimeout = null;
      this.boundaryOverlayWindow = null;
      overlay.classList.remove("active");
    }, 800);
    this.boundaryOverlayTimeout = timer;
  }

  clearBoundaryOverlay() {
    if (this.boundaryOverlayTimeout != null)
      this.boundaryOverlayWindow?.clearTimeout(this.boundaryOverlayTimeout);
    this.boundaryOverlayTimeout = null;
    this.boundaryOverlayWindow = null;
    this.view.refs?.boundaryOverlay?.classList.remove("active");
  }

  async firstImage() {
    const view = this.view;
    const currentLoad = view.loader.loadingAbortController;
    const currentFile = view.editor.file;
    const generation = this.navigator.listGeneration;
    const firstPath = await this.navigator.getFirstImage(view.editor.getPath(), {
      skipCurrent: true,
    });
    if (
      view._destroyed ||
      generation !== this.navigator.listGeneration ||
      currentFile !== view.editor.file ||
      currentLoad !== view.loader.loadingAbortController
    ) {
      return;
    }
    if (firstPath) return view.loadImageFromNavigation(firstPath);
  }

  async lastImage() {
    const view = this.view;
    const currentLoad = view.loader.loadingAbortController;
    const currentFile = view.editor.file;
    const generation = this.navigator.listGeneration;
    const lastPath = await this.navigator.getLastImage(view.editor.getPath(), {
      skipCurrent: true,
    });
    if (
      view._destroyed ||
      generation !== this.navigator.listGeneration ||
      currentFile !== view.editor.file ||
      currentLoad !== view.loader.loadingAbortController
    ) {
      return;
    }
    if (lastPath) return view.loadImageFromNavigation(lastPath);
  }

  // Public API for external packages (e.g., navigation-panel)
  getFileList() {
    const view = this.view;
    return this.navigator.getFileList(view.editor.getPath());
  }

  closeTransientUI() {
    this.clearBoundaryOverlay();
    this.fileListView?.destroy();
    this.fileListView = null;
  }

  dispose() {
    this.closeTransientUI();
    this.imagePositionListing = null;
    this.navigator.destroy();
  }

  resetImagePositionInput() {
    if (this.imagePositionListing)
      this.view.refs.imagePositionInput.value = String(this.imagePositionListing.currentIndex + 1);
  }

  bind() {
    this.view.disposables.add(
      this.navigator.onDidInvalidate(() => this.view.sources.cancelPrefetch()),
    );
    const view = this.view;
    const refresh = () => view.refreshImagePosition();
    const field = view.refs.imagePosition;
    const input = view.refs.imagePositionInput;
    const select = () => input.select();
    const change = () => this.commitImagePosition(false);
    const keydown = (event) => {
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Enter") this.commitImagePosition(true);
      else {
        this.resetImagePositionInput();
        view.element.focus();
      }
    };
    const wheel = async (event) => {
      if (
        view._destroyed ||
        !view.loaded ||
        event.defaultPrevented ||
        !Number.isFinite(event.deltaY) ||
        event.deltaY === 0
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      try {
        await (event.deltaY > 0 ? view.nextImage() : view.previousImage());
      } catch (error) {
        if (!view._destroyed && error.name !== "AbortError")
          lumine.notifications.addError("Failed to navigate images", {
            detail: error.message,
          });
      }
      if (!view._destroyed) this.resetImagePositionInput();
    };
    const { signal } = view.lifetime;
    input.addEventListener("focus", select, { signal });
    input.addEventListener("change", change, { signal });
    input.addEventListener("keydown", keydown, { signal });
    field.addEventListener("wheel", wheel, { passive: false, signal });
    view.disposables.add(
      this.navigator.onDidInvalidate(refresh),
      view.editor.onDidChangePath(refresh),
      lumine.config.onDidChange("image-editor.scrollCycle", () =>
        this.updateImageNavigationButtons(),
      ),
    );
    this.updateImagePosition(null);
    refresh();
  }

  async refreshImagePosition() {
    const view = this.view;
    if (view._destroyed) return;
    const generation = (this.imagePositionGeneration = (this.imagePositionGeneration ?? 0) + 1);
    const currentPath = view.editor.getPath();
    if (!currentPath) {
      if (this.navigator.requestedDirectoryKey) void this.navigator.getCursor(null);
      this.updateImagePosition(null);
      return;
    }
    const cached = this.navigator.getCachedCursor(currentPath);
    if (cached) {
      this.updateImagePosition(cached);
      return;
    }
    // Keep the last counter in place while the directory is loading. Commands
    // must not use a previous image's position, and disabling a focused input
    // would blur it before the replacement arrives.
    if (this.imagePositionListing && this.imagePositionListing.path !== currentPath) {
      this.imagePositionListing = null;
      view.refs.imagePositionInput.readOnly = true;
      this.updateImageNavigationButtons();
    }
    const listing = await this.navigator.getCursor(currentPath);
    if (
      view._destroyed ||
      generation !== this.imagePositionGeneration ||
      currentPath !== view.editor.getPath()
    )
      return;
    this.updateImagePosition(listing);
  }

  updateImagePosition(listing) {
    const view = this.view;
    const ready = listing?.currentIndex >= 0 && listing.currentIndex < listing.files.length;
    const previous = this.imagePositionListing;
    const total = ready ? listing.files.length : 0;
    this.imagePositionListing = ready
      ? { path: view.editor.getPath(), currentIndex: listing.currentIndex, total }
      : null;
    const input = view.refs.imagePositionInput;
    const editing =
      ready &&
      previous?.path === this.imagePositionListing.path &&
      view.document.activeElement === input &&
      input.value !== String(previous.currentIndex + 1);
    if (input.readOnly) input.readOnly = false;
    if (input.disabled === ready) input.disabled = !ready;
    const max = String(total || 1);
    const value = ready ? String(listing.currentIndex + 1) : "";
    const count = `/ ${total || "–"}`;
    if (input.max !== max) {
      input.max = max;
      view.refs.imagePosition.style.setProperty(
        "--breadcrumbs-digits",
        `${Math.max(2, max.length)}ch`,
      );
    }
    if (!editing && input.value !== value) input.value = value;
    if (view.refs.imagePositionCount.textContent !== count)
      view.refs.imagePositionCount.textContent = count;
    this.updateImageNavigationButtons();
  }

  updateImageNavigationButtons() {
    const view = this.view;
    let availabilityChanged = false;
    for (const [button, action] of [
      [view.refs.firstImageButton, "firstImage"],
      [view.refs.prevImageButton, "previousImage"],
      [view.refs.nextImageButton, "nextImage"],
      [view.refs.lastImageButton, "lastImage"],
    ]) {
      const disabled = !view.canNavigateImage(action);
      if (button.disabled !== disabled) {
        availabilityChanged = true;
        button.disabled = disabled;
      }
    }
    if (availabilityChanged) lumine.commands.invalidateAvailability();
  }

  canNavigateImage(action) {
    const view = this.view;
    const listing = this.imagePositionListing;
    if (view._destroyed || !listing) return false;
    switch (action) {
      case "firstImage":
        return listing.currentIndex > 0;
      case "previousImage":
        return view.canStepImage(-1);
      case "nextImage":
        return view.canStepImage(1);
      case "lastImage":
        return listing.currentIndex < listing.total - 1;
      default:
        return false;
    }
  }

  canStepImage(direction) {
    const listing = this.imagePositionListing;
    if (this.view._destroyed || !listing || listing.total < 2) return false;
    const index = listing.currentIndex + direction;
    return (
      lumine.config.get("image-editor.scrollCycle") !== false ||
      (index >= 0 && index < listing.total)
    );
  }

  cancelPendingPositionChange() {
    // Removing a focused field can dispatch change during the move. A late
    // listing must not navigate or block the first edit in the new host.
    if (!this.pendingPositionChange) return;
    this.pendingPositionChange = false;
    this.imagePositionCommit = null;
  }

  async commitImagePosition(focus) {
    const view = this.view;
    if (!this.imagePositionListing) return;
    const input = view.refs.imagePositionInput;
    const entered = Number(input.value);
    if (this.imagePositionCommit) {
      if (focus) view.element.focus();
      return this.imagePositionCommit;
    }
    const currentPath = view.editor.getPath();
    const currentLoad = view.loader.loadingAbortController;
    const generation = this.imagePositionGeneration;
    const navigate = async () => {
      const listing = await this.navigator.getCursor(currentPath);
      if (this.imagePositionCommit !== pending) return;
      this.pendingPositionChange = false;
      if (
        view._destroyed ||
        currentPath !== view.editor.getPath() ||
        currentLoad !== view.loader.loadingAbortController ||
        generation !== this.imagePositionGeneration ||
        listing.currentIndex < 0
      )
        return;
      const index =
        Number.isInteger(entered) && entered >= 1
          ? Math.min(entered, listing.files.length) - 1
          : listing.currentIndex;
      input.value = String(index + 1);
      if (index !== listing.currentIndex) await view.loadImageFromNavigation(listing.files[index]);
      if (!view._destroyed) await view.refreshImagePosition();
    };
    const pending = (this.imagePositionCommit = navigate());
    this.pendingPositionChange = !focus;
    try {
      // Enter can synchronously blur the input. Its change handler must see
      // the explicit request and leave it in charge.
      if (focus) view.element.focus();
      await pending;
    } finally {
      if (this.imagePositionCommit === pending) {
        this.imagePositionCommit = null;
        this.pendingPositionChange = false;
      }
    }
  }

  showFileList() {
    const view = this.view;
    if (view._destroyed) return;
    if (!view.editor.getPath()) {
      lumine.notifications.addWarning("Save this image before browsing its folder.");
      return;
    }
    this.fileListView ||= new (require("./file-list"))(view, {
      getLauncher: () => require("./main").getLauncher(),
      getOpenExternal: () => require("./main").getOpenExternal(),
    });
    return this.fileListView.show();
  }
};
