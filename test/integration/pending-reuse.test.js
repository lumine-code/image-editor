const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

function pollUntil(condition, timeoutMs = 15000) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (condition()) resolve();
      else if (performance.now() - start > timeoutMs) reject(new Error("Timed out waiting"));
      else requestAnimationFrame(check);
    };
    check();
  });
}

describe("image-editor pending reuse", () => {
  const samplePath = path.join(__dirname, "../../spec", "fixtures", "sample.png");
  const otherPath = path.join(__dirname, "../../spec", "fixtures", "other.png");
  let item, view, ImageEditor, tempDir;

  beforeEach(async () => {
    window.attachToDOM(lumine.views.getView(lumine.workspace));
    await lumine.packages.activatePackage("image-editor");
    ImageEditor = require("../../lib/editor");
    item = await lumine.workspace.open(samplePath, { pending: true });
    view = item.view;
    await pollUntil(() => view.loaded && view.refs.image.complete);
  });

  afterEach(async () => {
    const files = [];
    for (const paneItem of lumine.workspace.getPaneItems()) {
      if (paneItem instanceof ImageEditor) {
        if (paneItem.file) files.push(paneItem.file);
        paneItem.destroy();
      }
    }
    await Promise.all(files.map((file) => file.closed));
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("reuses the item, view and image element, and publishes the new resource", async (t) => {
    const element = item.element;
    const image = view.refs.image;
    const oldFile = item.file;
    const paths = [],
      uris = [],
      titles = [],
      opened = [];
    item.onDidChangePath((value) => paths.push(value));
    item.onDidChangeURI((value) => uris.push(value));
    item.onDidChangeTitle(() => titles.push(item.getTitle()));
    const didOpen = lumine.workspace.onDidOpen((event) => opened.push(event));
    const confirm = t.mock.method(lumine.window, "confirm", () => {});
    view.disableAutoZoom();
    view.zoom = 2;
    view.selectionStartImg = { x: 1, y: 1 };
    view.selectionEndImg = { x: 2, y: 2 };
    view.setSelectionVisibility(true);

    const nextItem = await lumine.workspace.open(otherPath, { pending: true });

    assert.equal(nextItem, item);
    assert.equal(item.view, view);
    assert.equal(item.element, element);
    assert.equal(view.refs.image, image);
    assert.notEqual(item.file, oldFile);
    assert.equal(item.getPath(), otherPath);
    assert.equal(item.getTitle(), "other.png");
    assert.equal(item.getFileState(), "unmodified");
    assert.deepEqual(paths, [otherPath]);
    assert.deepEqual(uris, [{ oldURI: samplePath, newURI: otherPath }]);
    assert.deepEqual(titles, ["other.png"]);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].item, item);
    assert.equal(lumine.workspace.paneForItem(item).getPendingItem(), item);
    assert.equal(view.historyManager.length, 0);
    assert.equal(view.selectionVisible, false);
    assert.equal(view.auto, true);
    assert.equal(view.shownFile.path, otherPath);
    assert.equal(view.lastSelfWrite, null);
    assert.equal(confirm.mock.callCount(), 0);
    didOpen.dispose();
    await oldFile.closed;
  });

  it("promotes the reused tab when the replacement image is edited", async () => {
    await lumine.workspace.open(otherPath, { pending: true });
    await pollUntil(() => view.refs.image.complete);
    const edit = view.invertColors();

    assert.equal(lumine.workspace.paneForItem(item).getPendingItem(), null);
    await edit;
    assert.equal(item.getFileState(), "modified");
    const nextItem = await lumine.workspace.open(samplePath, { pending: true });
    assert.notEqual(nextItem, item);
    assert.notEqual(lumine.workspace.paneForItem(item), undefined);
    assert.equal(item.getPath(), otherPath);
  });

  it("publishes a reused URI before image and path observers look up the new item", async () => {
    const bindings = [];
    const observe = () =>
      bindings.push([
        lumine.workspace.getPaneItemForURI(samplePath),
        lumine.workspace.getPaneItemForURI(otherPath),
      ]);
    item.onDidReplaceFile(observe);
    item.onDidChangePath(observe);
    assert.equal(await lumine.workspace.open(otherPath, { pending: true }), item);
    assert.equal(bindings.length, 2);
    for (const [previous, next] of bindings) {
      assert.equal(previous, undefined);
      assert.equal(next, item);
    }
  });

  it("collects only presented image documents without enumerating unrelated tabs", async (t) => {
    const main = lumine.packages.getActivePackage("image-editor").mainModule;
    const detached = new ImageEditor(otherPath);
    const copy = await item.copy();
    try {
      const scan = t.mock.method(lumine.workspace, "getPaneItems");
      const documents = main.openDocuments();
      assert.equal(documents.size, 1);
      assert.equal(documents.get(item.document), item);
      assert.equal(documents.has(detached.document), false);
      main.invalidateNavigationCaches();
      assert.equal(scan.mock.callCount(), 0);
    } finally {
      copy.destroy();
      const file = detached.file;
      detached.destroy();
      await file.closed;
    }
  });

  it("creates a separate item for an ordinary open", async () => {
    const nextItem = await lumine.workspace.open(otherPath);
    assert.notEqual(nextItem, item);
    assert.equal(item.destroyed, true);
    assert.equal(nextItem.getPath(), otherPath);
  });

  it("leaves optional SVG files to the normal opener order", async () => {
    const svg = await lumine.workspace.open(
      path.join(__dirname, "../../spec", "fixtures", "optional.svg"),
      {
        pending: true,
      },
    );
    assert.equal(svg instanceof ImageEditor, false);
    assert.equal(lumine.workspace.isTextEditor(svg), true);
  });

  it("awaits folder navigation and emits path and URI changes for it", async () => {
    const changes = [];
    item.onDidChangeURI((event) => changes.push(event));
    const result = await view.loadImageFromNavigation(otherPath);
    assert.equal(result, true);
    assert.equal(item.getPath(), otherPath);
    assert.equal(view.shownFile.path, otherPath);
    assert.deepEqual(changes, [{ oldURI: samplePath, newURI: otherPath }]);
  });

  it("keeps the previous document and viewport after a decode failure", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "image-reuse-"));
    const invalidPath = path.join(tempDir, "invalid.png");
    fs.writeFileSync(invalidPath, "This is not an image");
    const imageUrl = view.refs.image.src;
    const oldFile = item.file;
    view.disableAutoZoom();
    view.zoom = 2;
    view.translateX = 40;
    view.translateY = -25;
    view.setSelectionVisibility(true);
    const uris = [];
    item.onDidChangeURI((event) => uris.push(event));

    await assert.rejects(view.loadImageFromNavigation(invalidPath, { pending: true }));

    assert.equal(item.file, oldFile);
    assert.equal(item.getPath(), samplePath);
    assert.equal(view.refs.image.src, imageUrl);
    assert.equal(view.loaded, true);
    assert.equal(view.zoom, 2);
    assert.equal(view.translateX, 40);
    assert.equal(view.translateY, -25);
    assert.equal(view.selectionVisible, true);
    assert.deepEqual(uris, []);
    assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
  });

  it("leaves the previous document intact when the next file is missing", async () => {
    const oldFile = item.file;
    const imageUrl = view.refs.image.src;
    const imageSize = view.imageSize;
    await assert.rejects(
      view.loadImageFromNavigation(path.join(__dirname, "../../spec", "fixtures", "missing.png"), {
        pending: true,
      }),
    );
    assert.equal(item.file, oldFile);
    assert.equal(view.refs.image.src, imageUrl);
    assert.equal(view.imageSize, imageSize);
    assert.equal(item.getFileState(), "unmodified");
  });

  it("keeps the previous document if the replacement watcher cannot be created", async (t) => {
    const oldFile = item.file;
    const imageUrl = view.refs.image.src;
    const shownFile = view.shownFile;
    view.zoom = 2;
    view.setSelectionVisibility(true);
    const error = new Error("File watch client is closed");
    t.mock.method(lumine.fileWatchClient, "watchFile", () => {
      throw error;
    });

    await assert.rejects(
      view.loadImageFromNavigation(otherPath, { pending: true }),
      (thrown) => thrown === error,
    );

    assert.equal(item.file, oldFile);
    assert.equal(item.getPath(), samplePath);
    assert.equal(view.refs.image.src, imageUrl);
    assert.equal(view.shownFile, shownFile);
    assert.equal(view.zoom, 2);
    assert.equal(view.selectionVisible, true);
    assert.equal(item.getFileState(), "unmodified");
  });

  it("clears a temporary image source and title when ordinary navigation opens a file", async (t) => {
    const temporary = ImageEditor.fromDataUrl(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "Temporary image",
    );
    await lumine.workspace.open(temporary);
    const temporaryView = temporary.view;
    await pollUntil(() => temporaryView.loaded && temporaryView.refs.image.complete);
    t.mock.method(lumine.window, "confirm", () => Promise.resolve(2));

    const result = await temporaryView.loadImageFromNavigation(otherPath);

    assert.equal(result, true);
    assert.equal(temporary.isTemporary(), false);
    assert.equal(temporary.getDataUrl(), null);
    assert.equal(temporary.getTitle(), "other.png");
    assert.equal(temporary.getFileState(), "unmodified");
    assert.equal(temporary.serialize().filePath, otherPath);
    assert.equal(temporaryView.historyManager.length, 0);
  });

  it("promotes a tab and refuses resource replacement while Save As is pending", async (t) => {
    let cancelSave;
    const pendingResponse = new Promise((resolve) => (cancelSave = resolve));
    t.mock.method(lumine.window, "showSaveDialog", () => pendingResponse);
    const save = view.saveImage();
    assert.equal(view.isSaving, true);
    assert.equal(lumine.workspace.paneForItem(item).getPendingItem(), null);
    const nextItem = await lumine.workspace.open(otherPath, { pending: true });
    assert.notEqual(nextItem, item);
    assert.notEqual(lumine.workspace.paneForItem(item), undefined);
    assert.equal(item.getPath(), samplePath);
    assert.equal(await view.loadImageFromNavigation(otherPath), false);

    cancelSave({ canceled: true });
    assert.equal(await save, false);
    assert.equal(view.isSaving, false);
    assert.equal(item.getPath(), samplePath);
  });

  it("ignores an old preview encode that completes after the document is replaced", async (t) => {
    const canvas = document.createElement("canvas");
    canvas.width = 3;
    canvas.height = 4;
    canvas.getContext("2d").fillRect(0, 0, 3, 4);
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    let encode;
    t.mock.method(HTMLCanvasElement.prototype, "toBlob", function (callback, ...args) {
      encode = () =>
        new Promise((resolve) => {
          toBlob.call(
            this,
            (blob) => {
              callback(blob);
              resolve();
            },
            ...args,
          );
        });
    });
    const release = t.mock.fn();
    const preview = view.commitCanvas(canvas, {
      recordHistory: false,
      releaseCanvas: release,
    });

    await lumine.workspace.open(otherPath, { pending: true });
    const imageUrl = view.refs.image.src;
    await encode();
    await preview;

    assert.equal(item.getPath(), otherPath);
    assert.equal(view.refs.image.src, imageUrl);
    assert.equal(view.historyManager.length, 0);
    assert.equal(release.mock.callCount(), 1);
  });

  it("waits for a cancelled edit encode before replacing the image", async (t) => {
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    const encodes = [];
    t.mock.method(HTMLCanvasElement.prototype, "toBlob", function (callback, ...args) {
      encodes.push(
        () =>
          new Promise((resolve) => {
            toBlob.call(
              this,
              (blob) => {
                callback(blob);
                resolve();
              },
              ...args,
            );
          }),
      );
    });
    const editing = view.invertColors();
    assert.equal(encodes.length, 2);
    assert.equal(view.historyManager.length, 0);
    const confirm = t.mock.method(lumine.window, "confirm", () => {});
    const navigating = view.loadImageFromNavigation(otherPath);
    assert.equal(item.getPath(), samplePath);
    assert.equal(item.document.operationQueue.cancel(), true);
    await Promise.all(encodes.map((encode) => encode()));
    await editing;
    assert.equal(await navigating, true);

    assert.equal(item.getPath(), otherPath);
    assert.equal(view.historyManager.length, 0);
    assert.equal(item.getFileState(), "unmodified");
    assert.equal(confirm.mock.callCount(), 0);
  });

  for (const [showDialog, applyMethod] of [
    ["showBrightnessContrastDialog", "applyBrightnessContrast"],
    ["showResizeDialog", "resizeImage"],
    ["showRotateAngleDialog", "freeRotate"],
  ]) {
    it(`closes ${showDialog} and refuses its stale apply action after replacement`, async (t) => {
      view[showDialog]();
      const backdrop = document.querySelector(".image-editor-dialog-backdrop");
      const applyButton = Array.from(backdrop.querySelectorAll("button")).find((button) =>
        ["Apply", "Resize", "Rotate"].includes(button.textContent),
      );
      const apply = t.mock.method(view, applyMethod, () => {});

      await lumine.workspace.open(otherPath, { pending: true });
      applyButton.click();

      assert.equal(document.body.contains(backdrop), false);
      assert.equal(apply.mock.callCount(), 0);
      assert.equal(item.getPath(), otherPath);
    });
  }

  it("closes a free-rotate dialog without restoring the previous document", async (t) => {
    view.showFreeRotateDialog();
    const backdrop = document.querySelector(".image-editor-dialog-backdrop");
    const autoPreview = backdrop.querySelector("#auto-preview");
    autoPreview.checked = true;
    autoPreview.dispatchEvent(new Event("change"));
    const cancelButton = Array.from(backdrop.querySelectorAll("button")).find(
      (button) => button.textContent === "Cancel",
    );
    const preview = t.mock.method(view, "applyRotatePreview", () => {});
    const restore = t.mock.method(view, "restoreOriginalImage", () => {});

    await lumine.workspace.open(otherPath, { pending: true });
    cancelButton.click();
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.equal(document.body.contains(backdrop), false);
    assert.equal(preview.mock.callCount(), 0);
    assert.equal(restore.mock.callCount(), 0);
    assert.equal(item.getPath(), otherPath);
  });

  it("does not commit an aborted load whose stat returns later", async (t) => {
    const stat = fs.promises.stat.bind(fs.promises);
    let release;
    const heldStat = new Promise((resolve) => (release = resolve));
    t.mock.method(fs.promises, "stat", (filePath) =>
      filePath === otherPath ? heldStat : stat(filePath),
    );
    const controller = new AbortController();
    const navigation = view
      .loadImageFromNavigation(otherPath, { pending: true, signal: controller.signal })
      .catch((error) => error);
    controller.abort();
    assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
    release(await stat(otherPath));
    const result = await navigation;

    assert.equal(result.name, "AbortError");
    assert.equal(item.getPath(), samplePath);
    assert.equal(view.shownFile.path, samplePath);
    assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
  });

  it("keeps the newest document when an older request finishes stat later", async (t) => {
    const stat = fs.promises.stat.bind(fs.promises);
    let release;
    const heldStat = new Promise((resolve) => (release = resolve));
    t.mock.method(fs.promises, "stat", (filePath) =>
      filePath === otherPath ? heldStat : stat(filePath),
    );
    const older = view
      .loadImageFromNavigation(otherPath, { pending: true })
      .catch((error) => error);
    const newer = await view.loadImageFromNavigation(samplePath, { pending: true });
    release(await stat(otherPath));
    const olderResult = await older;

    assert.equal(newer, true);
    assert.equal(olderResult.name, "AbortError");
    assert.equal(item.getPath(), samplePath);
    assert.equal(view.shownFile.path, samplePath);
    assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
  });

  it("cancels a pending decode before changing any document state", async (t) => {
    const decode = view._decodeImage.bind(view);
    let entered = false,
      release;
    const held = new Promise((resolve) => (release = resolve));
    t.mock.method(view, "_decodeImage", async (...args) => {
      entered = true;
      await held;
      return decode(...args);
    });
    const controller = new AbortController();
    const navigation = view
      .loadImageFromNavigation(otherPath, { pending: true, signal: controller.signal })
      .catch((error) => error);
    await pollUntil(() => entered);
    controller.abort();
    release();
    const result = await navigation;

    assert.equal(result.name, "AbortError");
    assert.equal(item.getPath(), samplePath);
    assert.equal(view.shownFile.path, samplePath);
  });

  it("preserves an edit made while the next image is decoding", async (t) => {
    const decode = view._decodeImage.bind(view);
    let entered = false,
      release;
    const held = new Promise((resolve) => (release = resolve));
    t.mock.method(view, "_decodeImage", async (...args) => {
      entered = true;
      const image = await decode(...args);
      await held;
      return image;
    });
    const navigation = view.loadImageFromNavigation(otherPath, { pending: true });
    await pollUntil(() => entered);
    const editing = view.invertColors();
    release();
    const result = await navigation;
    await editing;

    assert.equal(result, false);
    assert.equal(item.getPath(), samplePath);
    assert.equal(item.getFileState(), "modified");
    assert.equal(view.historyManager.length, 2);
  });

  it("finishes the requested replacement when the old source asks for a watcher reload", async (t) => {
    const decode = view._decodeImage.bind(view);
    let entered = false,
      release;
    const held = new Promise((resolve) => (release = resolve));
    t.mock.method(view, "_decodeImage", async (...args) => {
      const image = await decode(...args);
      entered = true;
      await held;
      return image;
    });
    const opening = lumine.workspace.open(otherPath, { pending: true }).catch((error) => error);
    await pollUntil(() => entered);
    await view.updateImageURI();
    release();
    const result = await opening;

    assert.equal(result, item);
    assert.equal(item.getPath(), otherPath);
    assert.equal(view.shownFile.path, otherPath);
  });

  it("reconciles a deferred watcher reload when replacement fails", async (t) => {
    const stat = fs.promises.stat.bind(fs.promises);
    const previousRevision = fs.statSync(samplePath).mtimeMs;
    t.mock.method(fs.promises, "stat", async (filePath) => {
      const stats = await stat(filePath);
      if (filePath === samplePath) stats.mtimeMs = previousRevision + 1000;
      return stats;
    });
    const decode = view._decodeImage.bind(view);
    let entered = false,
      release,
      sourceDecodes = 0;
    const held = new Promise((resolve) => (release = resolve));
    const error = new Error("The replacement failed to decode");
    const replacementURL = lumine.application.getMediaURL(otherPath);
    t.mock.method(view, "_decodeImage", async (...args) => {
      if (args[0].split("?")[0] === replacementURL) {
        entered = true;
        await held;
        throw error;
      }
      sourceDecodes++;
      return decode(...args);
    });
    const opening = lumine.workspace.open(otherPath, { pending: true }).catch((failure) => failure);
    await pollUntil(() => entered);
    await view.updateImageURI();
    assert.equal(sourceDecodes, 0);
    release();
    const result = await opening;

    assert.equal(result, error);
    assert.equal(item.getPath(), samplePath);
    assert.equal(view.shownFile.path, samplePath);
    assert.equal(view.shownFile.mtimeMs, previousRevision + 1000);
    assert.equal(sourceDecodes, 1);
    assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
  });

  it("publishes URI changes when the existing file is relocated", () => {
    const changes = [];
    item.onDidChangeURI((event) => changes.push(event));
    item.setPath(otherPath);
    assert.deepEqual(changes, [{ oldURI: samplePath, newURI: otherPath }]);
    assert.equal(view.shownFile.path, otherPath);
  });

  it("keeps navigation headers on the reused resource after an old directory read finishes", async (t) => {
    const main = lumine.packages.getActivePackage("image-editor").mainModule;
    const readings = [];
    t.mock.method(view, "getFileList", () => new Promise((resolve) => readings.push(resolve)));
    const headers = [];
    const observer = main
      .provideNavigationAdapter()
      .observeHeaders(item, (list) => headers.push(list));
    await lumine.workspace.open(otherPath, { pending: true });
    await pollUntil(() => readings.length >= 2);
    const currentListing = { files: [otherPath], currentIndex: 0 };
    for (const complete of readings.slice(1)) complete(currentListing);
    await pollUntil(() => headers.length > 0);
    readings[0]({ files: [samplePath], currentIndex: 0 });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(headers[headers.length - 1][0].filePath, otherPath);
    assert.equal(item._navigationHeaders[0].filePath, otherPath);
    observer.dispose();
  });

  it("keeps the newest navigation refresh when its URI has not changed", async (t) => {
    const main = lumine.packages.getActivePackage("image-editor").mainModule;
    const readings = [];
    t.mock.method(view, "getFileList", () => new Promise((resolve) => readings.push(resolve)));
    const headers = [];
    const observer = main
      .provideNavigationAdapter()
      .observeHeaders(item, (list) => headers.push(list));
    item.emitter.emit("did-change");
    readings[1]({ files: [otherPath, samplePath], currentIndex: 1 });
    await pollUntil(() => headers.length > 0);
    readings[0]({ files: [samplePath], currentIndex: 0 });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(headers.length, 1);
    assert.deepEqual(
      item._navigationHeaders.map((header) => header.filePath),
      [otherPath, samplePath],
    );
    observer.dispose();
  });

  for (const stop of ["dispose", "destroy"]) {
    it(`does not publish a navigation result after observer ${stop}`, async (t) => {
      const main = lumine.packages.getActivePackage("image-editor").mainModule;
      let finish;
      const pendingResponse = new Promise((resolve) => (finish = resolve));
      t.mock.method(view, "getFileList", () => pendingResponse);
      const callback = t.mock.fn();
      const observer = main.provideNavigationAdapter().observeHeaders(item, callback);
      if (stop === "dispose") observer.dispose();
      else item.destroy();
      finish({ files: [samplePath], currentIndex: 0 });
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(callback.mock.callCount(), 0);
      assert.equal(item._navigationHeaders, null);
      observer.dispose();
    });
  }

  it("refreshes navigation headers once when the resource path is relocated", async (t) => {
    const main = lumine.packages.getActivePackage("image-editor").mainModule;
    t.mock.method(view, "getFileList", () =>
      Promise.resolve({ files: [item.getPath()], currentIndex: 0 }),
    );
    let headers;
    const updated = t.mock.fn((list) => (headers = list));
    const observer = main.provideNavigationAdapter().observeHeaders(item, updated);
    await pollUntil(() => headers != null);
    item.setPath(otherPath);
    await pollUntil(() => headers[0].filePath === otherPath);

    assert.equal(updated.mock.callCount(), 2);
    observer.dispose();
  });

  it("does not navigate a reused resource using a directory result from its previous file", async (t) => {
    let finish;
    const pendingResponse = new Promise((resolve) => (finish = resolve));
    t.mock.method(view.navigator, "getFirstImage", () => pendingResponse);
    const navigation = view.firstImage();
    await lumine.workspace.open(otherPath, { pending: true });
    finish(samplePath);
    await navigation;

    assert.equal(item.getPath(), otherPath);
    assert.equal(view.shownFile.path, otherPath);
  });

  it("keeps an old directory result from cancelling a newer replacement before it commits", async (t) => {
    let finishListing;
    const pendingResponse = new Promise((resolve) => (finishListing = resolve));
    t.mock.method(view.navigator, "getFirstImage", () => pendingResponse);
    const navigation = view.firstImage();
    const decode = view._decodeImage.bind(view);
    let entered = false,
      finishDecode;
    const held = new Promise((resolve) => (finishDecode = resolve));
    t.mock.method(view, "_decodeImage", async (...args) => {
      const image = await decode(...args);
      entered = true;
      await held;
      return image;
    });
    const load = t.mock.method(view, "loadImageFromNavigation");
    const opening = lumine.workspace.open(otherPath, { pending: true }).catch((error) => error);
    await pollUntil(() => entered);
    assert.equal(item.getPath(), samplePath);
    finishListing(otherPath);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(load.mock.callCount(), 1);
    finishDecode();
    const [result] = await Promise.all([opening, navigation]);

    assert.equal(result, item);
    assert.equal(item.getPath(), otherPath);
    assert.equal(view.shownFile.path, otherPath);
  });

  it("terminates pending state in its own pane while another pane is active", () => {
    const ownPane = lumine.workspace.paneForItem(item);
    const otherItem = document.createElement("div");
    otherItem.canCopy = () => false;
    ownPane.splitRight({ items: [otherItem], activate: true });
    item.terminatePendingState();
    assert.equal(ownPane.getPendingItem(), null);
  });
});
