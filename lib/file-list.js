const path = require("path");
const { CompositeDisposable } = require("lumine");
const paths = require("./paths");

const samePath = (left, right) =>
  left === right ||
  (process.platform === "win32" &&
    left != null &&
    right != null &&
    paths.normalizePathKey(left) === paths.normalizePathKey(right));

module.exports = class FileList {
  constructor(view, { getLauncher, getOpenExternal } = {}) {
    this.view = view;
    this.getLauncher = getLauncher;
    this.getOpenExternal = getOpenExternal;
    this.rows = [];
    this.session = 0;
    this.destroyed = false;
    this.window =
      lumine.workspace.getWindowForElement(view.element) ?? lumine.workspace.getMainWindow();
    this.selectListHost = lumine.workspace.addSelectList(
      {
        items: [],
        emptyMessage: "No images found",
        source: {
          mode: "snapshot",
          loadingMessage: "Loading images…",
          load: (request) => this.loadFiles(request),
        },
        getItemId: (row) => row.id,
        search: { getFilterText: (row) => row.name, ignoreDiacritics: true },
        renderItem: (row, { highlight }) => ({
          primary: highlight(row.name),
        }),
        commands: {
          "image-editor:open-selected-file": {
            description: "Open the selected file with its default opener.",
            didDispatch: ({ detail }) =>
              this.openFile(detail.item, {
                signal: detail.signal,
                keepOpen: detail.keepOpen,
                pending: lumine.config.get("core.allowPendingPaneItems"),
              }),
          },
          "image-editor:open-selected-with": {
            description: "Choose an opener for the selected file.",
            didDispatch: ({ detail }) => this.performFileAction(detail.item, "with", detail),
          },
          "image-editor:open-selected-external": {
            description: "Open the selected file in its external application.",
            didDispatch: ({ detail }) => this.performFileAction(detail.item, "external", detail),
          },
          "image-editor:show-selected-in-folder": {
            description: "Reveal the selected file in the system file manager.",
            didDispatch: ({ detail }) => this.performFileAction(detail.item, "show", detail),
          },
        },
        actions: [
          {
            command: "image-editor:open-selected-file",
            context: "item",
            primary: true,
            disposition: "close",
            dispatch: "local",
          },
          ...[
            "image-editor:open-selected-with",
            "image-editor:open-selected-external",
            "image-editor:show-selected-in-folder",
          ].map((command) => ({ command, context: "item", group: "File", disposition: "close" })),
        ],
      },
      {
        window: this.window,
        className: "image-editor-list",
        crumb: "Folder Images",
      },
    );
    this.selectList = this.selectListHost.getModel();
    this.disposables = new CompositeDisposable(
      this.selectListHost.onDidHide(() => this.navigationAbortController?.abort()),
      view.editor.onDidChangePath((filePath) => {
        if (!this.openingPath || !samePath(filePath, this.openingPath))
          this.selectListHost.cancel("source-changed");
      }),
      this.selectList.onDidConfirmEmptySelection(() =>
        this.selectListHost.cancel("empty-selection"),
      ),
    );
  }

  isCurrentSource(source) {
    return (
      !this.destroyed &&
      !this.view._destroyed &&
      !this.view.editor.destroyed &&
      source === this.source &&
      source.file === this.view.editor.file &&
      source.filePath === this.view.editor.getPath()
    );
  }

  async loadFiles({ signal }) {
    const source = this.source;
    const documentGeneration = this.view.documentGeneration;
    const load = this.view.loadingAbortController;
    let listing;
    // Join the replacement read once. Continued invalidation should retire
    // this snapshot instead of keeping a picker open in a retry loop.
    for (let attempt = 0; attempt < 2; attempt++) {
      const generation = this.view.navigator.listGeneration;
      listing = await this.view.getFileList();
      if (signal.aborted || this.destroyed) return;
      if (
        !source.filePath ||
        !this.isCurrentSource(source) ||
        documentGeneration !== this.view.documentGeneration ||
        load !== this.view.loadingAbortController ||
        (attempt === 1 && generation !== this.view.navigator.listGeneration)
      ) {
        this.selectListHost.cancel("source-changed");
        return;
      }
      if (generation === this.view.navigator.listGeneration) break;
    }
    this.rows = listing.files.map((filePath, index) => ({
      id: `${source.session}:${filePath}`,
      index,
      filePath,
      name: path.basename(filePath),
    }));
    // The navigator already resolved any filesystem aliases for this source.
    const current = this.rows[listing.currentIndex];
    return {
      items: this.rows,
      itemUpdateOptions: {
        selection: current && !this.selectList.getQuery() ? { id: current.id } : { mode: "first" },
      },
    };
  }

  isCurrentRow(row) {
    return (
      row != null &&
      this.rows[row.index] === row &&
      this.isCurrentSource(this.source) &&
      !this.window.isDestroyed() &&
      !this.pane?.isDestroyed()
    );
  }

  async performFileAction(row, mode, { signal, keepOpen = false } = {}) {
    if (!this.isCurrentRow(row)) return;
    signal?.throwIfAborted();
    const { filePath } = row;
    if (mode === "with") {
      if (keepOpen) this.preserveSource();
      const launcher = this.getLauncher?.();
      if (!launcher) throw new Error("The Launcher package is not available.");
      return launcher.open({ path: filePath, pane: this.pane });
    }
    const openExternal = this.getOpenExternal?.();
    if (!openExternal) throw new Error("The Open External service is not available.");
    return mode === "external"
      ? openExternal.openExternal(filePath)
      : openExternal.showInFolder(filePath);
  }

  async openFile(row, { signal, keepOpen = false, ...options } = {}) {
    if (!this.isCurrentRow(row)) return;
    signal?.throwIfAborted();
    // Opening any new item replaces the pane's pending item. Preserve the
    // image that owns this picker before navigating repeatedly from it.
    if (keepOpen) this.preserveSource();
    const controller = new AbortController();
    this.navigationAbortController = controller;
    this.openingPath = row.filePath;
    try {
      const navigationSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      const item = await lumine.workspace.open(row.filePath, {
        signal: navigationSignal,
        pane: this.pane,
        pending: false,
        ...options,
      });
      if (!item) {
        const error = new Error("Opening the selected file was cancelled.");
        error.name = "AbortError";
        throw error;
      }
      return item;
    } finally {
      if (this.navigationAbortController === controller) {
        this.navigationAbortController = null;
        this.openingPath = null;
      }
    }
  }

  preserveSource() {
    if (this.pane?.getPendingItem() === this.view.editor) this.pane.clearPendingItem();
  }

  show() {
    if (this.destroyed || this.view._destroyed) return;
    const filePath = this.view.editor.getPath();
    this.pane =
      lumine.workspace.paneForItem(this.view.editor) ??
      this.window.getEditorContainer().getActivePane();
    this.source = {
      session: ++this.session,
      filePath,
      file: this.view.editor.file,
    };
    this.view.navigator.invalidateCache();
    this.rows = [];
    this.selectList.setItems([]);
    return this.selectListHost.show();
  }

  destroy() {
    if (this.destroyed) return;
    // A successful open can replace the pending image that owns this picker.
    // Finish that committed action before retiring its dialog and signal.
    if (
      this.openingPath &&
      this.selectList.isActionPending() &&
      this.pane
        ?.getItems()
        .some(
          (item) =>
            item !== this.view.editor &&
            item.getPath?.() &&
            samePath(item.getPath(), this.openingPath),
        )
    ) {
      this.retiringSubscription ??= this.selectList.onDidFinishAction(() => {
        this.retiringSubscription.dispose();
        this.retiringSubscription = null;
        this.destroy();
      });
      return;
    }
    this.destroyed = true;
    this.retiringSubscription?.dispose();
    this.navigationAbortController?.abort();
    this.disposables.dispose();
    this.rows = [];
    this.selectListHost.destroy();
  }
};
