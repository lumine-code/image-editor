const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("image editor Save As", () => {
  let item, view, window, directory, original, destination, alias, releaseEncode;

  beforeEach(async () => {
    item = directory = alias = releaseEncode = null;
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    spyOn(HTMLCanvasElement.prototype, "toBlob").and.callFake(function (callback, ...args) {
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

  it("indexes both splits by the new path before publishing the first Save As notification", async () => {
    expect(await item.saveAs(original)).toBe(true);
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
      expect(await item.saveAs(destination)).toBe(true);
      expect(bindings.length).toBe(2);
      for (const { previous, next } of bindings) {
        expect(previous).toEqual([]);
        expect(next).toEqual([item, copy]);
      }
    } finally {
      changes.dispose();
      copy.destroy();
    }
  });

  it("rejects a stale Save As when the document moves away and back during encoding", async () => {
    expect(await item.saveAs(original)).toBe(true);
    const encoding = holdEncode(6, 4);
    const saving = item.saveAs(destination);
    await encoding;
    const previous = item.getPaneItemRevision();
    item.setPath(destination);
    item.setPath(original);
    releaseEncode();
    expect(await saving).toBe(false);
    expect(item.getPaneItemRevision()).toBeGreaterThan(previous);
    expect(item.getPath()).toBe(original);
    expect(fs.existsSync(destination)).toBe(false);
    expect(lumine.workspace.getPaneItemForURI(destination)).toBeUndefined();
    expect(lumine.workspace.getPaneItemForURI(original)).toBe(item);
  });

  it("rejects a Save As selection after relocation back to the original path", async () => {
    expect(await item.saveAs(original)).toBe(true);
    const dialog = Promise.withResolvers();
    const choose = spyOn(window, "showSaveDialog").and.returnValue(dialog.promise);
    const pane = lumine.workspace.paneForItem(item);
    const save = spyOn(item, "saveAs").and.callThrough();
    const saving = pane.saveItemAs(item);
    expect(choose).toHaveBeenCalledTimes(1);
    item.setPath(destination);
    item.setPath(original);
    dialog.resolve({ canceled: false, filePath: destination });
    await saving;
    expect(save).not.toHaveBeenCalled();
    expect(fs.existsSync(destination)).toBe(false);
    expect(item.getPath()).toBe(original);
  });

  it("keeps an open dirty destination in another window when Save As chooses its path or alias", async () => {
    expect(await item.saveAs(original)).toBe(true);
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
    expect(opened.getFileState()).toBe("modified");
    const destinationRevision = opened.document.pixelRevision;
    const destinationPixels = opened.document.pixelBlob;

    expect(() => item.setPath(destination)).toThrowError(/owns the save destination/);
    expect(item.document.constructor.find(original)).toBe(item.document);
    expect(item.document.constructor.find(destination)).toBe(opened.document);

    const linkPath = path.join(directory, "alias");
    await fs.promises.symlink(
      directory,
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    alias = linkPath;
    const dialog = spyOn(window, "showSaveDialog");
    const finished = jasmine.createSpy("Save As completion");
    for (const filePath of [destination, path.join(alias, path.basename(destination))]) {
      dialog.and.resolveTo({ filePath });
      await sourcePane.saveItemAs(item, finished);
      expect(finished.calls.mostRecent().args[0]?.code).toBe("IMAGE_DESTINATION_IN_USE");
    }

    expect(item.getPath()).toBe(original);
    expect(opened.getPath()).toBe(destination);
    expect(opened.getFileState()).toBe("modified");
    expect(opened.document.pixelRevision).toBe(destinationRevision);
    expect(opened.document.pixelBlob).toBe(destinationPixels);
    expect(opened.view.refs.image.naturalHeight).toBe(3);
    expect(item.document.constructor.find(destination)).toBe(opened.document);
    expect(Buffer.compare(await fs.promises.readFile(destination), disk)).toBe(0);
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
      await expectAsync(saving).toBeRejectedWith(
        jasmine.objectContaining({ code: "IMAGE_DESTINATION_IN_USE" }),
      );
      expect(item.getPath()).toBeNull();
      expect(item.document.constructor.find(destination)).toBe(opened.document);
      expect(Buffer.compare(await fs.promises.readFile(destination), disk)).toBe(0);
    } finally {
      opened.destroy();
    }
  });

  it("shares the saved document with an open requested during the committed write", async () => {
    await writeDestination();
    const auxiliary = await lumine.workspace.openEditorWindow({ show: false });
    const write = fs.promises.writeFile.bind(fs.promises);
    const release = Promise.withResolvers();
    let writing = false;
    spyOn(fs.promises, "writeFile").and.callFake(async (target, ...args) => {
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
      const waiting = spyOn(item.document.constructor, "waitForSaveDestination").and.callThrough();
      opener = lumine.workspace.open(destination, {
        pane: auxiliary.getEditorContainer().getActivePane(),
        opener: "image-editor",
      });
      await conditionPromise(
        () => waiting.calls.any(),
        "destination opener reaches the write reservation",
        2000,
      );
      expect(item.document.constructor.find(destination)).toBeUndefined();
    } finally {
      release.resolve();
    }
    const [saved, opened] = await Promise.all([saving, opener]);
    expect(saved).toBe(true);
    expect(opened.document).toBe(item.document);
    await conditionPromise(
      () => opened.view.loaded && opened.view.refs.image.complete,
      "shared view loads its first pixels after Save As",
      2500,
    );
    expect(await opened.saveAs(destination)).toBe(true);
    expect(item.getPath()).toBe(destination);
  });

  it("uses one core dialog and saves the pending crop to the chosen path", async () => {
    const selection = Promise.withResolvers();
    const showDialog = spyOn(window, "showSaveDialog").and.returnValue(selection.promise);
    const saving = lumine.commands.dispatch(view.element, "core:save-as");
    expect(showDialog).toHaveBeenCalledTimes(1);
    const [options] = showDialog.calls.mostRecent().args;
    expect(options.defaultPath).toBe("untitled.png");
    expect(Array.from(options.filters, ({ extensions }) => Array.from(extensions))).toEqual([
      ["png"],
      ["jpg", "jpeg"],
      ["*"],
    ]);

    selectCrop();
    const encoding = holdEncode(6, 3);
    const cropping = lumine.commands.dispatch(view.element, "image-editor:crop-to-selection");
    await encoding;

    selection.resolve({ canceled: false, filePath: destination });
    await conditionPromise(() => item.document.operationQueue.waiting.length === 1);
    expect(fs.existsSync(destination)).toBe(false);
    releaseEncode();
    await Promise.all([cropping, saving]);

    expect(showDialog).toHaveBeenCalledTimes(1);
    expect(item.getPath()).toBe(destination);
    const written = await fs.promises.readFile(destination);
    expect(written.readUInt32BE(16)).toBe(6);
    expect(written.readUInt32BE(20)).toBe(3);
    expect(item.getFileState()).toBe("unmodified");
  });

  it("writes the original through Save before writing an accepted Save As path", async () => {
    expect(await item.saveAs(original)).toBe(true);
    const showDialog = spyOn(window, "showSaveDialog").and.resolveTo({
      canceled: false,
      filePath: destination,
    });
    const writeFile = spyOn(fs.promises, "writeFile").and.callThrough();
    selectCrop();
    const encoding = holdEncode(6, 3);
    const cropping = lumine.commands.dispatch(view.element, "image-editor:crop-to-selection");
    await encoding;

    const saving = lumine.commands.dispatch(view.element, "core:save");
    const savingAs = lumine.commands.dispatch(view.element, "core:save-as");
    await conditionPromise(() => item.document.operationQueue.waiting.length === 2);
    expect(fs.existsSync(destination)).toBe(false);

    releaseEncode();
    await Promise.all([cropping, saving, savingAs]);

    expect(showDialog).toHaveBeenCalledTimes(1);
    expect(showDialog.calls.mostRecent().args[0].defaultPath).toBe(original);
    const writtenPaths = writeFile.calls
      .allArgs()
      .map(([target]) => target)
      .filter((target) => target === original || target === destination);
    expect(writtenPaths).toEqual([original, destination]);
    expect((await fs.promises.readFile(original)).readUInt32BE(20)).toBe(3);
    expect((await fs.promises.readFile(destination)).readUInt32BE(20)).toBe(3);
    expect(item.getPath()).toBe(destination);
  });

  it("discards a canceled core dialog before queuing any write", async () => {
    const showDialog = spyOn(window, "showSaveDialog").and.resolveTo({ canceled: true });
    const saveAs = spyOn(item, "saveAs").and.callThrough();

    await lumine.commands.dispatch(view.element, "core:save-as");

    expect(showDialog).toHaveBeenCalledTimes(1);
    expect(saveAs).not.toHaveBeenCalled();
    expect(item.getPath()).toBeNull();
    expect(item.document.operationQueue.running).toBeNull();
  });

  it("reports cancellation to the pane callback after the path has been chosen", async () => {
    const showDialog = spyOn(window, "showSaveDialog").and.resolveTo({
      canceled: false,
      filePath: destination,
    });
    const pane = lumine.workspace.paneForItem(item);
    const finish = jasmine.createSpy("save callback");
    const encoding = holdEncode(6, 4);
    const saving = pane.saveItemAs(item, finish);
    await encoding;

    item.document.operationQueue.cancel();
    releaseEncode();
    await saving;

    expect(showDialog).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish.calls.mostRecent().args[0]?.name).toBe("SaveCancelledError");
    expect(fs.existsSync(destination)).toBe(false);
    expect(item.getPath()).toBeNull();
  });

  it("reports the real file-write error to the pane callback", async () => {
    const showDialog = spyOn(window, "showSaveDialog").and.resolveTo({
      canceled: false,
      filePath: path.join(directory, "absent", "chosen.png"),
    });
    const pane = lumine.workspace.paneForItem(item);
    const finish = jasmine.createSpy("save callback");

    await pane.saveItemAs(item, finish);

    expect(showDialog).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish.calls.mostRecent().args[0]?.code).toBe("ENOENT");
    expect(item.getPath()).toBeNull();
  });
});
