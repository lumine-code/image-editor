const path = require("path");
const { randomUUID } = require("node:crypto");
const { encodeBlob, decodeDataUrl } = require("./snapshot");
const fs = require("fs");
const { Emitter, CompositeDisposable, watchFile } = require("lumine");
const HistoryManager = require("./history");
const OperationQueue = require("./operation-queue");

const documents = new Map();
const documentsById = new Map();
const saveDestinations = new Set();
let serializedDocuments = new Map();
const keyFor = (filePath) => {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

function resolveSavePath(filePath) {
  let current = path.resolve(filePath);
  const missing = [];
  const visited = new Set();
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
    if (visited.has(current)) {
      throw Object.assign(new Error(`Circular link at ${current}`), { code: "ELOOP" });
    }
    visited.add(current);
    try {
      const link = fs.readlinkSync(current);
      current = path.resolve(path.dirname(current), link);
      continue;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EINVAL"].includes(error.code)) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(filePath);
    missing.unshift(path.basename(current));
    current = parent;
  }
}

function destinationKeys(filePath) {
  const target = resolveSavePath(filePath);
  const keys = [keyFor(filePath), keyFor(target)];
  try {
    const stats = fs.statSync(target, { bigint: true });
    if (stats.ino !== 0n) keys.push(`inode:${stats.dev}:${stats.ino}`);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
  return keys;
}

function destinationError(filePath) {
  return Object.assign(
    new Error(`Another image document owns the save destination '${filePath}'.`),
    {
      code: "IMAGE_DESTINATION_IN_USE",
    },
  );
}

function reservedDestination(keys, owner) {
  for (const destination of saveDestinations) {
    if (destination.owner !== owner && keys.some((key) => destination.keys.includes(key)))
      return destination;
  }
}

class ImageDocument {
  #savingToDisk = false;
  #saveDialogPending = false;
  #backingDiskFingerprint;

  static find(filePath) {
    const document = filePath ? documents.get(keyFor(filePath)) : undefined;
    return document?.destroyed ? undefined : document;
  }

  static acquire(filePath) {
    return this.find(filePath) ?? new ImageDocument(filePath);
  }

  // Copies can exist before a pane adopts them. Take a snapshot of just the
  // presented views so callbacks may close or retarget them during a pass.
  static openEditors() {
    const editors = [];
    for (const document of documentsById.values()) {
      for (const editor of document.editors) {
        if (
          !editor.destroyed &&
          editor.document === document &&
          lumine.workspace.paneForItem(editor)
        )
          editors.push(editor);
      }
    }
    return editors;
  }

  static waitForSaveDestination(filePath) {
    if (saveDestinations.size === 0) return;
    return reservedDestination(destinationKeys(filePath))?.done;
  }

  static restoreState(state = {}) {
    serializedDocuments = new Map(Object.entries(state));
  }

  static restore(documentId, filePath) {
    const state = serializedDocuments.get(documentId);
    if (!state) {
      const live = documentsById.get(documentId);
      if (live && !live.destroyed) return live;
      return filePath ? this.acquire(filePath) : null;
    }
    if (!state.pixels && (!state.filePath || !fs.existsSync(state.filePath))) return null;
    const document = new ImageDocument(state.filePath, documentId);
    try {
      document._title = state.title;
      document._isTemporary = state.temporary;
      document._dataUrl = state.temporary ? state.pixels : null;
      if (state.history) document.historyManager.restoreSnapshot(state.history);
      document.pixelHistoryEntry = document.historyManager.getCurrentState();
      if (state.pixels) {
        // The current frame normally shares the display PNG. A compact undo
        // frame can have a different encoding, so compare the actual bytes.
        const current = state.history?.entries?.[document.historyManager.historyIndex];
        document.pixelBlob =
          current?.dataUrl === state.pixels
            ? document.pixelHistoryEntry.blob
            : decodeDataUrl(state.pixels);
        document.initialized = true;
        document.pixelRevision++;
      }
      document.setFileState(state.fileState);
      if (state.filePath && state.pixels && document.diskFingerprint() !== state.diskFingerprint)
        document.setFileState(document.diskFingerprint() === null ? "removed" : "conflicted");
      // Other panes now find the live document by ID. Drop the serialized
      // copies so a later close cannot resurrect the old session's edits.
      serializedDocuments.delete(documentId);
      return document;
    } catch (error) {
      document.destroy();
      throw error;
    }
  }

  get isSaving() {
    return this.#savingToDisk || this.#saveDialogPending;
  }

  get saveDialogPending() {
    return this.#saveDialogPending;
  }

  setSaving(value) {
    this.#savingToDisk = value;
    this.emitter.emit("did-change-saving", this.isSaving);
  }

  setSaveDialogPending(value) {
    this.#saveDialogPending = value;
    this.emitter.emit("did-change-saving", this.isSaving);
  }

  async whenNotSaving() {
    if (!this.isSaving || this.destroyed) return;
    await new Promise((resolve) => {
      const subscriptions = new CompositeDisposable();
      const check = () => {
        if (this.isSaving && !this.destroyed) return;
        subscriptions.dispose();
        resolve();
      };
      subscriptions.add(
        this.emitter.on("did-change-saving", check),
        this.emitter.on("did-destroy", check),
      );
      check();
    });
  }

  snapshotToken() {
    const history = this.historyManager;
    return [
      this.getPath(),
      this._title,
      this._isTemporary,
      this._dataUrl,
      this.fileState,
      this.observedDiskFingerprint,
      this.#backingDiskFingerprint,
      this.pixelRevision,
      this.operationQueue.running,
      this.isSaving,
      history.revision,
      history.historyIndex,
      history.savedEntry,
      history.baselineModified,
      history.needsInitialSave,
    ];
  }

  isSnapshotCurrent(token = this.preparedSnapshot?.token) {
    if (!token || this.destroyed) return false;
    return this.snapshotToken().every((value, index) => value === token[index]);
  }

  async prepareSnapshot(readPixels) {
    while (!this.destroyed) {
      await this.whenNotSaving();
      this.reconcileFile();
      await this.operationQueue.whenIdle();
      if (this.destroyed) return;
      if (this.isSaving || this.operationQueue.running) continue;
      if (this.isSnapshotCurrent()) return;
      const history = this.historyManager;
      const pending = history.history.filter((entry) => !entry.settled && !entry.released);
      if (pending.length) {
        await Promise.all(pending.map((entry) => entry.ready));
        continue;
      }
      const token = this.snapshotToken();
      const needsPixels =
        this._isTemporary || this.fileState !== "unmodified" || history.length > 0;
      let pixels = null;
      if (needsPixels) {
        const current = history.getCurrentState();
        const blob =
          current && current !== this.pixelHistoryEntry
            ? await history.blobFor(current)
            : this.pixelBlob;
        pixels = blob ? await encodeBlob(blob) : this._dataUrl;
        if (!pixels && this.pixelSource?.startsWith("data:")) pixels = this.pixelSource;
        if (!pixels) pixels = await encodeBlob(await readPixels?.());
        if (!pixels)
          throw new Error("The image pixels are unavailable for the workspace snapshot.");
      }
      const state = {
        filePath: this.getPath(),
        title: this._title,
        temporary: this._isTemporary,
        fileState: this.fileState,
        // A watcher can see a replacement before the debounced reload or
        // conflict check. The captured pixels still belong to the old file.
        diskFingerprint: this.#backingDiskFingerprint,
        pixels,
        history: history.length ? await history.snapshot() : null,
      };
      if (!this.isSnapshotCurrent(token)) continue;
      this.preparedSnapshot = { token, state };
      return;
    }
  }

  serializePrepared() {
    if (!this.isSnapshotCurrent()) {
      if (this.fileState === "unmodified" && this.historyManager.length === 0) {
        return {
          filePath: this.getPath(),
          fileState: this.fileState,
          temporary: false,
          title: this._title,
          pixels: null,
        };
      }
      const error = new Error("The image changed after its workspace snapshot was prepared.");
      error.code = "STATE_SNAPSHOT_CHANGED";
      throw error;
    }
    return this.preparedSnapshot.state;
  }

  constructor(filePath, id = randomUUID()) {
    this.id = id;
    documentsById.set(id, this);
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.fileSubscriptions = new CompositeDisposable();
    this.editors = new Set();
    this.destroyed = false;
    this.fileOperationDepth = 0;
    this.fileState = filePath ? "unmodified" : "modified";
    this.externalChangePending = false;
    this._isTemporary = !filePath;
    this._dataUrl = null;
    this._title = null;
    this.pixelBlob = null;
    this.pixelSource = null;
    this.pixelRevision = 0;
    this.initialized = false;
    let hadPendingChanges = false;
    this.operationQueue = new OperationQueue((queue) => {
      this.emitter.emit("did-change-operations");
      const { hasPendingChanges } = queue;
      if (hadPendingChanges !== hasPendingChanges) {
        hadPendingChanges = hasPendingChanges;
        lumine.commands.invalidateAvailability();
      }
    });
    this.lastSelfWrite = null;
    this.historyManager = new HistoryManager({
      onModifiedStateChange: (modified) => this.updateFileStateFromHistory(modified),
      onHistoryChange: () => {
        this.preparedSnapshot = null;
        this.emitter.emit("did-change-history");
      },
    });
    this.file = null;
    this.subscriptions.add(
      lumine.workspace.registerFileDocument({
        owner: this,
        getPath: () => this.getPath(),
        setPath: (nextPath) => this.setPath(nextPath),
        beginFileOperation: () => {
          this.fileOperationDepth++;
        },
        endFileOperation: () => {
          this.fileOperationDepth--;
          this.reconcileFile();
        },
      }),
    );
    try {
      if (filePath) this.installFile(filePath);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  get references() {
    return this.editors.size;
  }

  transform(request, signal) {
    signal.throwIfAborted();
    if (!this.transformWorker) {
      const TransformWorker = require("./transform-worker");
      this.transformWorker = new TransformWorker();
      this.subscriptions.add(this.transformWorker);
    }
    // A worker result is provisional until the PNG is decoded and committed.
    // Cancellation after a worker reply must not reuse those uncommitted pixels.
    const reuse =
      !!request.blob &&
      request.blob === this.pixelBlob &&
      this.transformRevision === this.pixelRevision;
    this.transformRevision = null;
    return this.transformWorker.run({ ...request, reuse }, signal);
  }

  retain(editor) {
    if (this.destroyed) throw new Error("Cannot retain a destroyed image document");
    this.editors.add(editor);
  }

  release(editor) {
    if (this.editors.delete(editor) && !this.editors.size) this.destroy();
  }

  getPath() {
    return this.file?.path || null;
  }

  assertSaveDestination(filePath) {
    const existing = ImageDocument.find(filePath);
    if (existing && existing !== this) throw destinationError(filePath);
    const keys = destinationKeys(filePath);
    if (reservedDestination(keys, this)) throw destinationError(filePath);
    for (const other of documentsById.values()) {
      const otherPath = other !== this && !other.destroyed && other.getPath();
      if (otherPath && destinationKeys(otherPath).some((key) => keys.includes(key)))
        throw destinationError(filePath);
    }
    return keys;
  }

  reserveSaveDestination(filePath) {
    const keys = this.assertSaveDestination(filePath);
    const { promise: done, resolve } = Promise.withResolvers();
    const destination = { keys, owner: this, done };
    saveDestinations.add(destination);
    return () => {
      saveDestinations.delete(destination);
      resolve();
    };
  }

  installFile(filePath) {
    if (saveDestinations.size && reservedDestination(destinationKeys(filePath), this))
      throw destinationError(filePath);
    const file = watchFile(filePath);
    this.fileSubscriptions.dispose();
    this.fileSubscriptions = new CompositeDisposable();
    this.file = file;
    documents.set(keyFor(filePath), this);
    this.observedDiskFingerprint = this.diskFingerprint();
    this.#backingDiskFingerprint = this.observedDiskFingerprint;
    const reconcile = (force = false) => {
      if (this.file === file) this.reconcileFile(force);
    };
    this.fileSubscriptions.add(
      file,
      file.onDidChange(() => reconcile(true)),
      file.onDidInvalidate(() => reconcile()),
      file.onDidError((error) => console.error("Unable to watch image", error)),
    );
    file.ready.then(
      () => reconcile(),
      () => {},
    );
  }

  diskFingerprint() {
    try {
      const stat = fs.statSync(this.getPath());
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  reconcileFile(force = false) {
    if (this.destroyed || this.fileOperationDepth || !this.file) return;
    const fingerprint = this.diskFingerprint();
    if (!force && fingerprint === this.observedDiskFingerprint) return;
    this.observedDiskFingerprint = fingerprint;
    const write = this.lastSelfWrite;
    if (write?.path === this.getPath() && fingerprint === `${write.mtimeMs}:${write.size}`) {
      this.didObserveUnchangedFile();
      return;
    }
    if (fingerprint === null) {
      this.#acceptDiskRevision();
      this.setFileState("removed");
      return;
    }
    this.noteExternalChange();
    this.emitter.emit("did-change");
  }

  setPath(filePath) {
    const oldURI = this.getPath();
    if (filePath === oldURI) return;
    const existing = ImageDocument.find(filePath);
    if (existing && existing !== this) throw destinationError(filePath);
    this.installFile(filePath);
    const file = this.file;
    const oldKey = oldURI && keyFor(oldURI);
    if (oldKey && oldKey !== keyFor(filePath) && documents.get(oldKey) === this)
      documents.delete(oldKey);
    this._title = null;
    this._isTemporary = false;
    this._dataUrl = null;
    if (this.lastSelfWrite) this.lastSelfWrite.path = filePath;
    // Keep every split in the workspace URI index before path listeners run.
    this.emitter.emit("did-change-uri", { oldURI, newURI: file.path });
    if (this.file !== file || this.destroyed) return;
    this.emitter.emit("did-change-path", file.path);
    if (this.file === file && !this.destroyed) this.emitter.emit("did-change-title");
  }

  setFileState(fileState) {
    if (fileState === this.fileState) return false;
    this.fileState = fileState;
    this.emitter.emit("did-change-file-state", fileState);
    return true;
  }

  noteExternalChange() {
    if (this.fileState === "removed" && !this.historyManager.isModified())
      this.setFileState("unmodified");
    this.externalChangePending = true;
  }

  confirmExternalChange() {
    if (this.historyManager.isModified() || this.fileState !== "unmodified")
      this.setFileState("conflicted");
  }

  updateFileStateFromHistory(modified) {
    if (this.fileState !== "conflicted" && this.fileState !== "removed")
      this.setFileState(modified || this._isTemporary ? "modified" : "unmodified");
  }

  didChangeHistoryModified(modified) {
    this.updateFileStateFromHistory(modified);
    this.emitter.emit("did-change-history");
  }

  #acceptDiskRevision(fingerprint = this.observedDiskFingerprint) {
    this.externalChangePending = false;
    this.#backingDiskFingerprint = fingerprint;
  }

  didReloadFromDisk() {
    this.#acceptDiskRevision();
    this.setFileState("unmodified");
  }

  didObserveUnchangedFile() {
    this.#acceptDiskRevision();
    if (this.fileState === "conflicted")
      this.setFileState(this.historyManager.isModified() ? "modified" : "unmodified");
  }

  didSave() {
    const write = this.lastSelfWrite;
    this.#acceptDiskRevision(write ? `${write.mtimeMs}:${write.size}` : undefined);
    this.setFileState("unmodified");
    this.emitter.emit("did-change-history");
  }

  publishPixels({
    blob = null,
    url = null,
    width,
    height,
    source,
    historyEntry = null,
    transformed = false,
  }) {
    if (this.destroyed) return;
    this.preparedSnapshot = null;
    if (Number.isFinite(width)) this.pixelWidth = width;
    if (Number.isFinite(height)) this.pixelHeight = height;
    this.pixelBlob = blob;
    this.pixelHistoryEntry = historyEntry;
    this.pixelSource = url;
    this.initialized = true;
    this.pixelRevision++;
    this.transformRevision = transformed ? this.pixelRevision : null;
    this.emitter.emit("did-change-pixels", {
      blob,
      url,
      width,
      height,
      source,
      revision: this.pixelRevision,
    });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emitter.emit("did-destroy");
    if (documentsById.get(this.id) === this) documentsById.delete(this.id);
    this.editors.clear();
    this.preparedSnapshot = null;
    this.operationQueue.dispose();
    const filePath = this.getPath();
    if (filePath && documents.get(keyFor(filePath)) === this) documents.delete(keyFor(filePath));
    this.subscriptions.dispose();
    this.fileSubscriptions.dispose();
    this.historyManager.dispose();
    this._dataUrl = null;
    this.pixelHistoryEntry = null;
    this.pixelBlob = null;
    this.pixelSource = null;
    this.transformWorker = null;
    this.emitter.dispose();
  }
}

module.exports = ImageDocument;
