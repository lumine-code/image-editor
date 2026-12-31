const fileOps = require("./file-ops");

module.exports = class ImageFiles {
  constructor(view) {
    this.view = view;
  }

  async save() {
    const view = this.view;

    if (!view.editor.getPath()) return view.saveImage();
    return (
      (await view.runImageOperation(
        "Save Image",
        (operation) => this.saveToPath(view.editor.getPath(), operation),
        { trackPath: true },
      )) ?? false
    );
  }

  async saveWithPreflight(beforeSave, { onlyIfModified = false } = {}) {
    const view = this.view;

    return (
      (await view.runImageOperation(
        "Save Image",
        (operation) => {
          const document = view.editor.document;
          const filePath = document.getPath();
          if (!filePath || !view.loaded) return false;
          if (onlyIfModified && document.fileState === "unmodified") return true;
          const revision = view.editor.getPaneItemRevision();
          const isCurrent = () =>
            !view._destroyed &&
            view.editor.document === document &&
            view.editor.getPaneItemRevision() === revision &&
            document.getPath() === filePath;
          return this.saveToPath(filePath, operation, {
            beforeWrite: async () => {
              if (!isCurrent()) return false;
              document.reconcileFile();
              if (document.externalChangePending) document.confirmExternalChange();
              await beforeSave();
              return isCurrent();
            },
          });
        },
        { reportErrors: false, trackPath: true },
      )) ?? false
    );
  }

  async saveImage(destination) {
    const view = this.view;

    const document = view.editor.document;
    const useDialog = destination == null;
    if (view._destroyed || !view.loaded || (useDialog && document.saveDialogPending)) return false;
    view.editor.terminatePendingState();
    const revision = view.editor.getPaneItemRevision();
    const currentPath = view.editor.getPath();
    if (useDialog) document.setSaveDialogPending(true);
    try {
      const filePath = destination ?? (await fileOps.chooseSavePath(view.refs.image, currentPath));
      if (
        !filePath ||
        view._destroyed ||
        view.editor.document !== document ||
        view.editor.getPaneItemRevision() !== revision ||
        document.getPath() !== currentPath
      )
        return false;
      return (
        (await view.runImageOperation(
          "Save Image As",
          (operation) => this.saveToPath(filePath, operation, { saveAs: true }),
          { reportErrors: useDialog, trackPath: true },
        )) ?? false
      );
    } catch (error) {
      if (!useDialog) throw error;
      if (!view._destroyed)
        lumine.notifications.addError("Failed to save image", { detail: error.message });
      return false;
    } finally {
      if (useDialog) document.setSaveDialogPending(false);
    }
  }

  async saveToPath(filePath, operation, { saveAs = false, beforeWrite } = {}) {
    const view = this.view;

    if (!view.loaded || !filePath) return false;
    if (view.readOnly && !saveAs) {
      lumine.notifications.addWarning("This image is read-only");
      return false;
    }
    view.editor.terminatePendingState();
    const document = view.editor.document;
    const originalPath = document.getPath();
    const originalFile = document.file;
    const currentBinding = () => !document.destroyed && document.file === originalFile;
    if (saveAs) document.assertSaveDestination(filePath);
    let releaseDestination;
    document.setSaving(true);
    try {
      const prepareWrite = () => {
        if (!currentBinding()) return false;
        if (saveAs) releaseDestination = document.reserveSaveDestination(filePath);
        return beforeWrite ? beforeWrite() : true;
      };
      const result = await fileOps.saveImage(
        view.refs.image,
        filePath,
        operation,
        prepareWrite,
        view.displayedPng(),
      );
      if (!result) return false;
      if (!currentBinding()) return true;
      const { stats } = result;
      document.historyManager.reset();
      document.lastSelfWrite = stats
        ? { path: filePath, mtimeMs: stats.mtimeMs, size: stats.size }
        : null;
      if (!view._destroyed && view.editor.document === document) {
        view.loader.noteShownFile(filePath, stats);
        if (originalPath !== filePath) view.loader._skipNextReload = true;
      }
      if (originalPath !== filePath) document.setPath(filePath);
      document.didSave();
      return true;
    } finally {
      releaseDestination?.();
      document.setSaving(false);
    }
  }

  copyPathToClipboard() {
    this.copyFilePathToClipboard({
      getPath: (filePath) => filePath,
    });
  }

  copyProjectPathToClipboard() {
    this.copyFilePathToClipboard({
      getPath: (filePath) => {
        const [_projectPath, relativePath] = lumine.project.relativizePath(filePath);
        return relativePath || filePath;
      },
    });
  }

  copyFilePathToClipboard({ getPath }) {
    const filePath = this.view.editor.getPath();
    if (!filePath) {
      lumine.notifications.addError("No file path available");
      return;
    }

    const text = getPath(filePath);
    lumine.clipboard.write(text);
  }
};
