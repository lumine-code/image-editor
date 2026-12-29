const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("image editor Save As", () => {
  let item, view, window, directory, original, destination, alias, releaseEncode;

  let mocks;
  beforeEach(async (t) => {
    mocks = t.mock;
    item = directory = alias = releaseEncode = null;

    globalThis.attachToDOM(lumine.workspace.getElement());
    const { mainModule } = await lumine.packages.activatePackage("image-editor");
    const canvas = document.createElement("canvas");
    canvas.width = 6;
    canvas.height = 4;
    item = await mainModule.openFromDataUrl(canvas.toDataURL(), "Save As sample");
    view = item.view;
    await conditionPromise(() => view.loaded && view.refs.image.complete);
    window = lumine.workspace.getWindowForElement(view.element);
    directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "image-save-as-"));
    original = path.join(directory, "original.png");
    destination = path.join(directory, "chosen.png");
  });

  afterEach(async () => {
    const file = item?.file;
    item?.destroy();
    releaseEncode?.();
    await lumine.workspace.discardEditorWindows();
    await file?.closed;
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    if (directory) {
      if (alias) await fs.promises.unlink(alias);
      await fs.promises.rm(original, { force: true });
      await fs.promises.rm(destination, { force: true });
      await fs.promises.rmdir(directory);
    }
  });

  function selectCrop() {
    view.selectionStartImg = { x: 0, y: 0 };
    view.selectionEndImg = { x: 6, y: 3 };
    view.setSelectionVisibility(true);
    view.updateSelectionBox();
  }

  function holdEncode(width, height) {
    const encoding = Promise.withResolvers();
    const encode = HTMLCanvasElement.prototype.toBlob;
    let intercepted = false;
    mocks.method(HTMLCanvasElement.prototype, "toBlob", function (callback, ...args) {
      if (intercepted || this.width !== width || this.height !== height)
        return encode.call(this, callback, ...args);
      intercepted = true;
      releaseEncode = () => {
        releaseEncode = null;
        encode.call(this, callback, ...args);
      };
      encoding.resolve();
    });
    return encoding.promise;
  }

  async function writeDestination() {
    const canvas = document.createElement("canvas");
    canvas.width = 7;
    canvas.height = 5;
    canvas.getContext("2d").fillRect(0, 0, canvas.width, canvas.height);
    const disk = Buffer.from(canvas.toDataURL().split(",")[1], "base64");
    await fs.promises.writeFile(destination, disk);
    return disk;
  }

  it("writes the displayed edit's exact PNG bytes without another encode", async (t) => {
    selectCrop();
    await view.cropToSelection();
    const bytes = Buffer.from(await item.document.pixelBlob.arrayBuffer());
    const encode = t.mock.method(HTMLCanvasElement.prototype, "toBlob");
    assert.equal(await item.saveAs(destination), true);
    assert.equal(encode.mock.callCount(), 0);
    assert.deepEqual(await fs.promises.readFile(destination), bytes);
    assert.equal(item.getFileState(), "unmodified");
    const saved = item.document.pixelBlob;
    await view.flipHorizontal();
    assert.equal(encode.mock.callCount(), 1, "encode only the new pixels");
    assert.ok(
      view.historyManager.history[0].blob === saved,
      "preserve the saved lossless baseline",
    );
    await view.undo();
    assert.equal(item.getFileState(), "unmodified");
    assert.deepEqual(Buffer.from(await item.document.pixelBlob.arrayBuffer()), bytes);
  });

  it("cancels a pending PNG read before reserving or overwriting the destination", async (t) => {
    const originalBytes = await writeDestination();
    selectCrop();
    await view.cropToSelection();
    const doc = item.document;
    const bytes = await doc.pixelBlob.arrayBuffer();
    const gate = Promise.withResolvers();
    const read = t.mock.method(doc.pixelBlob, "arrayBuffer", () => gate.promise);
    const reserve = t.mock.method(doc, "reserveSaveDestination");
    const encode = t.mock.method(HTMLCanvasElement.prototype, "toBlob");
    const saving = item.saveAs(destination);
    try {
      await conditionPromise(() => read.mock.callCount() > 0, "Save As reads committed PNG");
      assert.equal(doc.operationQueue.cancel(), true);
    } finally {
      gate.resolve(bytes);
    }
    assert.equal(await saving, false);
    assert.equal(encode.mock.callCount(), 0);
    assert.equal(reserve.mock.callCount(), 0);
    assert.deepEqual(await fs.promises.readFile(destination), originalBytes);
    assert.equal(item.getPath(), null);
    assert.equal(item.getFileState(), "modified");
    assert.equal(doc.isSaving, false);
  });

  it("encodes JPEG from displayed pixels even when a reusable PNG exists", async (t) => {
    selectCrop();
    await view.cropToSelection();
    assert.equal(item.document.pixelBlob.type, "image/png");
    destination = path.join(directory, "chosen.JPEG");
    const encode = t.mock.method(HTMLCanvasElement.prototype, "toBlob");
    assert.equal(await item.saveAs(destination), true);
    assert.equal(encode.mock.callCount(), 1);
    assert.equal(encode.mock.calls[0].arguments[1], "image/jpeg");
    assert.equal(encode.mock.calls[0].this.width, 0);
    const bytes = await fs.promises.readFile(destination);
    assert.equal(bytes.readUInt16BE(0), 0xffd8);
  });

  it("indexes both splits by the new path before publishing the first Save As notification", async () => {
    assert.equal(await item.saveAs(original), true);
    const workspace = lumine.workspace;
    const { item: copy } = await workspace.copyPaneItem(item, { splitDirection: "right" });
    const bindings = [];
    const changes = workspace.onDidChangePaneItemURI(({ item: changed }) => {
      if (changed !== item && changed !== copy) return;
      bindings.push({
        previous: workspace.getPaneItemsForURI(original),
        next: workspace.getPaneItemsForURI(destination),
      });
    });
    try {
      assert.equal(await item.saveAs(destination), true);
      assert.equal(bindings.length, 2);
      for (const { previous, next } of bindings) {
        assert.deepEqual(previous, []);
        assert.deepEqual(next, [item, copy]);
      }
    } finally {
      changes.dispose();
      copy.destroy();
    }
  });

  it("rejects a stale Save As when the document moves away and back during encoding", async () => {
    assert.equal(await item.saveAs(original), true);
    const encoding = holdEncode(6, 4);
    const saving = item.saveAs(destination);
    await encoding;
    const previous = item.getPaneItemRevision();
    item.setPath(destination);
    item.setPath(original);
    releaseEncode();
    assert.equal(await saving, false);
    assert.ok(item.getPaneItemRevision() > previous);
    assert.equal(item.getPath(), original);
    assert.equal(fs.existsSync(destination), false);
    assert.equal(lumine.workspace.getPaneItemForURI(destination), undefined);
    assert.equal(lumine.workspace.getPaneItemForURI(original), item);
  });

  it("rejects a Save As selection after relocation back to the original path", async (t) => {
    assert.equal(await item.saveAs(original), true);
    const dialog = Promise.withResolvers();
    const choose = t.mock.method(window, "showSaveDialog", () => dialog.promise);
    const pane = lumine.workspace.paneForItem(item);
    const save = t.mock.method(item, "saveAs");
    const saving = pane.saveItemAs(item);
    assert.equal(choose.mock.callCount(), 1);
    item.setPath(destination);
    item.setPath(original);
    dialog.resolve({ canceled: false, filePath: destination });
    await saving;
    assert.equal(save.mock.callCount(), 0);
    assert.equal(fs.existsSync(destination), false);
    assert.equal(item.getPath(), original);
  });

  it("keeps an open dirty destination in another window when Save As chooses its path or alias", async (t) => {
    assert.equal(await item.saveAs(original), true);
    const workspace = lumine.workspace;
    const sourcePane = workspace.paneForItem(item);
    const disk = await writeDestination();

    const auxiliary = await workspace.openEditorWindow({ show: false });
    const destinationPane = auxiliary.getEditorContainer().getActivePane();
    const opened = await workspace.open(destination, {
      pane: destinationPane,
      opener: "image-editor",
    });
    const destinationView = opened.view;
    await conditionPromise(() => destinationView.loaded && destinationView.refs.image.complete);
    destinationView.selectionStartImg = { x: 0, y: 0 };
    destinationView.selectionEndImg = { x: 7, y: 3 };
    destinationView.setSelectionVisibility(true);
    destinationView.updateSelectionBox();
    await destinationView.cropToSelection();
    assert.equal(opened.getFileState(), "modified");
    const destinationRevision = opened.document.pixelRevision;
    const destinationPixels = opened.document.pixelBlob;

    assert.throws(() => item.setPath(destination), /owns the save destination/);
    assert.equal(item.document.constructor.find(original), item.document);
    assert.equal(item.document.constructor.find(destination), opened.document);

    const linkPath = path.join(directory, "alias");
    await fs.promises.symlink(
      directory,
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    alias = linkPath;
    const dialog = t.mock.method(window, "showSaveDialog", () => {});
    const finished = t.mock.fn();
    for (const filePath of [destination, path.join(alias, path.basename(destination))]) {
      dialog.mock.mockImplementation(async () => ({ filePath }));
      await sourcePane.saveItemAs(item, finished);
      assert.equal(finished.mock.calls.at(-1).arguments[0]?.code, "IMAGE_DESTINATION_IN_USE");
    }

    assert.equal(item.getPath(), original);
    assert.equal(opened.getPath(), destination);
    assert.equal(opened.getFileState(), "modified");
    assert.equal(opened.document.pixelRevision, destinationRevision);
    assert.equal(opened.document.pixelBlob, destinationPixels);
    assert.equal(opened.view.refs.image.naturalHeight, 3);
    assert.equal(item.document.constructor.find(destination), opened.document);
    assert.equal(Buffer.compare(await fs.promises.readFile(destination), disk), 0);
  });

  it("rechecks the destination when it opens while the source pixels are encoding", async () => {
    const disk = await writeDestination();
    const encoding = holdEncode(6, 4);
    const saving = item.saveAs(destination);
    await encoding;
    const pane = lumine.workspace.paneForItem(item);
    const opened = await lumine.workspace.open(destination, {
      pane: pane.splitRight(),
      opener: "image-editor",
    });
    releaseEncode();

    try {
      await assert.rejects(saving, { code: "IMAGE_DESTINATION_IN_USE" });
      assert.equal(item.getPath(), null);
      assert.equal(item.document.constructor.find(destination), opened.document);
      assert.equal(Buffer.compare(await fs.promises.readFile(destination), disk), 0);
    } finally {
      opened.destroy();
    }
  });

  it("shares the saved document with an open requested during the committed write", async (t) => {
    await writeDestination();
    const auxiliary = await lumine.workspace.openEditorWindow({ show: false });
    const write = fs.promises.writeFile.bind(fs.promises);
    const release = Promise.withResolvers();
    let writing = false;
    t.mock.method(fs.promises, "writeFile", async (target, ...args) => {
      if (target === destination) {
        writing = true;
        await release.promise;
      }
      return write(target, ...args);
    });

    const saving = item.saveAs(destination);
    let opener;
    try {
      await conditionPromise(() => writing, "Save As reaches the committed write", 2000);
      const waiting = t.mock.method(item.document.constructor, "waitForSaveDestination");
      opener = lumine.workspace.open(destination, {
        pane: auxiliary.getEditorContainer().getActivePane(),
        opener: "image-editor",
      });
      await conditionPromise(
        () => waiting.mock.callCount() > 0,
        "destination opener reaches the write reservation",
        2000,
      );
      assert.equal(item.document.constructor.find(destination), undefined);
    } finally {
      release.resolve();
    }
    const [saved, opened] = await Promise.all([saving, opener]);
    assert.equal(saved, true);
    assert.equal(opened.document, item.document);
    await conditionPromise(
      () => opened.view.loaded && opened.view.refs.image.complete,
      "shared view loads its first pixels after Save As",
      2500,
    );
    assert.equal(await opened.saveAs(destination), true);
    assert.equal(item.getPath(), destination);
  });

  it("uses one core dialog and saves the pending crop to the chosen path", async (t) => {
    const selection = Promise.withResolvers();
    const showDialog = t.mock.method(window, "showSaveDialog", () => selection.promise);
    const saving = lumine.commands.dispatch(view.element, "core:save-as");
    assert.equal(showDialog.mock.callCount(), 1);
    const [options] = showDialog.mock.calls.at(-1).arguments;
    assert.equal(options.defaultPath, "untitled.png");
    assert.deepEqual(
      Array.from(options.filters, ({ extensions }) => Array.from(extensions)),
      [["png"], ["jpg", "jpeg"], ["*"]],
    );

    selectCrop();
    const encoding = holdEncode(6, 3);
    const cropping = lumine.commands.dispatch(view.element, "image-editor:crop-to-selection");
    await encoding;

    selection.resolve({ canceled: false, filePath: destination });
    await conditionPromise(() => item.document.operationQueue.waiting.length === 1);
    assert.equal(fs.existsSync(destination), false);
    releaseEncode();
    await Promise.all([cropping, saving]);

    assert.equal(showDialog.mock.callCount(), 1);
    assert.equal(item.getPath(), destination);
    const written = await fs.promises.readFile(destination);
    assert.equal(written.readUInt32BE(16), 6);
    assert.equal(written.readUInt32BE(20), 3);
    assert.equal(item.getFileState(), "unmodified");
  });

  it("writes the original through Save before writing an accepted Save As path", async (t) => {
    assert.equal(await item.saveAs(original), true);
    const showDialog = t.mock.method(window, "showSaveDialog", async () => ({
      canceled: false,
      filePath: destination,
    }));
    const writeFile = t.mock.method(fs.promises, "writeFile");
    selectCrop();
    const encoding = holdEncode(6, 3);
    const cropping = lumine.commands.dispatch(view.element, "image-editor:crop-to-selection");
    await encoding;

    const saving = lumine.commands.dispatch(view.element, "core:save");
    const savingAs = lumine.commands.dispatch(view.element, "core:save-as");
    await conditionPromise(() => item.document.operationQueue.waiting.length === 2);
    assert.equal(fs.existsSync(destination), false);

    releaseEncode();
    await Promise.all([cropping, saving, savingAs]);

    assert.equal(showDialog.mock.callCount(), 1);
    assert.equal(showDialog.mock.calls.at(-1).arguments[0].defaultPath, original);
    const writtenPaths = globalThis
      .callArgs(writeFile)
      .map(([target]) => target)
      .filter((target) => target === original || target === destination);
    assert.deepEqual(writtenPaths, [original, destination]);
    assert.equal((await fs.promises.readFile(original)).readUInt32BE(20), 3);
    assert.equal((await fs.promises.readFile(destination)).readUInt32BE(20), 3);
    assert.equal(item.getPath(), destination);
  });

  it("discards a canceled core dialog before queuing any write", async (t) => {
    const showDialog = t.mock.method(window, "showSaveDialog", async () => ({ canceled: true }));
    const saveAs = t.mock.method(item, "saveAs");

    await lumine.commands.dispatch(view.element, "core:save-as");

    assert.equal(showDialog.mock.callCount(), 1);
    assert.equal(saveAs.mock.callCount(), 0);
    assert.equal(item.getPath(), null);
    assert.equal(item.document.operationQueue.running, null);
  });

  it("reports cancellation to the pane callback after the path has been chosen", async (t) => {
    const showDialog = t.mock.method(window, "showSaveDialog", async () => ({
      canceled: false,
      filePath: destination,
    }));
    const pane = lumine.workspace.paneForItem(item);
    const finish = t.mock.fn();
    const encoding = holdEncode(6, 4);
    const saving = pane.saveItemAs(item, finish);
    await encoding;

    item.document.operationQueue.cancel();
    releaseEncode();
    await saving;

    assert.equal(showDialog.mock.callCount(), 1);
    assert.equal(finish.mock.callCount(), 1);
    assert.equal(finish.mock.calls.at(-1).arguments[0]?.name, "SaveCancelledError");
    assert.equal(fs.existsSync(destination), false);
    assert.equal(item.getPath(), null);
  });

  it("reports the real file-write error to the pane callback", async (t) => {
    const showDialog = t.mock.method(window, "showSaveDialog", async () => ({
      canceled: false,
      filePath: path.join(directory, "absent", "chosen.png"),
    }));
    const pane = lumine.workspace.paneForItem(item);
    const finish = t.mock.fn();

    await pane.saveItemAs(item, finish);

    assert.equal(showDialog.mock.callCount(), 1);
    assert.equal(finish.mock.callCount(), 1);
    assert.equal(finish.mock.calls.at(-1).arguments[0]?.code, "ENOENT");
    assert.equal(item.getPath(), null);
  });
});
