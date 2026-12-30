const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("image adjustment previews", () => {
  let item, view;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("image-editor");
    item = await lumine.workspace.open(path.join(pack.path, "spec/fixtures/sample.png"), {
      pending: true,
    });
    view = item.view;
    await conditionPromise(() => view.loaded && view.refs.image.complete && !view.pixelSyncPromise);
  });

  afterEach(async () => {
    const file = item?.file;
    item?.destroy();
    await file?.closed;
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  it("keeps the selection, pending tab and history when applying neutral values", async (t) => {
    const pane = lumine.workspace.paneForItem(item);
    assert.ok(pane.getPendingItem() === item, "start on a pending tab");
    await view.selectAll();
    const prior = view.capturePaneViewState();
    const revision = item.document.pixelRevision;
    const encode = t.mock.method(HTMLCanvasElement.prototype, "toBlob");
    const read = t.mock.method(CanvasRenderingContext2D.prototype, "getImageData");
    const filter = t.mock.method(view, "runFilterOperation");
    for (const [open, value] of [
      ["showBrightnessContrastDialog", 0],
      ["showSaturationDialog", 0],
      ["showHueShiftDialog", 360],
      ["showGrayscaleDialog", 0],
    ]) {
      view[open]();
      const dialog = document.querySelector(".image-editor-adjustment-dialog");
      const slider = dialog.querySelector("input[type=range]");
      slider.value = value;
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      dialog.querySelector(".btn-primary").click();
      assert.equal(dialog.isConnected, false);
      await item.document.operationQueue.whenIdle();
      assert.ok(pane.getPendingItem() === item, "do not promote the tab");
    }
    await view.blurImage(0);
    await view.sharpenImage(0);
    assert.equal(filter.mock.callCount(), 0);
    assert.equal(encode.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 1, "only the initial full grayscale preview");
    assert.equal(item.document.pixelRevision, revision);
    assert.equal(view.historyManager.length, 0);
    assert.equal(item.getFileState(), "unmodified");
    assert.deepEqual(view.capturePaneViewState(), prior);
  });

  it("leaves a neutral adjustment behind earlier requests without reporting a pending edit", async () => {
    const gate = Promise.withResolvers();
    const pending = view.runImageOperation("Hold", () => gate.promise);
    let done = false;
    const neutral = view.applyHueShift(0).then(() => (done = true));
    try {
      await flushMicrotasks();
      assert.equal(done, false);
      assert.equal(item.document.operationQueue.hasPendingChanges, false);
    } finally {
      gate.resolve();
      await Promise.all([pending, neutral]);
    }
    assert.equal(done, true);
    assert.equal(view.historyManager.length, 0);
  });

  it("applies the newest input before the preview timer fires and drops the stale callback", async (t) => {
    view.showBrightnessContrastDialog();
    const dialog = document.querySelector(".image-editor-adjustment-dialog");
    const [brightness, contrast] = dialog.querySelectorAll("input[type=range]");
    const timer = t.mock.method(window, "setTimeout");
    const apply = t.mock.method(view, "applyBrightnessContrast");
    const read = t.mock.method(CanvasRenderingContext2D.prototype, "getImageData");
    for (const [slider, value] of [
      [brightness, "20"],
      [contrast, "40"],
      [brightness, "0"],
    ]) {
      slider.value = value;
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const scheduled = timer.mock.calls.filter(({ arguments: args }) => args[1] === 60);
    assert.equal(scheduled.length, 1);
    dialog.querySelector(".btn-primary").click();
    assert.deepEqual(apply.mock.calls[0].arguments, [0, 40]);
    const count = read.mock.callCount();
    scheduled[0].arguments[0]();
    assert.equal(read.mock.callCount(), count);
    await apply.mock.calls[0].result;
    assert.equal(view.historyManager.length, 2);
    assert.equal(item.getFileState(), "modified");
  });
});
