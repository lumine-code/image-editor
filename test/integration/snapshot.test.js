const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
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

  it("restores modified file pixels instead of rereading the original file", async () => {
    const image = await lumine.workspace.open(
      path.join(__dirname, "../../spec", "fixtures/sample.png"),
    );
    await conditionPromise(() => image.view.loaded);
    image.view.historyManager.ensureInitialSaved(() => image.view.saveToHistory());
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
