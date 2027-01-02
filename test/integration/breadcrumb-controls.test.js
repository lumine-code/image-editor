const { afterEach, beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Image Editor breadcrumb controls", () => {
  const sample = path.join(__dirname, "../../spec/fixtures/sample.png");
  const paneFor = (item) => lumine.workspace.paneForItem(item);
  const controls = (item) =>
    paneFor(item)
      .getElement()
      .querySelector(".breadcrumbs-controls .image-editor-breadcrumb-controls");

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("image-editor");
  });

  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
    for (const item of lumine.workspace.getPaneItems()) item.destroy?.();
    await lumine.packages.deactivatePackage("breadcrumbs");
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.packages.deactivatePackage("tree-view");
    lumine.config.unset("breadcrumbs.enabled");
    lumine.config.unset("breadcrumbs.onlyWithPath");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  async function openImage() {
    const item = await lumine.workspace.open(sample);
    item.view.element.style.cssText = "position:absolute;width:420px;height:340px";
    await conditionPromise(() => item.view.loaded && item.view.refs.image.complete);
    return item;
  }

  function enter(input, value) {
    input.focus();
    input.value = value;
    const owner = input.ownerDocument.defaultView;
    input.dispatchEvent(
      new owner.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  it("moves one toolbar on late activation, hiding and restart, keeping Cancel on the image", async () => {
    const item = await openImage();
    const { imageControls, zoomInput, zoomInButton, operationCancelButton } = item.view.refs;
    const group = imageControls.querySelector(".image-controls-group");
    const main = lumine.packages.getActivePackage("image-editor").mainModule;
    const provider = main.provideBreadcrumbsControls();
    assert.ok(
      provider.createControls({ item, document, pane: paneFor(item) }) === null,
      "an older host without the icon factory leaves the toolbar on the image",
    );
    assert.ok(group?.contains(zoomInput), "the local toolbar works without Breadcrumbs");
    const icon = zoomInButton.querySelector("svg.breadcrumbs-control-icon");
    assert.ok(icon, "the toolbar uses the shared icon without Breadcrumbs");
    assert.equal(group.querySelectorAll("button > svg").length, 8);
    assert.equal(icon.getBoundingClientRect().width, 16);
    assert.equal(
      icon.querySelector("path").getAttribute("d"),
      lumine.icons.getData("plus", { set: "svg" }).d,
    );
    await lumine.packages.activatePackage("breadcrumbs");
    const first = controls(item);
    assert.ok(zoomInButton.querySelector("svg") === icon, "the icon moved with the button");
    assert.ok(first.contains(group), "the original fields moved into the bar");
    assert.ok(imageControls.contains(operationCancelButton), "cancellation stays in the view");
    assert.ok(!imageControls.querySelector(".image-controls-group"), "no duplicate group");

    zoomInput.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
    );
    const menu = item.view.zoomMenu;
    assert.ok(menu && !menu.closed, "the menu opens at the relocated field");
    lumine.config.set("breadcrumbs.enabled", false);
    assert.ok(menu.closed && !first.isConnected, "hiding the bar retired the menu and wrapper");
    assert.ok(imageControls.contains(group), "the controls returned to the image");
    assert.ok(group.querySelector("button.btn"), "restored overlay buttons");
    assert.equal(icon.getBoundingClientRect().width, 16);
    assert.equal(zoomInButton.textContent, "");
    assert.ok(
      item.view.refs.imagePosition.nextElementSibling === zoomInput.parentNode,
      "original order",
    );
    enter(zoomInput, "150");
    assert.equal(item.view.zoom, 1.5);
    lumine.config.set("breadcrumbs.enabled", true);
    assert.ok(
      controls(item) !== first && controls(item).contains(group),
      "new wrapper, same group",
    );
    await lumine.packages.deactivatePackage("breadcrumbs");
    assert.ok(imageControls.contains(group), "removing the service restored the local toolbar");
    await lumine.packages.activatePackage("breadcrumbs");
    assert.ok(controls(item).contains(group), "reactivation mounted the controls again");
    assert.ok(zoomInButton.querySelector("svg") === icon, "remounts reuse the existing icon");
    for (const button of group.querySelectorAll("button"))
      assert.equal(button.querySelectorAll("svg").length, 1, button.dataset.action);
    zoomInButton.click();
    assert.ok(Math.abs(item.view.zoom - 1.65) < 1e-10, "one click zoomed exactly once");
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40 });
    zoomInput.dispatchEvent(wheel);
    assert.ok(wheel.defaultPrevented && item.view.zoom < 1.65, "the zoom field owns the wheel");
    const gate = Promise.withResolvers();
    const operation = item.view.runImageOperation("Wait for image", () => gate.promise);
    try {
      assert.ok(operationCancelButton.isConnected && !operationCancelButton.hidden);
      operationCancelButton.click();
      assert.equal(item.document.operationQueue.running.signal.aborted, true);
    } finally {
      gate.resolve();
      await operation;
    }
  });

  it("uses the supplied split even when a different copy of the image has focus", async () => {
    await lumine.packages.activatePackage("breadcrumbs");
    const item = await openImage();
    const { item: copy, pane } = await lumine.workspace.copyPaneItem(item, {
      splitDirection: "right",
    });
    copy.view.element.style.cssText = item.view.element.style.cssText;
    await conditionPromise(() => copy.view.loaded);
    item.view.resetZoom();
    copy.view.resetZoom();
    pane.activate();
    copy.view.element.focus();
    controls(item).querySelector('[aria-label="Zoom in"]').click();
    assert.ok(Math.abs(item.view.zoom - 1.1) < 1e-10);
    assert.equal(copy.view.zoom, 1);
    enter(controls(copy).querySelector(".image-zoom-input"), "175%");
    assert.equal(copy.view.zoom, 1.75);
    await waitForFrames(() => item.view.refs.zoomInput.value === "110%");
  });

  it("withdraws the provider on unload and binds a working toolbar after restart", async () => {
    await lumine.packages.activatePackage("breadcrumbs");
    const original = controls(await openImage());
    await lumine.packages.unloadPackage("image-editor");
    assert.ok(!original.isConnected, "the old provider released its group");
    await lumine.packages.activatePackage("image-editor");
    const item = await openImage();
    enter(controls(item).querySelector(".image-zoom-input"), "150");
    assert.equal(item.view.zoom, 1.5);
  });

  it("does not let a retained provider take a reactivated editor's toolbar", async () => {
    await lumine.packages.activatePackage("breadcrumbs");
    const retired = lumine.packages
      .getActivePackage("image-editor")
      .mainModule.provideBreadcrumbsControls();
    await openImage();
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.packages.activatePackage("image-editor");
    const item = await openImage();
    const host = controls(item);
    const stale = retired.createControls({
      item,
      document,
      pane: paneFor(item),
      createIcon: assert.fail,
    });
    assert.ok(stale === null, "the old provider declined the new editor");
    assert.ok(host.contains(item.view.refs.zoomInput), "the active toolbar stayed mounted");
    enter(item.view.refs.zoomInput, "175%");
    assert.equal(item.view.zoom, 1.75);
  });

  for (const order of ["old first", "new first"]) {
    it(`accepts Enter while a previous host's image number is pending (${order})`, async (t) => {
      await lumine.packages.activatePackage("tree-view");
      await lumine.packages.activatePackage("breadcrumbs");
      lumine.config.set("breadcrumbs.enabled", false);
      const item = await openImage();
      const view = item.view;
      const number = view.refs.imagePositionInput;
      await conditionPromise(() => !number.disabled);
      const target = number.value === "1" ? "2" : "1";
      const listing = await view.navigator.getCursor(item.getPath());
      const old = Promise.withResolvers();
      const fresh = Promise.withResolvers();
      const cursor = t.mock.method(view.navigator, "getCursor");
      const load = t.mock.method(view, "loadImageFromNavigation");
      cursor.mock.mockImplementationOnce(() => old.promise);
      number.focus();
      number.value = target;
      number.dispatchEvent(new Event("change", { bubbles: true }));
      const first = view.imagePositionCommit;
      assert.equal(cursor.mock.callCount(), 1);
      lumine.config.set("breadcrumbs.enabled", true);
      lumine.config.set("breadcrumbs.enabled", false);
      assert.ok(view.refs.imageControls.contains(number), "back in the same overlay");

      cursor.mock.mockImplementationOnce(() => fresh.promise);
      enter(number, target);
      const second = view.imagePositionCommit;
      assert.ok(second && second !== first, "the new host accepted the first submission");
      if (order === "old first") {
        old.resolve(listing);
        await first;
        assert.equal(load.mock.callCount(), 0);
        assert.ok(view.imagePositionCommit === second, "the late read kept the new request");
      }
      lumine.config.set("breadcrumbs.enabled", true);
      fresh.resolve(listing);
      await second;
      if (order === "new first") {
        old.resolve(listing);
        await first;
      }
      assert.equal(item.getTitle(), "other.png");
      assert.equal(number.value, target);
      assert.equal(load.mock.callCount(), 1);
    });
  }

  it("retains the fields while folder navigation replaces the image in the same tab", async () => {
    await lumine.packages.activatePackage("tree-view");
    await lumine.packages.activatePackage("breadcrumbs");
    const item = await openImage();
    const host = controls(item);
    const number = host.querySelector(".image-position-input");
    const zoom = host.querySelector(".image-zoom-input");
    await conditionPromise(() => !number.disabled);
    const target = number.value === "1" ? "2" : "1";
    enter(number, target);
    await item.view.imagePositionCommit;
    assert.equal(item.getTitle(), "other.png");
    assert.ok(controls(item) === host && host.contains(number), "no remount on a path change");
    assert.equal(number.value, target);
    assert.equal(item.view.refs.imagePositionCount.textContent, "/ 2");
    enter(zoom, "125");
    assert.equal(item.view.zoom, 1.25);
    zoom.focus();
    zoom.value = "99";
    lumine.config.set("breadcrumbs.enabled", false);
    assert.equal(zoom.value, "125%");
    number.focus();
    number.value = "99";
    lumine.config.set("breadcrumbs.enabled", true);
    assert.equal(number.value, target);
    assert.equal(item.getTitle(), "other.png");
    // Removing a focused field can dispatch change before it leaves its host.
    number.focus();
    number.value = target === "1" ? "2" : "1";
    number.dispatchEvent(new Event("change", { bubbles: true }));
    lumine.config.set("breadcrumbs.enabled", false);
    await item.view.imagePositionCommit;
    assert.equal(number.value, target);
    assert.equal(item.getTitle(), "other.png");
  });

  it("shows a local toolbar on a pathless tab until title breadcrumbs are enabled", async () => {
    await lumine.packages.activatePackage("breadcrumbs");
    const item = await openImage();
    const first = controls(item);
    const main = lumine.packages.getActivePackage("image-editor").mainModule;
    const temporary = await main.openFromDataUrl(document.createElement("canvas").toDataURL());
    const { imageControls, zoomInput } = temporary.view.refs;
    assert.ok(
      !first.isConnected && !controls(temporary),
      "the pathless tab has no controls above it",
    );
    assert.ok(imageControls.contains(zoomInput), "the temporary image keeps its controls");
    lumine.config.set("breadcrumbs.onlyWithPath", false);
    assert.ok(controls(temporary).contains(zoomInput), "the title bar now carries its controls");
    paneFor(item).activateItem(item);
    assert.ok(controls(item).contains(item.view.refs.zoomInput), "the original toolbar returned");
    assert.ok(imageControls.contains(zoomInput), "the inactive image recovered its fields");
  });

  it("skips the floating layout on tab switches and restores it when the bar goes away", async (t) => {
    await lumine.packages.activatePackage("breadcrumbs");
    const item = await openImage();
    const pane = paneFor(item);
    const { imageControls, imageControlsGroup: group, zoomInput, zoomInButton } = item.view.refs;
    const arrange = t.mock.method(item.view.toolbar, "arrangeControls");
    const text = lumine.workspace.buildTextEditor();
    pane.addItem(text);
    zoomInput.focus();
    zoomInput.value = "1234";
    pane.activateItem(text);
    assert.ok(group.hidden && imageControls.contains(group), "no intermediate floating layout");
    pane.activateItem(item);
    await flushMicrotasks();
    assert.ok(!group.hidden && controls(item).contains(group), "the bar reclaimed its group");
    assert.notEqual(zoomInput.value, "1234");
    assert.equal(arrange.mock.callCount(), 0);

    pane.activateItem(text);
    await lumine.packages.deactivatePackage("breadcrumbs");
    pane.activateItem(item);
    await flushMicrotasks();
    assert.ok(!group.hidden && imageControls.contains(group), "local toolbar restored");
    assert.equal(arrange.mock.callCount(), 1);
    assert.ok(zoomInButton.classList.contains("btn") && zoomInButton.offsetWidth > 0);
    enter(zoomInput, "175");
    assert.equal(item.view.zoom, 1.75);
  });

  it("restores the fallback after a covered tab leaves a detached window", async () => {
    await lumine.packages.activatePackage("breadcrumbs");
    const item = await openImage();
    const pane = paneFor(item);
    const { imageControls, imageControlsGroup: group, zoomInput } = item.view.refs;
    const text = lumine.workspace.buildTextEditor();
    pane.addItem(text);
    const extra = await lumine.workspace.detachPane(pane);
    pane.activateItem(text);
    assert.ok(group.hidden, "deferred the covered toolbar in the detached document");
    await lumine.workspace.attachWindow(extra);
    await lumine.packages.deactivatePackage("breadcrumbs");
    pane.activateItem(item);
    await flushMicrotasks();
    assert.ok(group.ownerDocument === document && imageControls.contains(group), "returned group");
    assert.ok(!group.hidden && zoomInput.offsetWidth > 0, "the field is visible");
    enter(zoomInput, "175");
    assert.equal(item.view.zoom, 1.75);
  });

  it("moves the toolbar between documents and retires each previous wrapper", async () => {
    await lumine.packages.activatePackage("breadcrumbs");
    const item = await openImage();
    const original = controls(item);
    const icon = item.view.refs.zoomInButton.querySelector("svg");
    const extra = await lumine.workspace.detachPane(paneFor(item));
    const detached = controls(item);
    const field = item.view.refs.zoomInput;
    assert.ok(
      !original.isConnected && detached.contains(field),
      "the detached pane owns the field",
    );
    assert.ok(field.ownerDocument === extra.getDOMWindow().document, "the field moved windows");
    assert.ok(
      detached.contains(icon) && icon.ownerDocument === field.ownerDocument,
      "the icon moved windows",
    );
    enter(field, "175");
    assert.equal(item.view.zoom, 1.75);
    await lumine.workspace.attachWindow(extra);
    assert.ok(!detached.isConnected && controls(item).contains(field), "the field returned");
    assert.ok(field.ownerDocument === document, "the restored control belongs to the main window");
    assert.ok(
      controls(item).contains(icon) && icon.ownerDocument === document,
      "the original icon returned",
    );
    enter(field, "125");
    assert.equal(item.view.zoom, 1.25);
  });
});
