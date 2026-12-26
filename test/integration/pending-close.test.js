const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("closing an image with an uncommitted edit", () => {
  const cropCommand = "image-editor:crop-to-selection";
  const width = 12;
  const sourceHeight = 10;
  const cropHeight = 6;
  let item, otherView, view, pane, directory, filePath, file, original, releaseEncode;

  let mocks;
  beforeEach(async (t) => {
    mocks = t.mock;

    window.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("core.promptOnCloseDirtyBuffer", true);
    await lumine.packages.activatePackage("image-editor");
    directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "image-pending-close-"));
    filePath = path.join(directory, "sample.png");
    original = png(width, sourceHeight);
    await fs.promises.writeFile(filePath, original);
    item = await lumine.workspace.open(filePath);
    file = item.file;
    view = item.view;
    pane = lumine.workspace.paneForItem(item);
    releaseEncode = null;
    await ready(view);
  });

  afterEach(async () => {
    otherView?.destroy();
    otherView = null;
    item?.destroy();
    item = null;
    releaseEncode?.();
    await file?.closed;
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    if (directory) {
      await fs.promises.rm(path.join(directory, "sample.png"), { force: true });
      await fs.promises.rmdir(directory);
    }
  });

  function png(imageWidth, imageHeight) {
    const canvas = document.createElement("canvas");
    canvas.width = imageWidth;
    canvas.height = imageHeight;
    canvas.getContext("2d").fillRect(0, 0, imageWidth, imageHeight);
    return Buffer.from(canvas.toDataURL().split(",")[1], "base64");
  }

  function ready(imageView) {
    return conditionPromise(
      () => imageView.loaded && imageView.refs.image.complete && !imageView.pixelSyncPromise,
    );
  }

  function confirmClose(...responses) {
    const window = lumine.workspace.getWindowForElement(view.element);
    return mocks.method(window, "confirm", async () => responses.shift());
  }

  async function startCrop() {
    const encoded = Promise.withResolvers();
    const nativeEncode = HTMLCanvasElement.prototype.toBlob;
    let intercept = true;
    mocks.method(HTMLCanvasElement.prototype, "toBlob", function (callback, ...args) {
      if (!intercept || this.width !== width || this.height !== cropHeight)
        return nativeEncode.call(this, callback, ...args);
      intercept = false;
      return nativeEncode.call(
        this,
        (blob) => {
          releaseEncode = () => {
            releaseEncode = null;
            callback(blob);
          };
          encoded.resolve();
        },
        ...args,
      );
    });
    view.selectionStartImg = { x: 0, y: 0 };
    view.selectionEndImg = { x: width, y: cropHeight };
    view.setSelectionVisibility(true);
    const cropping = lumine.commands.dispatch(view.element, cropCommand);
    await encoded.promise;
    assert.equal(item.getFileState(), "unmodified");
    return { cropping };
  }

  it("asks during the first crop and leaves it running when the close is canceled", async () => {
    const { cropping } = await startCrop();
    const confirm = confirmClose(1);

    assert.equal(await pane.destroyItem(item), false);
    assert.equal(confirm.mock.callCount(), 1);
    assert.ok(pane.getItems().includes(item));
    assert.equal(view.refs.image.naturalHeight, sourceHeight);

    releaseEncode();
    await cropping;
    assert.equal(view.refs.image.naturalHeight, cropHeight);
    assert.equal(item.getFileState(), "modified");
  });

  it("discards the pending edit when closing its last view without saving", async () => {
    const { cropping } = await startCrop();
    const confirm = confirmClose(2);
    const imageDocument = item.document;
    const { signal } = imageDocument.operationQueue.running;

    assert.equal(await pane.destroyItem(item), true);
    assert.equal(confirm.mock.callCount(), 1);
    assert.ok(!pane.getItems().includes(item));
    assert.equal(imageDocument.destroyed, true);
    assert.equal(signal.aborted, true);

    releaseEncode();
    await cropping;
    assert.equal((await fs.promises.readFile(filePath)).equals(original), true);
  });

  it("closes the initiating view without a prompt when another view shares the image", async () => {
    ({ item: otherView } = await lumine.workspace.copyPaneItem(item, { splitDirection: "right" }));
    await ready(otherView.view);
    const { cropping } = await startCrop();
    const confirm = confirmClose(1);
    const imageDocument = item.document;
    assert.equal(item.shouldPromptToSave({ lastView: true }), true);

    assert.equal(await pane.destroyItem(item), true);
    assert.equal(confirm.mock.callCount(), 0);
    assert.equal(otherView.document, imageDocument);
    assert.equal(imageDocument.destroyed, false);

    releaseEncode();
    await cropping;
    await conditionPromise(() => otherView.view.refs.image.naturalHeight === cropHeight);
    assert.equal(otherView.getFileState(), "modified");
    assert.equal(otherView.view.historyManager.canUndo(), true);
  });

  it("saves the completed crop before closing the last view", async () => {
    const { cropping } = await startCrop();
    const confirm = confirmClose(0);
    const closing = pane.destroyItem(item);
    await conditionPromise(() => item.document.operationQueue.waiting.length > 0);
    assert.ok(pane.getItems().includes(item));

    releaseEncode();
    await cropping;
    assert.equal(await closing, true);
    assert.equal(confirm.mock.callCount(), 1);
    const saved = await fs.promises.readFile(filePath);
    assert.equal(saved.readUInt32BE(20), cropHeight);
  });

  it("keeps the last view open when the queued save is canceled", async () => {
    const { cropping } = await startCrop();
    const confirm = confirmClose(0);
    const closing = pane.destroyItem(item);
    await conditionPromise(() => item.document.operationQueue.waiting.length > 0);

    view.refs.operationCancelButton.click();
    assert.equal(await closing, false);
    releaseEncode();
    await cropping;

    assert.equal(confirm.mock.callCount(), 1);
    assert.ok(pane.getItems().includes(item));
    assert.equal(item.getFileState(), "unmodified");
    assert.equal(view.refs.image.naturalHeight, sourceHeight);
    assert.equal((await fs.promises.readFile(filePath)).equals(original), true);
  });

  it("keeps the cropped image open when an external change makes the queued save conflict", async () => {
    lumine.config.set("core.promptOnSaveConflictedFile", true);
    const { cropping } = await startCrop();
    const confirm = confirmClose(0, 1);
    const closing = pane.destroyItem(item);
    await conditionPromise(() => item.document.operationQueue.waiting.length > 0);
    const external = png(1, 1);
    await fs.promises.writeFile(filePath, external);

    releaseEncode();
    await cropping;
    assert.equal(await closing, false);
    assert.equal(confirm.mock.callCount(), 2);
    assert.deepEqual(Array.from(confirm.mock.calls.at(-1).arguments[0].buttons), [
      "Overwrite",
      "Cancel",
    ]);
    assert.ok(pane.getItems().includes(item));
    assert.equal(item.getFileState(), "conflicted");
    assert.equal(view.refs.image.naturalHeight, cropHeight);
    assert.equal((await fs.promises.readFile(filePath)).equals(external), true);
  });

  it("keeps the cropped image open when writing fails", async (t) => {
    const { cropping } = await startCrop();
    const nativeWrite = fs.promises.writeFile.bind(fs.promises);
    t.mock.method(fs.promises, "writeFile", (destination, ...args) => {
      if (destination !== filePath) return nativeWrite(destination, ...args);
      return Promise.reject(Object.assign(new Error("Write denied"), { code: "EACCES" }));
    });
    const confirm = confirmClose(0);
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const closing = pane.destroyItem(item);
    await conditionPromise(() => item.document.operationQueue.waiting.length > 0);

    releaseEncode();
    await cropping;
    assert.equal(await closing, false);
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(warning.mock.calls.at(-1).arguments[0], "Unable to save file");
    assert.ok(pane.getItems().includes(item));
    assert.equal(item.getFileState(), "modified");
    assert.equal(view.refs.image.naturalHeight, cropHeight);
    assert.equal((await fs.promises.readFile(filePath)).equals(original), true);
  });
});
