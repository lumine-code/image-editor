const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

function pixels(color, width = 2) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = 2;
  const context = canvas.getContext("2d");
  context.fillStyle = color;
  context.fillRect(0, 0, width, 2);
  return canvas;
}

function color(view) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d");
  context.drawImage(view.refs.image, 0, 0);
  return [...context.getImageData(0, 0, 1, 1).data];
}

describe("shared image snapshots", () => {
  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("image-editor");
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });

  it("waits for pending pixels and restores one untitled document, undo and independent views", async (t) => {
    const pack = lumine.packages.getActivePackage("image-editor");
    const Editor = createRequire(path.join(pack.path, "package.json"))("./lib/editor");
    const original = Editor.fromDataUrl(pixels("red").toDataURL(), "Unsaved drawing");
    await lumine.workspace.open(original);
    await conditionPromise(() => original.view.loaded);
    original.view.historyManager.ensureInitialSaved(() => original.view.saveToHistory());
    const copy = await original.copy();
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    extra.getEditorContainer().getActivePane().activateItem(copy, { activatePane: true });
    await conditionPromise(() => copy.view.loaded);
    original.view.zoom = 2;
    original.view.auto = false;
    copy.view.zoom = 4;
    copy.view.auto = false;
    const canvas = pixels("blue", 3);
    const encode = canvas.toBlob.bind(canvas);
    let publish;
    t.mock.method(canvas, "toBlob", (callback) => {
      publish = () => encode(callback);
    });
    original.view.commitCanvas(canvas);
    let captured = false;
    const capture = lumine.captureState({ isUnloading: true }).then((state) => {
      captured = true;
      return state;
    });
    await Promise.resolve();
    assert.equal(captured, false);
    publish();
    const state = JSON.parse(JSON.stringify(await capture));
    assert.equal(Object.keys(state.documentStates["image-editor"].documents).length, 1);
    await lumine.deserialize(state);
    const views = lumine.workspace.getPaneItems().filter((item) => item instanceof Editor);
    assert.equal(views.length, 2);
    assert.equal(views[0].document, views[1].document);
    await conditionPromise(() => views.every((item) => item.view.loaded));
    assert.deepEqual(views.map((item) => item.view.zoom).sort(), [2, 4]);
    assert.equal(views[0].getTitle(), "Unsaved drawing");
    assert.equal(views[0].getFileState(), "modified");
    assert.deepEqual(color(views[0].view), [0, 0, 255, 255]);
    await views[0].view.undo();
    await conditionPromise(() => color(views[1].view)[0] === 255);
    assert.deepEqual(color(views[0].view), [255, 0, 0, 255]);
    await views[1].view.redo();
    await conditionPromise(() => color(views[0].view)[2] === 255);
  });

  for (const compact of [false, true]) {
    it(`shares the restored lossless PNG at ${compact ? "reduced" : "normal"} history depth`, async () => {
      const image = await lumine.workspace.open(
        path.join(__dirname, "../../spec", "fixtures/sample.png"),
      );
      await conditionPromise(() => image.view.loaded);
      image.view.historyManager.ensureInitialSaved(() => image.view.saveToHistory());
      if (compact) image.view.historyManager.largeImagePixels = 1;
      image.view.commitCanvas(pixels("lime"));
      const documentId = image.document.id;
      const state = JSON.parse(JSON.stringify(await lumine.captureState()));
      await lumine.deserialize(state);
      const restored = lumine.workspace
        .getPaneItems()
        .find((item) => item.getPaneItemDocument?.()?.id === documentId);
      await conditionPromise(() => restored.view.loaded);
      assert.equal(restored.getPath(), path.join(__dirname, "../../spec", "fixtures/sample.png"));
      assert.equal(restored.getFileState(), "modified");
      assert.deepEqual(color(restored.view), [0, 255, 0, 255]);
      const frame = restored.document.historyManager.getCurrentState();
      assert.equal(frame.compact, compact);
      assert.equal(frame.blob.type, "image/png");
      assert.equal(restored.document.pixelBlob.type, "image/png");
      assert.ok(restored.document.pixelBlob === frame.blob, "shares the display PNG");
    });
  }

  it("keeps the original display PNG separate from a legacy WebP history entry", () => {
    const ImageDocument = require("../../lib/document");
    const picture = pixels("lime");
    ImageDocument.restoreState({
      legacy: {
        temporary: true,
        fileState: "modified",
        pixels: picture.toDataURL("image/png"),
        history: {
          index: 0,
          entries: [{ dataUrl: picture.toDataURL("image/webp", 0.92), compact: true }],
        },
      },
    });
    const restored = ImageDocument.restore("legacy");
    try {
      assert.equal(restored.pixelBlob.type, "image/png");
      assert.equal(restored.historyManager.getCurrentState().blob.type, "image/webp");
    } finally {
      restored.destroy();
    }
  });

  for (const undo of [false, true]) {
    it(`keeps a pending disk conflict across recovery with ${undo ? "undone" : "unsaved"} edits`, async (t) => {
      const filePath = path.join(globalThis.createTempDirectory("image-snapshot-"), "image.png");
      fs.copyFileSync(path.join(__dirname, "../../spec", "fixtures/sample.png"), filePath);
      const image = await lumine.workspace.open(filePath);
      await image.file.ready;
      await conditionPromise(() => image.view.loaded);
      // Keep the delayed reload out of the capture, regardless of runner speed.
      t.mock.method(image.view, "updateImageURI", async () => {});
      const doc = image.document;
      if (undo) {
        await image.view.commitCanvas(pixels("red"));
        assert.equal(await image.save(), true);
      }
      await image.view.commitCanvas(pixels("lime"));
      if (undo) await image.view.undo();
      const expected = color(image.view);
      const original = doc.diskFingerprint();
      doc.reconcileFile(true);
      await doc.prepareSnapshot();
      assert.equal(doc.serializePrepared().diskFingerprint, original);
      assert.equal(image.getFileState(), undo ? "unmodified" : "modified");

      if (undo) {
        fs.unlinkSync(filePath);
        await doc.prepareSnapshot();
        assert.equal(doc.serializePrepared().fileState, "removed");
        assert.equal(doc.serializePrepared().diskFingerprint, null);
      }
      fs.writeFileSync(
        filePath,
        Buffer.from(pixels("blue", 7).toDataURL().split(",")[1], "base64"),
      );
      fs.utimesSync(filePath, 1_600_000_000, 1_600_000_000);
      doc.reconcileFile();
      doc.reconcileFile(true);
      assert.equal(doc.externalChangePending, true);
      assert.notEqual(doc.diskFingerprint(), original);
      const state = JSON.parse(JSON.stringify(await lumine.captureState()));
      await lumine.deserialize(state);
      const restored = lumine.workspace
        .getPaneItems()
        .find((item) => item.getPaneItemDocument?.()?.id === doc.id);
      await conditionPromise(() => restored.view.loaded);
      assert.equal(restored.getFileState(), "conflicted");
      assert.deepEqual(color(restored.view), expected);
      assert.equal(restored.view.historyManager.canRedo(), undo);
    });
  }

  it("reuses settled history and invalidates a prepared snapshot on viewport and pixel changes", async (t) => {
    const image = await lumine.workspace.open(
      path.join(__dirname, "../../spec", "fixtures/sample.png"),
    );
    await conditionPromise(() => image.view.loaded);
    await image.view.commitCanvas(pixels("lime"));
    const doc = image.document;
    const history = doc.historyManager;
    await doc.prepareSnapshot();
    const original = doc.serializePrepared();
    const lookup = t.mock.method(history, "blobFor");
    await doc.prepareSnapshot();
    assert.ok(doc.serializePrepared() === original, "Keep the unchanged snapshot");
    assert.equal(lookup.mock.callCount(), 0);

    history.updateCurrentState({ ...image.view.historyViewport(), zoom: 3 });
    assert.equal(doc.isSnapshotCurrent(), false);
    await doc.prepareSnapshot();
    assert.equal(doc.serializePrepared().history.entries.at(-1).zoom, 3);

    const queued = history.beginEntry(image.view.historyViewport(), { width: 2, height: 2 });
    assert.ok(!doc.preparedSnapshot, "Discard stale pixels as soon as the history changes");
    const token = doc.snapshotToken();
    const capture = doc.prepareSnapshot();
    history.settleEntry(queued, history.history[0].blob);
    assert.equal(doc.isSnapshotCurrent(token), false);
    await capture;
    const result = doc.serializePrepared();
    assert.equal(result.pixels, result.history.entries[0].dataUrl);
    history.releaseEntry(queued);
    assert.equal(doc.isSnapshotCurrent(), false);
  });

  it("preserves a restored pane's view state when the workspace saves during image decode", async (t) => {
    const image = await lumine.workspace.open(
      path.join(__dirname, "../../spec", "fixtures/sample.png"),
    );
    await conditionPromise(() => image.view.loaded);
    image.view.zoom = 3;
    image.view.auto = false;
    const documentId = image.document.id;
    const state = JSON.parse(JSON.stringify(await lumine.captureState()));
    const restoredImage = () =>
      lumine.workspace
        .getPaneItems()
        .find((item) => item.getPaneItemDocument?.()?.id === documentId);

    const viewPrototype = Object.getPrototypeOf(image.view);
    const decode = viewPrototype._decodeImage;
    const ready = Promise.withResolvers();
    const pending = t.mock.method(viewPrototype, "_decodeImage", async function (...args) {
      await ready.promise;
      return decode.apply(this, args);
    });
    let interim;
    try {
      await lumine.deserialize(state);
      const restored = restoredImage();
      await conditionPromise(() => pending.mock.callCount() > 0);
      assert.equal(restored.view.loaded, false);
      interim = JSON.parse(JSON.stringify(await lumine.captureState()));
      assert.equal(restored.view.loaded, false);
    } finally {
      ready.resolve();
    }

    await lumine.deserialize(interim);
    const restored = restoredImage();
    await conditionPromise(() => restored.view.loaded);
    assert.equal(restored.view.zoom, 3);
    assert.equal(restored.view.auto, false);
  });
});
