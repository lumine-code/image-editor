const path = require("path");
const paths = require("./paths");
const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");

let ImageEditor = null;
const imageViews = new WeakMap();

function getImageEditor() {
  if (ImageEditor == null) {
    const etch = require("@lumine-code/etch");
    // Etch holds its scheduler per copy of the library. Install Lumine's
    // scheduler before requiring the first view, but keep the whole view graph
    // out of startup until an image is actually opened.
    etch.setScheduler(lumine.views);
    ImageEditor = require("./editor");
  }
  return ImageEditor;
}

/**
 * Image Editor Package
 * Provides an image viewer for common image formats.
 * Supports zooming and panning.
 */
module.exports = {
  registerView(view) {
    imageViews.set(view.element, view);
    return new Disposable(() => imageViews.delete(view.element));
  },

  viewForTarget(target) {
    return imageViews.get(target?.closest?.(".image-editor"));
  },

  visiblePanesInWindow(window) {
    return lumine.workspace
      .getVisiblePanes()
      .filter((pane) => pane.getContainer().getWindow() === window);
  },

  navigableViewInPane(pane, action) {
    const item = pane.getActiveItem();
    if (ImageEditor == null || !(item instanceof ImageEditor) || item.destroyed) return;
    const view = item.editorView;
    if (view?.loaded && view.canNavigateImage(action)) return view;
  },

  canNavigateVisibleImages(window, action) {
    return (
      Boolean(window) &&
      this.visibleImageNavigations?.has(window) === false &&
      this.visiblePanesInWindow(window).some((pane) => this.navigableViewInPane(pane, action))
    );
  },

  async navigateVisibleImages(window, action) {
    const navigations = this.visibleImageNavigations;
    if (!window || !navigations || navigations.has(window)) return;
    const targets = this.visiblePanesInWindow(window)
      .map((pane) => ({ pane, view: this.navigableViewInPane(pane, action) }))
      .filter(({ view }) => view);
    if (!targets.length) return;

    navigations.add(window);
    lumine.commands.invalidateAvailability();
    try {
      // Finish each step before opening another save prompt in this window.
      for (const { pane, view } of targets) {
        if (this.visibleImageNavigations !== navigations) break;
        if (
          !this.visiblePanesInWindow(window).includes(pane) ||
          this.navigableViewInPane(pane, action) !== view
        )
          continue;
        await view[action]();
      }
    } finally {
      navigations.delete(window);
      lumine.commands.invalidateAvailability();
    }
  },

  consumeMetadata(service) {
    const providers = (this.metadataProviders ??= []);
    const edge = { service };
    providers.push(edge);
    lumine.commands.invalidateAvailability();
    return new Disposable(() => {
      const index = providers.indexOf(edge);
      if (index >= 0) providers.splice(index, 1);
      lumine.commands.invalidateAvailability();
    });
  },

  canShowMetadata() {
    return Boolean(this.metadataProviders?.length);
  },

  showMetadata(item) {
    if (!item || item.destroyed) return;
    return this.metadataProviders?.at(-1)?.service.showForItem(item, { focus: true });
  },

  consumeLauncher(service, delivery) {
    return this.launcherSelection?.add(service, delivery) ?? new Disposable();
  },

  getLauncher() {
    return this.launcherSelection?.current;
  },

  consumeOpenExternal(service, delivery) {
    return this.openExternalSelection?.add(service, delivery) ?? new Disposable();
  },

  getOpenExternal() {
    return this.openExternalSelection?.current;
  },

  provideBackgroundTips() {
    return {
      packageName: "image-editor",
      tips: [
        "In the image editor you can crop the picture to the current selection with {{ 'image-editor:crop-to-selection' | keystroke }}",
        "You can search image filenames in the current folder with {{ 'image-editor:list' | keystroke }}",
      ],
    };
  },

  /**
   * Opens an image from a data URL in a new image editor tab.
   * This allows other packages to display images without saving to disk.
   * @param {string} dataUrl - The image data URL (e.g., "data:image/png;base64,...")
   * @param {string} [title="Untitled Image"] - The title for the editor tab
   * @param {Object} [options] - Optional workspace pane, activation capture and cancellation signal
   * @returns {Promise<ImageEditor|undefined>} The opened image editor, when presented
   */
  async openFromDataUrl(dataUrl, title = "Untitled Image", options) {
    const { pane, activation, signal } = options ?? {};
    if (signal?.aborted || activation?.isCurrent() === false) return;
    const imageEditor = getImageEditor().fromDataUrl(dataUrl, title);
    const workspace = lumine.workspace;
    let opened;
    try {
      opened = options
        ? await workspace.open(imageEditor, { pane, activation, signal })
        : await workspace.open(imageEditor);
      return opened;
    } finally {
      if (opened !== imageEditor && !workspace.paneForItem(imageEditor)) imageEditor.destroy();
    }
  },

  provideBreadcrumbsControls() {
    const owner = this.disposables;
    return {
      createControls({ item, document, createIcon }) {
        if (!owner || owner.disposed) return null;
        if (typeof createIcon !== "function") return null;
        if (ImageEditor == null || !(item instanceof ImageEditor) || item.destroyed) return null;
        return item.view?.toolbar.createBreadcrumbControls(document, createIcon) ?? null;
      },
    };
  },

  provideNavigationAdapter() {
    return {
      handlesItem: (item) => ImageEditor != null && item instanceof ImageEditor,
      observeHeaders: (item, callback) => {
        item._navigationHeaders = null;
        let published;
        let disposed = false;
        let refreshGeneration = 0;
        const stop = () => {
          disposed = true;
          refreshGeneration++;
          if (item._navigationHeaders === published) item._navigationHeaders = null;
          published = null;
        };
        const refresh = async () => {
          if (disposed || item.destroyed) return;
          const generation = ++refreshGeneration;
          const uri = item.getURI();
          const view = item.view;
          if (!view) return;
          const fileList = await view.getFileList();
          if (
            disposed ||
            item.destroyed ||
            generation !== refreshGeneration ||
            item.getURI() !== uri ||
            item.editorView !== view
          ) {
            return;
          }
          published = (fileList?.files ?? []).map((filePath, index) => ({
            text: path.basename(filePath),
            filePath,
            classList: [],
            currentCount: fileList.currentIndex === index ? 1 : 0,
            stackCount: fileList.currentIndex === index ? 1 : 0,
            level: 1,
            children: [],
            startPoint: { row: index, column: 0 },
            endPoint: { row: index, column: 0 },
          }));
          item._navigationHeaders = published;
          callback(published, { instant: true });
        };
        const subscriptions = new CompositeDisposable(
          new Disposable(stop),
          item.view.navigator.onDidInvalidate(refresh),
          item.onDidChange(refresh),
          // Resource replacement and relocation both publish a path change.
          item.onDidChangePath(refresh),
          item.onDidDestroy(stop),
        );
        refresh();
        return subscriptions;
      },
      navigateTo: async (item, header) => {
        const element = lumine.views.getView(item);
        const opened = await lumine.workspace.open(item, { searchAllPanes: true });
        if (!opened) return;
        const navigation = item.view?.loadImageFromNavigation(header.filePath);
        element.focus();
        return navigation;
      },
    };
  },

  /**
   * Provides the image-editor service for other packages.
   * @returns {Object} Service object with openFromDataUrl method
   */
  provideImageEditor() {
    return {
      openFromDataUrl: this.openFromDataUrl.bind(this),
    };
  },

  restoreSessionState(state = {}) {
    require("./document").restoreState(state.documents);
  },

  openDocuments() {
    const Document = require("./document");
    const documents = new Map();
    for (const item of Document.openEditors()) {
      const document = item.document;
      const existing = documents.get(document);
      if (!existing || (!existing.editorView?.loaded && item.editorView?.loaded))
        documents.set(document, item);
    }
    return documents;
  },

  async prepareToSerialize() {
    while (true) {
      const documents = this.openDocuments();
      await Promise.all(
        [...documents].map(([document, item]) =>
          document.prepareSnapshot(() => item.editorView?.captureSnapshotPixels()),
        ),
      );
      const current = this.openDocuments();
      if (
        current.size === documents.size &&
        [...current.keys()].every(
          (document) => documents.has(document) && document.isSnapshotCurrent(),
        )
      )
        return;
    }
  },

  serializeSessionState() {
    return {
      documents: Object.fromEntries(
        [...this.openDocuments().keys()].map((document) => [
          document.id,
          document.serializePrepared(),
        ]),
      ),
    };
  },

  /**
   * Activates the package and registers the image file opener.
   */
  activate() {
    this.imageEditorStatusView = null;
    this.statusViews = new Map();
    this.visibleImageNavigations = new Set();
    this.launcherSelection = new ServiceSelection();
    this.openExternalSelection = new ServiceSelection();
    this.disposables = new CompositeDisposable(this.launcherSelection, this.openExternalSelection);
    this.disposables.add(
      lumine.commands.add("lumine-workspace", {
        "image-editor:previous-images-in-visible-panes": {
          description: "Step back in each visible image pane's own folder.",
          isAvailable: ({ context }) =>
            this.canNavigateVisibleImages(context?.window, "previousImage"),
          didDispatch: ({ context }) =>
            this.navigateVisibleImages(context?.window, "previousImage"),
        },
        "image-editor:next-images-in-visible-panes": {
          description: "Step forward in each visible image pane's own folder.",
          isAvailable: ({ context }) => this.canNavigateVisibleImages(context?.window, "nextImage"),
          didDispatch: ({ context }) => this.navigateVisibleImages(context?.window, "nextImage"),
        },
        "image-editor:first-images-in-visible-panes": {
          description: "Jump to the start of each visible image pane's own folder.",
          isAvailable: ({ context }) =>
            this.canNavigateVisibleImages(context?.window, "firstImage"),
          didDispatch: ({ context }) => this.navigateVisibleImages(context?.window, "firstImage"),
        },
        "image-editor:last-images-in-visible-panes": {
          description: "Jump to the end of each visible image pane's own folder.",
          isAvailable: ({ context }) => this.canNavigateVisibleImages(context?.window, "lastImage"),
          didDispatch: ({ context }) => this.navigateVisibleImages(context?.window, "lastImage"),
        },
      }),
      lumine.commands.add(".image-editor", {
        "image-editor:show-properties": {
          description: "Inspect image and file metadata in the metadata panel.",
          isAvailable: ({ target }) =>
            this.canShowMetadata() && Boolean(this.viewForTarget(target)?.editor),
          didDispatch: (event) => this.showMetadata(this.viewForTarget(event.target)?.editor),
        },
      }),
    );
    const canScroll = ({ target }) => {
      const view = this.viewForTarget(target);
      return view?.canSetZoomPreset({ scale: 1 }) === true;
    };
    this.disposables.add(
      lumine.commands.add(".image-editor", {
        "image-editor:scroll-up": {
          isAvailable: canScroll,
          didDispatch: (event) => this.viewForTarget(event.target)?.scrollUp(),
        },
        "image-editor:scroll-down": {
          isAvailable: canScroll,
          didDispatch: (event) => this.viewForTarget(event.target)?.scrollDown(),
        },
        "image-editor:scroll-left": {
          isAvailable: canScroll,
          didDispatch: (event) => this.viewForTarget(event.target)?.scrollLeft(),
        },
        "image-editor:scroll-right": {
          isAvailable: canScroll,
          didDispatch: (event) => this.viewForTarget(event.target)?.scrollRight(),
        },
        "image-editor:zoom-next-level": {
          description: "Increase zoom to the next preset from the zoom menu.",
          isAvailable: ({ target }) =>
            this.viewForTarget(target)?.canSetZoomPreset({ scale: 1 }) === true,
          didDispatch: (event) => this.viewForTarget(event.target)?.zoomNextLevel(),
        },
        "image-editor:zoom-previous-level": {
          description: "Decrease zoom to the previous preset from the zoom menu.",
          isAvailable: ({ target }) =>
            this.viewForTarget(target)?.canSetZoomPreset({ scale: 1 }) === true,
          didDispatch: (event) => this.viewForTarget(event.target)?.zoomPreviousLevel(),
        },
        "image-editor:fit-to-view": {
          isAvailable: ({ target }) =>
            this.viewForTarget(target)?.canSetZoomPreset({ mode: "fit-image" }) === true,
          didDispatch: (event) =>
            this.viewForTarget(event.target)?.setZoomPreset({ mode: "fit-image" }),
        },
        "image-editor:fit-width": {
          isAvailable: ({ target }) =>
            this.viewForTarget(target)?.canSetZoomPreset({ mode: "fit-width" }) === true,
          didDispatch: (event) =>
            this.viewForTarget(event.target)?.setZoomPreset({ mode: "fit-width" }),
        },
        "image-editor:set-zoom": {
          hiddenInCommandPalette: true,
          isAvailable: ({ target, detail }) =>
            this.viewForTarget(target)?.canSetZoomPreset(detail) === true,
          didDispatch: (event) => this.viewForTarget(event.target)?.setZoomPreset(event.detail),
        },
      }),
    );
    this.disposables.add(
      lumine.workspace.addPathOpener({
        id: "image-editor",
        label: "Image Editor",
        canOpen: (uri) => paths.isNavigableImage(uri),
        isDefaultEligible: (uri) => {
          const extension = path.extname(uri).toLowerCase().slice(1);
          return lumine.config
            .get("image-editor.defaultExtensions")
            .some((entry) => entry.trim().toLowerCase().replace(/^\./, "") === extension);
        },
        open: (uri, { signal } = {}) => {
          const owner = this.disposables;
          const open = () => {
            if (!owner || owner.disposed || this.disposables !== owner || signal?.aborted) return;
            const pending = require("./document").waitForSaveDestination(uri);
            return pending ? pending.then(open) : new (getImageEditor())(uri);
          };
          return open();
        },
        handlesItem: (item) => ImageEditor != null && item instanceof ImageEditor,
        canReusePendingItem: (item, uri) =>
          ImageEditor != null &&
          item instanceof ImageEditor &&
          !item.destroyed &&
          !item.isTemporary() &&
          item.getFileState() === "unmodified" &&
          !item.editorView?.isSaving &&
          paths.isNavigableImage(uri),
        reusePendingItem: (item, uri, _options, { signal }) =>
          item.view?.loadImageFromNavigation(uri, { signal, pending: true }) ?? false,
      }),
      lumine.workspace.addPathOpener({
        id: "image-editor:folder",
        label: "Image Editor",
        pathKinds: ["directory"],
        presentsItem: true,
        canOpen: () => Boolean(this.directoryProviders?.length),
        isDefaultEligible: () => false,
        open: (directory, options) => this.openFolder(directory, options),
      }),
    );
  },

  /**
   * Deactivates the package and disposes resources.
   */
  async deactivate() {
    for (const state of this.statusViews?.values() || []) {
      state.subscription.dispose();
      state.view?.destroy();
    }
    this.statusViews?.clear();
    this.imageEditorStatusView = null;
    this.statusBar = null;
    this.disposables?.dispose();
    this.disposables = null;
    this.visibleImageNavigations = null;
    this.directoryProviders = [];
    this.metadataProviders = [];

    if (ImageEditor != null) {
      const closures = [];
      for (const item of require("./document").openEditors()) {
        const pane = lumine.workspace.paneForItem(item);
        if (pane) closures.push(pane.destroyItem(item, true));
        else item.destroy();
      }
      await Promise.all(closures);
    }
  },

  invalidateNavigationCaches(resetWatchers = false) {
    this.directoryListingGeneration = (this.directoryListingGeneration ?? 0) + 1;
    if (ImageEditor == null) return;
    for (const item of require("./document").openEditors()) {
      const navigator = item.editorView?.navigator;
      if (resetWatchers) navigator?.resetDirectoryWatcher();
      navigator?.invalidateCache();
    }
  },

  async openFolder(directory, { sourceWindow, ...options }) {
    const owner = this.disposables;
    const { pane } = options;
    const files = await this.listDirectoryFiles(directory);
    if (
      !owner ||
      owner.disposed ||
      this.disposables !== owner ||
      !this.directoryProviders?.length ||
      options.signal?.aborted ||
      options.activation?.isCurrent() === false ||
      pane.isDestroyed()
    )
      return;

    const first = files.find((file) => paths.isNavigableImage(file));
    if (!first) {
      // An empty detached window is released without ever being shown.
      lumine.notifications.addInfo("No visible images found in this folder.", {
        window: sourceWindow ?? pane.getContainer().getWindow(),
      });
      return;
    }

    // Resolve existing tabs and pending previews by file path. Only the file
    // opening should present an item and publish its URI to the workspace.
    return lumine.workspace.open(first, {
      ...options,
      opener: "image-editor",
      pathKind: "file",
    });
  },

  async listDirectoryFiles(directory) {
    while (this.directoryProviders?.length) {
      const generation = this.directoryListingGeneration;
      const service = this.directoryProviders.at(-1).service;
      try {
        const files = await service.listFiles(directory);
        if (generation === this.directoryListingGeneration) return files;
      } catch (error) {
        if (generation === this.directoryListingGeneration) throw error;
      }
    }
    return [];
  },

  watchDirectory(directory, callback) {
    return this.directoryProviders?.at(-1)?.service.watchDirectory(directory, callback);
  },

  consumeTreeViewDirectory(service) {
    const providers = (this.directoryProviders ??= []);
    const edge = { service };
    providers.push(edge);
    const changes = service.onDidChange(() => this.invalidateNavigationCaches());
    this.invalidateNavigationCaches(true);
    return new Disposable(() => {
      changes.dispose();
      const index = providers.indexOf(edge);
      if (index >= 0) providers.splice(index, 1);
      this.invalidateNavigationCaches(true);
    });
  },

  /**
   * Consumes the status bar service for image dimension display.
   * @param {Object} statusBar - The status bar service object
   * @returns {Disposable} The status-bar service edge cleanup
   */
  consumeStatusBar(service) {
    return service.observeWindows(
      (scopedStatusBar, context) => this.consumeWindowStatusBar(scopedStatusBar, context),
      { windows: "all" },
    );
  },

  consumeWindowStatusBar(statusBar, context) {
    const views = this.statusViews;
    let state = views.get(statusBar);
    if (!state) {
      state = { leases: 0, view: null, subscription: null };
      views.set(statusBar, state);
      const mount = () => {
        if (
          state.view ||
          ImageEditor == null ||
          !(context.editorContainer.getActivePaneItem() instanceof ImageEditor)
        )
          return;
        const StatusView = require("./status");
        state.view = new StatusView(statusBar, context);
        state.view.attach();
        if (context.window.isMain()) this.imageEditorStatusView = state.view;
      };
      state.subscription = context.editorContainer.onDidChangeActivePaneItem(mount);
      mount();
    }
    state.leases++;
    return new Disposable(() => {
      if (--state.leases > 0 || views.get(statusBar) !== state) return;
      views.delete(statusBar);
      state.subscription.dispose();
      state.view?.destroy();
      if (this.imageEditorStatusView === state.view)
        this.imageEditorStatusView = [...views.values()].at(-1)?.view ?? null;
    });
  },

  /**
   * Deserializes an ImageEditor from saved state.
   * @param {Object} state - The serialized state
   * @returns {ImageEditor} The restored image editor
   */
  deserialize(state) {
    return getImageEditor().deserialize(state);
  },
};
