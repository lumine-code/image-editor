const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("native image pixels and ownership", () => {
  let main, items, directory, pending, nativeEncode;
  const wait = async (predicate) => {
    const start = performance.now();
    while (!predicate()) {
      if (performance.now() - start > 5000) throw new Error("Owned image wait exceeded budget");
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  };
  function canvas(width = 5, height = 5, colour = "white") {
    const result = document.createElement("canvas");
    result.width = width;
    result.height = height;
    const context = result.getContext("2d");
    context.fillStyle = colour;
    context.fillRect(0, 0, width, height);
    return result;
  }
  function pixels(view) {
    if (!view?.refs.image.complete || !view.refs.image.naturalWidth) return null;
    const result = canvas(view.refs.image.naturalWidth, view.refs.image.naturalHeight);
    result.getContext("2d").drawImage(view.refs.image, 0, 0);
    return Array.from(result.getContext("2d").getImageData(0, 0, result.width, result.height).data);
  }
  async function open(source = canvas()) {
    const item = await main.openFromDataUrl(source.toDataURL(), "Owned pixels");
    items.push(item);
    await wait(() => item.view?.loaded && item.view.refs.image.complete);
    return item;
  }
  function holdEncodes(count = 1) {
    pending = [];
    nativeEncode = HTMLCanvasElement.prototype.toBlob;
    mocks.method(HTMLCanvasElement.prototype, "toBlob", function (callback, ...args) {
      if (pending.length < count) pending.push({ canvas: this, callback, args });
      else return nativeEncode.call(this, callback, ...args);
    });
  }
  function release(index) {
    const entry = pending[index];
    nativeEncode.call(entry.canvas, entry.callback, ...entry.args);
  }
  function holdWrite(file) {
    const writeFile = fs.promises.writeFile;
    let releaseWrite;
    mocks.method(fs.promises, "writeFile", async (target, ...args) => {
      if (target === file) await new Promise((resolve) => (releaseWrite = resolve));
      return writeFile(target, ...args);
    });
    return async () => {
      await wait(() => releaseWrite != null);
      return releaseWrite;
    };
  }
  let mocks;
  beforeEach(async (t) => {
    mocks = t.mock;

    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    window.attachToDOM(lumine.views.getView(lumine.workspace));
    await lumine.packages.deactivatePackage("image-editor");
    if (lumine.packages.getLoadedPackage("image-editor"))
      await lumine.packages.unloadPackage("image-editor");
    main = (await lumine.packages.activatePackage("image-editor")).mainModule;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "image-owned-audit-"));
    items = [];
    pending = null;
  });
  afterEach(async () => {
    const files = [];
    for (const item of items) {
      item.destroy();
      if (item.file) files.push(item.file);
      // The original late Save As defect creates a watcher after destruction.
      // Retire that exact scratch watcher before deleting the owned directory.
      item.fileSubscriptions.dispose();
    }
    await Promise.all(files.map((file) => file.closed));
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    lumine.config.unset("image-editor.autoSelectTolerance");
    const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(directory));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe owned image scratch");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("selects every pixel through the current command, including a one-pixel image", async () => {
    for (const [width, height] of [
      [5, 3],
      [1, 1],
    ]) {
      const item = await open(canvas(width, height));
      lumine.commands.dispatch(item.view.element, "image-editor:select-all");
      assert.deepEqual(item.view.getSelectionArea(), {
        hasSelection: true,
        left: 0,
        top: 0,
        width,
        height,
      });
    }
  });

  it("keeps inclusive detected pixels and respects explicit zero tolerance", async () => {
    for (const [size, colour] of [
      [2, "black"],
      [1, "black"],
      [2, "rgb(250,250,250)"],
    ]) {
      const source = canvas();
      source.getContext("2d").fillStyle = colour;
      source.getContext("2d").fillRect(1, 1, size, size);
      const item = await open(source);
      lumine.config.set("image-editor.autoSelectTolerance", 0);
      lumine.commands.dispatch(item.view.element, "image-editor:auto-select");
      assert.deepEqual(item.view.getSelectionArea(), {
        hasSelection: true,
        left: 1,
        top: 1,
        width: size,
        height: size,
      });
    }
  });

  it("distinguishes empty images, alpha-only edges and content spanning the full image", async () => {
    const { autoSelectContent } = require("../../lib/selection");
    const source = canvas(11, 9, "transparent");
    const ctx = source.getContext("2d");
    const empty = await open(source);
    assert.deepEqual(autoSelectContent(empty.view.refs.image, 0), {
      success: false,
      reason: "no-content",
    });
    ctx.fillStyle = "black";
    for (const [x, y] of [
      [5, 0],
      [5, 8],
      [2, 4],
      [9, 6],
    ])
      ctx.fillRect(x, y, 1, 1);
    const marks = await open(source);
    assert.deepEqual(autoSelectContent(marks.view.refs.image, 63), {
      success: true,
      start: { x: 2, y: 0 },
      end: { x: 10, y: 9 },
      width: 8,
      height: 9,
    });
    assert.equal(autoSelectContent(marks.view.refs.image, 64).reason, "no-content");
    ctx.fillRect(0, 0, 1, 1);
    ctx.fillRect(10, 8, 1, 1);
    const full = await open(source);
    assert.equal(autoSelectContent(full.view.refs.image, 0).reason, "entire-image");
  });

  it("copies a temporary image through an actual Core split", async () => {
    const item = await open(canvas(3, 2, "red"));
    const { pane } = await lumine.workspace.copyPaneItem(item, { splitDirection: "right" });
    const copy = pane.getActiveItem();
    items.push(copy);
    assert.equal(copy.isTemporary(), true);
    assert.equal(copy.getTitle(), item.getTitle());
    assert.notEqual(copy.view, undefined);
    if (copy.view) {
      await wait(() => copy.view.loaded && copy.view.refs.image.complete);
      assert.deepEqual(pixels(copy.view), pixels(item.view));
    }
  });

  it("copies the unsaved native pixels of a disk image through a Core split", async () => {
    const file = path.join(directory, "saved.png");
    fs.writeFileSync(file, Buffer.from(canvas(2, 2, "red").toDataURL().split(",")[1], "base64"));
    const item = await lumine.workspace.open(file);
    items.push(item);
    await wait(() => item.view.loaded && item.view.refs.image.complete);
    const before = pixels(item.view).join();
    item.view.invertColors();
    await wait(() => pixels(item.view)?.join() !== before);
    const { pane } = await lumine.workspace.copyPaneItem(item, { splitDirection: "right" });
    const copy = pane.getActiveItem();
    items.push(copy);
    await wait(() => copy.view.loaded && copy.view.refs.image.complete);
    assert.deepEqual(pixels(copy.view), pixels(item.view));
    assert.equal(copy.getFileState(), "modified");
    const copied = pixels(copy.view).join();
    copy.view.invertColors();
    await wait(() => pixels(copy.view)?.join() !== copied);
    await copy.view.undo();
    await wait(() => pixels(copy.view)?.join() === copied);
    assert.equal(copy.getFileState(), "modified");
  });

  it("shares pixels and undo history while each copy owns its viewport and selection", async () => {
    const original = await open(canvas(3, 2, "red"));
    original.view.auto = false;
    original.view.zoom = 0.75;
    original.view.translateX = 19;
    original.view.selectAll();
    const { item: copy } = await lumine.workspace.copyPaneItem(original, {
      splitDirection: "right",
    });
    items.push(copy);
    await wait(() => copy.view.loaded && copy.view.refs.image.complete);
    assert.equal(copy.document, original.document);
    assert.equal(copy.view.historyManager, original.view.historyManager);
    assert.equal(copy.view.zoom, 0.75);
    assert.notEqual(copy.view.selectionStartImg, original.view.selectionStartImg);
    const before = pixels(original.view).join();
    copy.view.auto = false;
    copy.view.zoom = 0.5;
    copy.view.translateX = 31;
    copy.view.setSelectionVisibility(false);
    copy.view.invertColors();
    await wait(
      () =>
        pixels(copy.view)?.join() !== before &&
        pixels(original.view)?.join() === pixels(copy.view)?.join(),
    );
    assert.equal(original.view.zoom, 0.75);
    assert.equal(copy.view.zoom, 0.5);
    await original.view.undo();
    await wait(
      () => pixels(original.view)?.join() === before && pixels(copy.view)?.join() === before,
    );
    const document = copy.document;
    original.destroy();
    assert.equal(document.destroyed, false);
    assert.equal(document.historyManager.disposed, false);
    copy.view.invertColors();
    await wait(() => pixels(copy.view)?.join() !== before);
  });

  it("finishes an accepted pixel encode after its source view closes", async () => {
    const original = await open(canvas(3, 2, "red"));
    const { item: copy } = await lumine.workspace.copyPaneItem(original, {
      splitDirection: "right",
    });
    items.push(copy);
    await wait(() => copy.view.loaded && copy.view.refs.image.complete);
    const before = pixels(copy.view).join();
    holdEncodes(2);
    original.view.invertColors();
    await wait(() => pending.length === 2);
    original.destroy();
    release(0);
    release(1);
    await wait(() => pixels(copy.view)?.join() !== before);
    assert.equal(copy.view.historyManager.canUndo(), true);
    await copy.view.undo();
    await wait(() => pixels(copy.view)?.join() === before);
  });

  it("keeps the shared original document when one view navigates to another file", async () => {
    const file = path.join(directory, "original.png");
    const otherFile = path.join(directory, "next.png");
    fs.writeFileSync(file, Buffer.from(canvas(3, 2, "red").toDataURL().split(",")[1], "base64"));
    fs.writeFileSync(
      otherFile,
      Buffer.from(canvas(3, 2, "blue").toDataURL().split(",")[1], "base64"),
    );
    const original = await lumine.workspace.open(file);
    items.push(original);
    await wait(() => original.view.loaded && original.view.refs.image.complete);
    const { item: copy } = await lumine.workspace.copyPaneItem(original, {
      splitDirection: "right",
    });
    items.push(copy);
    await wait(() => copy.view.loaded && copy.view.refs.image.complete);
    assert.equal(copy.file, original.file);
    const oldDocument = copy.document;
    const before = pixels(copy.view).join();
    assert.equal(await original.view.loadImageFromNavigation(otherFile), true);
    await wait(() => pixels(original.view)?.join() !== before);
    assert.notEqual(original.document, oldDocument);
    assert.equal(copy.document, oldDocument);
    assert.equal(copy.getPath(), file);
    assert.equal(oldDocument.destroyed, false);
    assert.equal(pixels(copy.view).join(), before);
  });

  it("joins the destination image without discarding its unsaved pixels or history", async () => {
    const sourcePath = path.join(directory, "source.png");
    const destinationPath = path.join(directory, "destination.png");
    for (const [file, color] of [
      [sourcePath, "red"],
      [destinationPath, "blue"],
    ])
      fs.writeFileSync(file, Buffer.from(canvas(3, 2, color).toDataURL().split(",")[1], "base64"));

    const source = await lumine.workspace.open(sourcePath);
    const split = lumine.workspace.paneForItem(source).splitRight({ activate: false });
    const destination = await lumine.workspace.open(destinationPath, { pane: split });
    items.push(source, destination);
    await wait(() => pixels(source.view) && pixels(destination.view));
    const before = pixels(destination.view).join();
    await destination.view.invertColors();
    await wait(() => {
      const rendered = pixels(destination.view);
      return rendered && rendered.join() !== before && destination.document.pixelBlob;
    });
    const edited = pixels(destination.view);
    const entry = destination.document.historyManager.getCurrentState();
    const fileStates = [];
    const subscription = source.onDidChangeFileState((state) => fileStates.push(state));

    try {
      assert.equal(await source.view.loadImageFromNavigation(destinationPath), true);
      await wait(() => pixels(source.view)?.join() === edited.join());
      assert.ok(source.document === destination.document, "joined the edited document");
      assert.equal(source.view.displayedPixelRevision, destination.document.pixelRevision);
      assert.equal(destination.getFileState(), "modified");
      assert.equal(destination.document.historyManager.getCurrentState(), entry);
      assert.equal(destination.document.historyManager.canUndo(), true);
      assert.deepEqual(fileStates, ["modified"]);
    } finally {
      subscription.dispose();
    }
  });

  it("cancels a copy waiting for a compact history encode without adding a document owner", async () => {
    const original = await open(canvas(3, 2, "red"));
    original.view.historyManager.largeImagePixels = 1;
    holdEncodes(3);
    const editing = original.view.invertColors();
    await wait(() => pending.length === 2);
    release(0);
    release(1);
    await editing;
    await wait(() => pending.length === 3);
    const entry = original.document.historyManager.getCurrentState();
    assert.equal(entry.settled, false);
    const controller = new AbortController();
    const copying = original.copy({ signal: controller.signal });
    controller.abort();
    await assert.rejects(copying);
    assert.equal(original.document.references, 1);
    release(2);
    await entry.ready;
    assert.equal(entry.settled, true);
  });

  it("keeps a live dialog preview out of the shared committed pixels", async () => {
    const original = await open(canvas(3, 2, "red"));
    const { item: copy } = await lumine.workspace.copyPaneItem(original, {
      splitDirection: "right",
    });
    items.push(copy);
    await wait(() => copy.view.loaded && copy.view.refs.image.complete);
    const before = pixels(copy.view).join();
    original.view.commitCanvas(canvas(3, 2, "blue"), { recordHistory: false });
    await wait(() => pixels(original.view)?.join() !== before);
    assert.equal(pixels(copy.view).join(), before);
    assert.equal(copy.view.historyManager.length, 0);
  });

  it("applies a sibling edit after the accepted pixels have encoded and synchronized", async () => {
    const original = await open(canvas(3, 2, "red"));
    const { item: copy } = await lumine.workspace.copyPaneItem(original, {
      splitDirection: "right",
    });
    items.push(copy);
    await wait(() => copy.view.loaded && copy.view.refs.image.complete);
    const before = pixels(copy.view).join();
    holdEncodes(2);
    original.view.invertColors();
    copy.view.invertColors();
    await wait(() => pending.length === 2);
    assert.deepEqual(copy.document.operationQueue.waiting, ["Invert Colors"]);
    release(0);
    release(1);
    await wait(
      () =>
        copy.view.historyManager.length === 3 &&
        pixels(copy.view)?.join() === before &&
        pixels(original.view)?.join() === before,
    );
  });

  it("completes a shared save after the initiating view closes", async (t) => {
    const file = path.join(directory, "shared-save.png");
    fs.writeFileSync(file, Buffer.from(canvas(3, 2, "red").toDataURL().split(",")[1], "base64"));
    const original = await lumine.workspace.open(file);
    items.push(original);
    await wait(() => original.view.loaded && original.view.refs.image.complete);
    const { item: copy } = await lumine.workspace.copyPaneItem(original, {
      splitDirection: "right",
    });
    items.push(copy);
    await wait(() => copy.view.loaded && copy.view.refs.image.complete);
    const before = pixels(copy.view).join();
    copy.view.invertColors();
    await wait(
      () =>
        pixels(copy.view)?.join() !== before &&
        pixels(original.view)?.join() === pixels(copy.view)?.join(),
    );
    const png = copy.document.pixelBlob;
    const bytes = await png.arrayBuffer();
    const gate = Promise.withResolvers();
    const read = t.mock.method(png, "arrayBuffer", () => gate.promise);
    const saving = original.save();
    try {
      await wait(() => read.mock.callCount() === 1);
      assert.equal(copy.view.isSaving, true);
      original.destroy();
    } finally {
      gate.resolve(bytes);
    }
    assert.equal(await saving, true);
    assert.deepEqual(await fs.promises.readFile(file), Buffer.from(bytes));
    assert.equal(copy.document.destroyed, false);
    assert.equal(copy.getFileState(), "unmodified");
    assert.equal(copy.view.isSaving, false);
  });

  it("retargets every shared view when saving a temporary document as a file", async (t) => {
    const original = await open(canvas(3, 2, "red"));
    const { item: copy } = await lumine.workspace.copyPaneItem(original, {
      splitDirection: "right",
    });
    items.push(copy);
    await wait(() => copy.view.loaded && copy.view.refs.image.complete);
    const file = path.join(directory, "kept.png");
    t.mock.method(lumine.window, "showSaveDialog", async () => ({
      canceled: false,
      filePath: file,
    }));
    assert.equal(await copy.saveAs(), true);
    assert.equal(original.document, copy.document);
    assert.equal(original.getPath(), file);
    assert.equal(original.file, copy.file);
    assert.equal(original.isTemporary(), false);
    assert.equal(copy.getFileState(), "unmodified");
    assert.equal(fs.existsSync(file), true);
  });

  it("applies a queued edit only after the preceding save finishes writing", async () => {
    const file = path.join(directory, "saved.png");
    fs.writeFileSync(file, Buffer.from(canvas(2, 2, "red").toDataURL().split(",")[1], "base64"));
    const item = await lumine.workspace.open(file);
    items.push(item);
    await wait(() => item.view.loaded && item.view.refs.image.complete);
    const before = pixels(item.view).join();
    const waitForWrite = holdWrite(file);
    const saving = item.save();
    const editing = item.view.invertColors();
    const releaseWrite = await waitForWrite();
    assert.deepEqual(item.document.operationQueue.waiting, ["Invert Colors"]);
    assert.equal(pixels(item.view).join(), before);
    releaseWrite();
    assert.equal(await saving, true);
    await editing;
    assert.notEqual(pixels(item.view).join(), before);
    assert.equal(item.getFileState(), "modified");
    assert.equal(item.view.historyManager.canUndo(), true);
    const saved = await open(canvas());
    saved.view.refs.image.src = "data:image/png;base64," + fs.readFileSync(file).toString("base64");
    await saved.view.refs.image.decode();
    assert.equal(pixels(saved.view).join(), before);
    await item.view.undo();
    await wait(() => pixels(item.view)?.join() === before);
    assert.equal(item.getFileState(), "unmodified");
  });

  it("finishes a committed Save As write without recreating a destroyed editor watcher", async (t) => {
    const item = await open(canvas(2, 2, "red"));
    const file = path.join(directory, "accepted.png");
    t.mock.method(lumine.window, "showSaveDialog", async () => ({
      canceled: false,
      filePath: file,
    }));
    const waitForWrite = holdWrite(file);
    const saving = item.saveAs();
    const releaseWrite = await waitForWrite();
    item.destroy();
    releaseWrite();
    assert.equal(await saving, true);
    assert.equal(fs.existsSync(file), true);
    assert.equal(item.file, null);
    assert.equal(item.fileSubscriptions.disposed, true);
  });

  it("keeps the current Save As pixels captured after the dialog marked as saved", async (t) => {
    const item = await open(canvas(2, 2, "red"));
    let accept;
    const pendingResponse = new Promise((resolve) => (accept = resolve));
    t.mock.method(lumine.window, "showSaveDialog", () => pendingResponse);
    const file = path.join(directory, "latest-accepted.png");
    const saving = item.saveAs();
    const before = pixels(item.view).join();
    holdEncodes(2);
    item.view.invertColors();
    await wait(() => pending.length === 2);
    accept({ canceled: false, filePath: file });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(fs.existsSync(file), false);
    assert.equal(item.view.isSaving, true);
    release(0);
    release(1);
    assert.equal(await saving, true);
    const acceptedPixels = pixels(item.view).join();
    assert.notEqual(acceptedPixels, before);
    assert.equal(item.getFileState(), "unmodified");
    assert.equal(item.view.isModified(), false);
    assert.equal(item.getPath(), file);
    const saved = document.createElement("img");
    saved.src = "data:image/png;base64," + fs.readFileSync(file).toString("base64");
    await saved.decode();
    assert.equal(pixels({ refs: { image: saved } }).join(), acceptedPixels);
  });

  it("encodes and displays direct same-document edits in request order", async () => {
    const item = await open();
    await item.view.commitCanvas(canvas(2, 2, "white"));
    holdEncodes(2);
    const first = item.view.commitCanvas(canvas(2, 2, "red"));
    const second = item.view.commitCanvas(canvas(2, 2, "blue"));
    await wait(() => pending.length >= 1);
    assert.equal(pending.length, 1);
    assert.equal(item.document.operationQueue.waiting.length, 1);
    release(0);
    await first;
    assert.deepEqual(pixels(item.view).slice(0, 4), [255, 0, 0, 255]);
    await wait(() => pending.length === 2);
    release(1);
    await second;
    assert.deepEqual(pixels(item.view).slice(0, 4), [0, 0, 255, 255]);
  });

  it("undoes the preceding edit after its native encode completes", async () => {
    const item = await open();
    await item.view.commitCanvas(canvas(2, 2, "red"));
    const previous = pixels(item.view);
    const previousEntry = item.view.historyManager.getCurrentState();
    holdEncodes();
    const editing = item.view.commitCanvas(canvas(2, 2, "blue"));
    const undoing = item.view.undo();
    await wait(() => pending.length === 1);
    assert.equal(item.document.operationQueue.waiting.length, 1);
    assert.equal(item.view.historyManager.getCurrentState(), previousEntry);
    assert.deepEqual(pixels(item.view), previous);
    release(0);
    await editing;
    await undoing;
    assert.deepEqual(pixels(item.view), previous);
    assert.equal(item.view.historyManager.getCurrentState(), previousEntry);
    assert.equal(item.view.historyManager.canRedo(), true);
    await item.view.redo();
    assert.deepEqual(pixels(item.view).slice(0, 4), [0, 0, 255, 255]);
  });

  it("releases the completed save flag after a live owned file-path replacement", async () => {
    const first = path.join(directory, "first.png");
    const next = path.join(directory, "next.png");
    for (const [file, colour] of [
      [first, "red"],
      [next, "blue"],
    ])
      fs.writeFileSync(file, Buffer.from(canvas(2, 2, colour).toDataURL().split(",")[1], "base64"));
    const item = await lumine.workspace.open(first);
    items.push(item);
    await wait(() => item.view.loaded && item.view.refs.image.complete);
    const waitForWrite = holdWrite(first);
    const saving = item.save();
    const releaseWrite = await waitForWrite();
    item.load(next);
    releaseWrite();
    assert.equal(await saving, true);
    assert.equal(item.getPath(), next);
    assert.equal(item.view.isSaving, false);
    if (!item.view.isSaving) {
      await item.view.updateImageURI({ force: true });
      await wait(() => item.view.refs.image.complete && pixels(item.view)?.[2] === 255);
      assert.equal(await item.save(), true);
    }
  });
});
