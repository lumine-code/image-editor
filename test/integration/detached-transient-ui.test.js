const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Image transient UI across presentation windows", () => {
  let image;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("image-editor");
    image = await lumine.workspace.open(path.join(__dirname, "../../spec", "fixtures/sample.png"));
    await conditionPromise(() => image.view.loaded);
  });

  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });

  it("uses the rotation dialog's clock and ignores its callback after cancellation", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    await lumine.workspace.movePaneItem(image, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    const view = image.view;
    const targetWindow = extra.getDOMWindow();
    const mainTimer = t.mock.method(window, "setTimeout");
    const timer = t.mock.method(targetWindow, "setTimeout");
    const apply = t.mock.method(view, "applyRotatePreview", () => {});
    t.mock.method(view, "restoreOriginalImage", () => {});
    view.showFreeRotateDialog();
    const dialog = extra.getDocument().querySelector(".image-editor-adjustment-dialog");
    dialog.querySelector("#auto-preview").click();
    const slider = dialog.querySelector("input[type=range]");
    slider.value = "30";
    slider.dispatchEvent(new targetWindow.Event("input", { bubbles: true }));
    const callback = [...globalThis.callArgs(mainTimer), ...globalThis.callArgs(timer)]
      .filter((args) => args[1] === 150)
      .at(-1)[0];
    assert.ok(timer.mock.callCount() > 0);
    dialog.querySelector(".dialog-buttons button").click();
    callback();
    assert.equal(apply.mock.callCount(), 0);
  });

  it("retires a source boundary overlay timer before showing one in the destination", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const view = image.view;
    const sourceTimer = t.mock.method(window, "setTimeout");
    const cancel = t.mock.method(window, "clearTimeout");
    const overlay = view.refs.boundaryOverlay;
    assert.equal(overlay.childElementCount, 0);
    view.showBoundaryOverlay("left");
    const icon = overlay.querySelector('svg[aria-hidden="true"]');
    assert.equal(
      icon.querySelector("path").getAttribute("d"),
      lumine.icons.getData("move-down", { set: "svg" }).d,
    );
    view.showBoundaryOverlay("left");
    assert.ok(overlay.firstElementChild === icon, "repeat flashes reuse the same drawing");
    const callback = sourceTimer.mock.calls.at(-1).arguments[0];
    const handle = sourceTimer.mock.calls.at(-1).result;
    await lumine.workspace.movePaneItem(image, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    globalThis.assertCalledWith(cancel, handle);
    const timer = t.mock.method(extra.getDOMWindow(), "setTimeout");
    view.showBoundaryOverlay("right");
    assert.ok(timer.mock.callCount() > 0);
    assert.equal(overlay.childElementCount, 1);
    const path = overlay.querySelector('svg[aria-hidden="true"] path');
    assert.ok(path.ownerDocument === extra.getDocument(), "the destination owns the new arrow");
    assert.equal(path.getAttribute("d"), lumine.icons.getData("move-up", { set: "svg" }).d);
    callback();
    assert.equal(view.refs.boundaryOverlay.classList.contains("active"), true);
  });

  it("closes a source dialog when its image is attached and the source window closes", async () => {
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(image));
    const sourceWindow = extra.getDOMWindow();
    const body = extra.getDocument().body;
    image.view.showResizeDialog();
    const backdrop = body.querySelector(".image-editor-dialog-backdrop");
    assert.notEqual(backdrop, null);
    await lumine.workspace.attachWindow(extra);
    await conditionPromise(() => sourceWindow.closed);
    assert.equal(body.contains(backdrop), false);
    assert.equal(image.destroyed, false);
  });

  for (const [open, apply] of [
    ["showResizeDialog", "resizeImage"],
    ["showRotateAngleDialog", "freeRotate"],
    ["showBrightnessContrastDialog", "applyBrightnessContrast"],
  ]) {
    it(`retires ${open} when its image moves out of a still-live window`, async (t) => {
      const source = image.view.document;
      const extra = await lumine.workspace.openEditorWindow({ show: false });
      const view = image.view;
      const run = t.mock.method(view, apply, () => {});
      view[open]();
      const dialog = source.querySelector(".image-editor-adjustment-dialog");
      const staleApply = dialog.querySelector(".btn-primary");
      await lumine.workspace.movePaneItem(image, {
        targetPane: extra.getEditorContainer().getActivePane(),
      });
      assert.equal(source.defaultView.closed, false);
      assert.equal(dialog.isConnected, false);
      assert.equal(view.activeDialogs.size, 0);
      staleApply.click();
      assert.equal(run.mock.callCount(), 0);
    });
  }

  it("rolls back free-rotate preview on transfer and ignores an old Cancel control", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const view = image.view;
    const restore = t.mock.method(view, "restoreOriginalImage");
    view.showFreeRotateDialog();
    const dialog = document.querySelector(".image-editor-adjustment-dialog");
    const staleCancel = dialog.querySelector(".dialog-buttons button");
    await lumine.workspace.movePaneItem(image, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    assert.equal(dialog.isConnected, false);
    assert.equal(restore.mock.callCount(), 1);
    staleCancel.click();
    assert.equal(restore.mock.callCount(), 1);
    assert.equal(view.activeDialogs.size, 0);
  });

  it("retires an already queued free-rotate image decode on transfer", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const view = image.view;
    const pendingImage = { removeAttribute: t.mock.fn() };
    t.mock.method(window, "Image", function Image() {
      return pendingImage;
    });
    const commit = t.mock.method(view, "commitCanvas", () => {});
    view.showFreeRotateDialog();
    const dialog = document.querySelector(".image-editor-adjustment-dialog");
    dialog.querySelector("#auto-preview").click();
    await conditionPromise(() => typeof pendingImage.onload === "function");
    const oldLoad = pendingImage.onload;
    await lumine.workspace.movePaneItem(image, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    assert.equal(pendingImage.onload, null);
    globalThis.assertCalledWith(pendingImage.removeAttribute, "src");
    oldLoad();
    assert.equal(commit.mock.callCount(), 0);
  });
});
