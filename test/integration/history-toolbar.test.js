const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("image history toolbar availability", () => {
  let pack, items;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    pack = await lumine.packages.activatePackage("image-editor");
    items = [];
  });

  afterEach(async () => {
    for (const item of items) item.destroy();
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  async function open() {
    const item = await lumine.workspace.open(path.join(pack.path, "spec/fixtures/sample.png"));
    items.push(item);
    await ready(item.view);
    return item;
  }

  function ready(view) {
    return conditionPromise(
      () => view.loaded && view.refs.image.complete && !view.refs.image.onload,
    );
  }

  function expectButtons(view, undo, redo) {
    assert.equal(view.refs.undoButton.disabled, !undo);
    assert.equal(view.refs.redoButton.disabled, !redo);
  }

  async function edit(view) {
    const previous = view.refs.image.src;
    await view.invertColors();
    assert.notEqual(view.refs.image.src, previous);
  }

  it("disables empty history while loading and after the view is destroyed", async (t) => {
    const ImageEditor = require("../../lib/editor");
    const item = new ImageEditor(path.join(pack.path, "spec/fixtures/sample.png"));
    items.push(item);
    const view = item.view;
    assert.equal(view.loaded, false);
    expectButtons(view, false, false);
    await lumine.workspace.open(item);
    await ready(view);
    expectButtons(view, false, false);
    assert.equal(getComputedStyle(view.refs.undoButton).cursor, "default");
    assert.equal(getComputedStyle(view.refs.redoButton).cursor, "default");
    const undo = t.mock.method(view, "undo", () => {});
    const redo = t.mock.method(view, "redo", () => {});
    view.refs.undoButton.click();
    view.refs.redoButton.click();
    assert.equal(undo.mock.callCount(), 0);
    assert.equal(redo.mock.callCount(), 0);
    item.destroy();
    expectButtons(view, false, false);
  });

  it("follows edits, every undo and redo boundary, and history reset", async () => {
    const view = (await open()).view;
    await edit(view);
    await edit(view);
    expectButtons(view, true, false);
    await view.undo();
    expectButtons(view, true, true);
    await view.undo();
    expectButtons(view, false, true);
    await view.redo();
    expectButtons(view, true, true);
    await view.redo();
    expectButtons(view, true, false);
    await view.undo();
    await edit(view);
    expectButtons(view, true, false);
    await view.undo();
    await view.undo();
    assert.equal(view.isModified(), false);
    expectButtons(view, false, true);
    view.historyManager.reset();
    expectButtons(view, false, false);
  });

  it("keeps copied views synchronized and follows a replacement document", async (t) => {
    const original = await open();
    await edit(original.view);
    await edit(original.view);
    const { item: copy } = await lumine.workspace.copyPaneItem(original, {
      splitDirection: "right",
    });
    items.push(copy);
    await ready(copy.view);
    expectButtons(copy.view, true, false);
    await copy.view.undo();
    await original.view.pixelSyncPromise;
    expectButtons(copy.view, true, true);
    expectButtons(original.view, true, true);
    t.mock.method(
      lumine.workspace.getWindowForElement(original.view.element),
      "confirm",
      async () => 2,
    );
    assert.equal(
      await original.view.loadImageFromNavigation(path.join(pack.path, "spec/fixtures/other.png")),
      true,
    );
    await ready(original.view);
    expectButtons(original.view, false, false);
    expectButtons(copy.view, true, true);
    copy.view.historyManager.reset();
    expectButtons(copy.view, false, false);
  });

  it("keeps history controls disabled for a read-only view", async () => {
    const view = (await open()).view;
    await edit(view);
    view.readOnly = true;
    view.historyManager.undo();
    expectButtons(view, false, false);
  });
});
