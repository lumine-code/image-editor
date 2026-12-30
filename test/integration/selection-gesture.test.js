const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Image selection gestures", () => {
  let item, view, container;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("image-editor");
    item = await lumine.workspace.open(path.join(pack.path, "spec", "fixtures", "sample.png"));
    view = item.view;
    container = view.refs.imageContainer;
    view.element.style.cssText = "position:absolute;width:700px;height:500px;top:0;left:0";
    await conditionPromise(() => view.loaded && view.renderedTransform?.zoom === view.zoom);
    view.applyAutoZoom({ immediate: true });
  });

  afterEach(async () => {
    item?.destroy();
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  function mouse(
    type,
    x,
    buttons = 1,
    target = container,
    { y = x, button = 0, movementX = 0 } = {},
  ) {
    const { left, top } = container.getBoundingClientRect();
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button,
        buttons,
        clientX: left + x,
        clientY: top + y,
        movementX,
      }),
    );
  }

  it("keeps the opposite edges fixed when resizing a reversed selection", () => {
    for (const reverseY of [true, false]) {
      view.hideSelection();
      mouse("mousedown", 120, 1, container, { y: reverseY ? 120 : 20 });
      mouse("mouseup", 20, 0, window, { y: reverseY ? 20 : 120 });
      const box = view.refs.selectionBox;
      const { left, top } = box.getBoundingClientRect();
      mouse("mousedown", 120, 1, view.refs.handleSE);
      mouse("mouseup", 150, 0, window);
      const resized = box.getBoundingClientRect();
      assert.equal(resized.left, left);
      assert.equal(resized.top, top);
      assert.equal(resized.width, 130);
      assert.equal(resized.height, 130);
    }
  });

  it("keeps the grab offset inside a reversed selection's grip through a zero-motion sample and release", () => {
    view.disableAutoZoom();
    view.zoom = 2.5;
    view.translateX = view.translateY = 0;
    view.updateTransform({ immediate: true });
    mouse("mousedown", 120);
    mouse("mouseup", 20, 0);
    const box = view.refs.selectionBox;
    const corner = view.refs.handleSE;
    const bounds = corner.getBoundingClientRect();
    const containerBounds = container.getBoundingClientRect();
    assert.ok(bounds.width > 0 && bounds.height > 0, "grip must be mounted");
    const x = Math.floor(bounds.x + bounds.width / 2 - containerBounds.x);
    const y = Math.floor(bounds.y + bounds.height / 2 - containerBounds.y);
    const before = box.getBoundingClientRect();
    mouse("mousedown", x, 1, corner, { y });
    mouse("mousemove", x, 1, corner, { y, movementX: 20 });
    assert.equal(box.getBoundingClientRect().width, before.width);
    mouse("mousemove", x + 7, 1, window, { y: y + 11 });
    assert.equal(box.getBoundingClientRect().width, before.width + 7);
    assert.equal(box.getBoundingClientRect().height, before.height + 11);
    mouse("mouseup", x + 15, 0, window, { y: y + 5 });
    const after = box.getBoundingClientRect();
    assert.equal(after.left, before.left);
    assert.equal(after.top, before.top);
    assert.equal(after.width, before.width + 15);
    assert.equal(after.height, before.height + 5);
  });

  it("keeps the grabbed edge under the same point during a right-button resize across its opposite edge", () => {
    mouse("mousedown", 20);
    mouse("mouseup", 120, 0);
    const box = view.refs.selectionBox;
    const before = box.getBoundingClientRect();
    mouse("mousedown", 70, 2, view.refs.edgeN, { button: 2, y: 22 });
    mouse("mouseup", 110, 2, window, { button: 0, y: 90 });
    assert.equal(view.mouseHandler.resizing, true);
    mouse("mouseup", 95, 0, window, { button: 2, y: 146 });
    const after = box.getBoundingClientRect();
    assert.equal(after.top, before.bottom);
    assert.equal(after.height, 24);
    assert.equal(after.left, before.left);
    assert.equal(after.width, before.width);
  });

  function beginZoom(t, fit = false) {
    const owner = view.window;
    const match = owner.matchMedia.bind(owner);
    t.mock.method(owner, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? { matches: false } : match(query),
    );
    view.disableAutoZoom();
    view.zoom = 1;
    view.translateX = view.translateY = 0;
    view.updateTransform({ immediate: true });
    const frames = [];
    let time = 100;
    t.mock.method(owner.performance, "now", () => time);
    t.mock.method(owner, "requestAnimationFrame", (callback) => frames.push(callback) - 1);
    t.mock.method(owner, "cancelAnimationFrame", () => {});
    if (fit) view.setZoomPreset({ mode: "fit-width" });
    else view.zoomToCenterPoint(4, { smooth: true });
    time += 60;
    frames.shift()(time);
    const shown = view.renderedTransform;
    assert.ok(shown.zoom > 1 && shown.zoom < view.zoom);
    return { shown, late: frames.shift(), frames };
  }

  it("anchors a selection on the displayed zoom and ignores a retired frame", (t) => {
    const { shown, late } = beginZoom(t);
    const { left, top } = container.getBoundingClientRect();
    mouse("mousedown", 20);
    assert.equal(view.zoom, shown.zoom);
    assert.equal(view.refs.zoomInput.value, Math.round(shown.zoom * 100) + "%");
    late(240);
    mouse("mouseup", 120, 0, window);
    const box = view.refs.selectionBox.getBoundingClientRect();
    assert.ok(Math.abs(box.left - left - 20) < 1);
    assert.ok(Math.abs(box.top - top - 20) < 1);
    assert.equal(box.width, 100);
    assert.equal(view.renderedTransform.zoom, shown.zoom);
    assert.equal(view.transformFrame.pending, false);
  });

  it("pauses a width fit for a resize grip and resumes it on release", (t) => {
    mouse("mousedown", 20);
    mouse("mouseup", 120, 0);
    const { shown, late, frames } = beginZoom(t, true);
    const target = view.zoom;
    mouse("mousedown", 120, 1, view.refs.handleSE);
    late(240);
    assert.equal(view.zoom, shown.zoom);
    mouse("mouseup", 150, 0, window);
    assert.equal(view.zoomMode, "fit-width");
    assert.equal(view.refs.zoomToFitButton.dataset.zoomMode, "fit-width");
    frames.at(-1)(300);
    assert.equal(view.renderedTransform.zoom, target);
  });

  it("uses the same displayed transform for picking and painting when zoom restarts during a drag", (t) => {
    beginZoom(t);
    mouse("mousedown", 20);
    view.zoomToCenterPoint(6, { smooth: true });
    mouse("mousemove", 120);
    const rect = container.getBoundingClientRect();
    const box = view.refs.selectionBox.getBoundingClientRect();
    assert.ok(Math.abs(box.left - rect.left - 20) < 1);
    assert.equal(box.width, 100);
    mouse("mouseup", 120, 0);
    assert.equal(view.refs.selectionBox.getBoundingClientRect().width, 100);
  });

  it("finishes a paused fit if the drag loses its button", (t) => {
    const { late } = beginZoom(t, true);
    const target = view.zoom;
    mouse("mousedown", 20);
    mouse("mousemove", 60, 0);
    late(240);
    assert.equal(view.renderedTransform.zoom, target);
    assert.equal(view.transformFrame.pending, false);
  });

  for (const button of [1, 2]) {
    it(`starts ${button === 1 ? "middle" : "right"}-button panning from the displayed zoom`, (t) => {
      const { shown, late, frames } = beginZoom(t);
      const buttons = button === 1 ? 4 : 2;
      mouse("mousedown", 20, buttons, container, { button });
      mouse("mousemove", 60, buttons);
      const delta = button === 1 ? view.mouseHandler.middlePan.velocityX * 0.016 : 40;
      frames.at(-1)(176);
      mouse("mouseup", 60, 0, window, { button });
      late(240);
      assert.equal(view.renderedTransform.zoom, shown.zoom);
      assert.equal(view.renderedTransform.translateX, shown.translateX + delta);
      assert.equal(view.auto, false);
    });
  }

  it("does not filter or copy the whole image when a drag misses it", async (t) => {
    view.disableAutoZoom();
    view.zoom = 50;
    view.translateX = view.translateY = 0;
    view.updateTransform({ immediate: true });
    await view.selectAll();
    view.showBrightnessContrastDialog();
    const dialog = document.querySelector(".image-editor-adjustment-dialog");
    const apply = dialog.querySelector(".btn-primary");
    const copy = t.mock.method(lumine.clipboard, "writeImage", () => {});
    const warn = t.mock.method(lumine.notifications, "addWarning", () => {});
    const original = view.refs.image.src;
    try {
      assert.equal(apply.disabled, false);
      mouse("mousedown", 50);
      mouse("mouseup", 250, 0, window);
      assert.equal(view.getSelectionArea(), null);
      assert.equal(apply.disabled, true);
      await view.invertColors();
      await view.copySelectionToClipboard();
      assert.equal(warn.mock.callCount(), 2);
      assert.equal(copy.mock.callCount(), 0);
      assert.equal(view.refs.image.src, original);
      assert.equal(view.historyManager.length, 0);
      mouse("mousedown", 250);
      mouse("mouseup", 50, 0, window);
      assert.equal(apply.disabled, false);
      assert.equal(view.getSelectionArea().hasSelection, true);
    } finally {
      dialog.querySelector(".dialog-buttons button").click();
    }
  });

  it("keeps the active fit mode stable across repeated resize notifications", () => {
    const button = view.refs.zoomToFitButton;
    const observer = new MutationObserver(() => {});
    observer.observe(button, { attributes: true });
    try {
      for (let i = 0; i < 4; i++) view.applyAutoZoom({ immediate: true });
      assert.equal(button.dataset.zoomMode, "auto");
      assert.equal(observer.takeRecords().length, 0);
      assert.equal(view.transformFrame.pending, false);
    } finally {
      observer.disconnect();
    }
  });

  it("measures only the image under the pointer and clears its coordinates on leave", async (t) => {
    const position = t.mock.fn();
    const lease = view.onMousePosition(position);
    t.after(() => lease.dispose());
    const rect = t.mock.method(container, "getBoundingClientRect");
    const move = t.mock.method(view.mouseHandler, "handleMouseMove");
    const hover = (target) => target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    hover(view.refs.image);
    assert.equal(position.mock.callCount(), 1);
    container.dispatchEvent(new MouseEvent("mouseleave"));
    assert.deepEqual(position.mock.calls.at(-1).arguments, [{ imgX: null, imgY: null }]);
    hover(view.refs.imageControls);
    const text = await lumine.workspace.open();
    try {
      rect.mock.resetCalls();
      hover(text.getElement());
      assert.equal(rect.mock.callCount(), 0);
      assert.equal(move.mock.callCount(), 1);
      assert.equal(position.mock.callCount(), 2);
    } finally {
      text.destroy();
    }
  });

  it("reports the covered pixel at both sides of a magnified image", (t) => {
    view.disableAutoZoom();
    view.zoom = 50;
    view.translateX = view.translateY = 110;
    view.updateTransform({ immediate: true });
    const points = [];
    const lease = view.onMousePosition((point) => points.push(point));
    t.after(() => lease.dispose());
    for (const x of [109, 110, 159, 160, 209, 210]) mouse("mousemove", x, 0);
    assert.deepEqual(
      points,
      [null, 0, 0, 1, 1, null].map((n) => ({ imgX: n, imgY: n })),
    );
  });

  it("uses one geometry read for a drag sample and keeps tracking outside the image", (t) => {
    const position = t.mock.fn();
    const lease = view.onMousePosition(position);
    t.after(() => lease.dispose());
    mouse("mousedown", 20);
    const rect = t.mock.method(container, "getBoundingClientRect");
    container.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        buttons: 1,
        clientX: 80,
        clientY: 90,
        movementX: 10,
      }),
    );
    assert.equal(rect.mock.callCount(), 1);
    assert.equal(position.mock.callCount(), 1);
    const before = { ...view.selectionEndImg };
    mouse("mousemove", 140, 1, window);
    assert.notDeepEqual(view.selectionEndImg, before);
    mouse("mouseup", 140, 0, window);
    assert.equal(view.mouseHandler.selecting, false);
  });

  it("ignores an unrelated mouse button during selection and right-button panning", () => {
    mouse("mousedown", 20);
    const right = (type, buttons) =>
      container.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 2, buttons }));
    right("mousedown", 3);
    right("mouseup", 1);
    assert.equal(view.mouseHandler.selecting, true);
    assert.equal(view.mouseHandler.panning, false);
    mouse("mousemove", 80);
    mouse("mouseup", 80, 0);
    assert.equal(view.selectionVisible, true);
    right("mousedown", 2);
    mouse("mousedown", 100, 3);
    mouse("mouseup", 100, 2);
    assert.equal(view.mouseHandler.panning, true);
    assert.equal(view.mouseHandler.selecting, false);
    mouse("mousemove", 140, 2);
    assert.equal(container.classList.contains("grabbing"), true);
    right("mouseup", 0);
    assert.equal(view.mouseHandler.panning, false);
    assert.equal(container.classList.contains("grabbing"), false);
  });

  it("uses the release point when a selection ends before the next move", () => {
    mouse("mousedown", 20);
    mouse("mouseup", 120, 0, window);
    assert.equal(view.selectionVisible, true);
    const release = { ...view.selectionEndImg };
    mouse("mousedown", 10);
    mouse("mousemove", 120);
    assert.deepEqual(view.selectionEndImg, release);
    mouse("mouseup", 120, 0);
  });

  it("uses the CSS displacement from the press to start and move a selection", () => {
    mouse("mousedown", 20);
    mouse("mousemove", 22, 1, container, { y: 20, movementX: 50 });
    assert.equal(view.selectionVisible, false);
    mouse("mousemove", 20, 1, container, { movementX: -50 });
    assert.equal(view.selectionVisible, false);
    mouse("mouseup", 120, 0);
    const box = view.refs.selectionBox;
    const before = box.getBoundingClientRect();
    mouse("mousedown", 70);
    mouse("mousemove", 72, 1, container, { y: 70, movementX: 10 });
    assert.equal(box.getBoundingClientRect().left, before.left);
    mouse("mouseup", 77, 0, window, { y: 68 });
    const after = box.getBoundingClientRect();
    assert.equal(after.left, before.left + 7);
    assert.equal(after.top, before.top - 2);
    assert.equal(after.width, before.width);
    assert.equal(after.height, before.height);
  });

  it("commits the final movement and resize exactly once on release", () => {
    mouse("mousedown", 20);
    mouse("mousemove", 120);
    mouse("mouseup", 120, 0);
    const start = { ...view.selectionStartImg };
    const end = { ...view.selectionEndImg };
    mouse("mousedown", 70);
    mouse("mousemove", 80);
    mouse("mouseup", 90, 0, window);
    assert.ok(Math.abs((view.selectionStartImg.x - start.x) * view.zoom - 20) < 0.1);
    assert.ok(Math.abs((view.selectionEndImg.y - end.y) * view.zoom - 20) < 0.1);
    mouse("mousedown", 140, 1, view.refs.handleSE);
    mouse("mouseup", 170, 0, window);
    assert.ok(Math.abs((view.selectionEndImg.x - end.x) * view.zoom - 50) < 0.1);
    const last = { ...view.selectionEndImg };
    mouse("mouseup", 180, 0, window);
    assert.deepEqual(view.selectionEndImg, last);
  });

  it("applies the last panning delta on release without replaying a move", () => {
    const pan = (type, x, buttons) =>
      container.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          clientX: x,
          clientY: 40,
          movementX: 10,
          button: 2,
          buttons,
        }),
      );
    pan("mousedown", 20, 2);
    pan("mousemove", 30, 2);
    const left = view.translateX;
    pan("mouseup", 45, 0);
    assert.equal(view.translateX, left + 15);
    pan("mousedown", 45, 2);
    pan("mousemove", 55, 2);
    const second = view.translateX;
    pan("mouseup", 55, 0);
    assert.equal(view.translateX, second);
  });

  it("includes the first small right-button movement and reverses exactly before the frame", (t) => {
    const before = { x: view.translateX, y: view.translateY };
    const frames = [];
    t.mock.method(view.window, "requestAnimationFrame", (cb) => frames.push(cb) - 1);
    mouse("mousedown", 40, 2, container, { button: 2 });
    mouse("mousemove", 42, 2, window, { y: 43, movementX: 200 });
    assert.equal(view.translateX, before.x);
    assert.equal(view.translateY, before.y);
    assert.equal(view.auto, true);
    mouse("mousemove", 45, 2, window, { y: 44 });
    assert.equal(view.translateX, before.x + 5);
    assert.equal(view.translateY, before.y + 4);
    mouse("mousemove", 45, 2, window, { y: 44, movementX: 100 });
    assert.equal(view.translateX, before.x + 5);
    mouse("mouseup", 40, 0, window, { button: 2 });
    assert.equal(view.translateX, before.x);
    assert.equal(view.translateY, before.y);
    assert.equal(frames.length, 1);
    frames[0](100);
    assert.equal(view.renderedTransform.translateX, before.x);
    assert.equal(view.renderedTransform.translateY, before.y);
  });

  it("retires the selection grip when another tab covers a nonfocused split", () => {
    const owner = lumine.workspace.paneForItem(item);
    const other = owner.splitRight({ activate: true, items: [lumine.workspace.buildTextEditor()] });
    const replacement = lumine.workspace.buildTextEditor();
    try {
      mouse("mousedown", 20);
      mouse("mousemove", 120);
      mouse("mouseup", 120, 0);
      mouse("mousedown", 120, 1, view.refs.handleSE);
      assert.equal(view.mouseHandler.resizing, true);
      assert.ok(lumine.workspace.getActivePane() === other);
      const end = { ...view.selectionEndImg };
      owner.activateItem(replacement, { activatePane: false });
      assert.ok(lumine.workspace.getActivePane() === other);
      assert.equal(view.mouseHandler.resizing, false);
      mouse("mousemove", 180, 1, window);
      assert.deepEqual(view.selectionEndImg, end);
    } finally {
      replacement.destroy();
      other.destroy();
    }
  });

  for (const end of ["blur", "lost release", "tab change"]) {
    it(`stops right-button panning on ${end} and leaves the next view's menu alone`, async () => {
      container.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 2, buttons: 2 }),
      );
      mouse("mousemove", 60, 2);
      assert.equal(container.classList.contains("grabbing"), true);
      const before = view.translateX;
      if (end === "blur") window.dispatchEvent(new Event("blur"));
      const other = end === "tab change" ? await lumine.workspace.open() : null;
      try {
        mouse("mousemove", 110, end === "lost release" ? 0 : 2, window);
        assert.equal(view.translateX, before);
        assert.equal(view.mouseHandler.panning, false);
        assert.equal(container.classList.contains("grabbing"), false);
        const event = new MouseEvent("contextmenu", { cancelable: true, button: 2 });
        window.dispatchEvent(event);
        assert.equal(event.defaultPrevented, false);
      } finally {
        other?.destroy();
      }
    });
  }

  for (const gesture of ["selecting", "moving", "resizing"]) {
    for (const end of ["blur", "lost release"]) {
      it(`stops ${gesture} on ${end} and leaves the last rectangle in place`, () => {
        mouse("mousedown", 20);
        mouse("mousemove", 120);
        if (gesture !== "selecting") {
          mouse("mouseup", 120, 0);
          mouse("mousedown", 60, 1, gesture === "resizing" ? view.refs.handleSE : container);
          mouse("mousemove", 80);
        }
        assert.equal(view.mouseHandler[gesture], true);
        const start = { ...view.selectionStartImg };
        const finish = { ...view.selectionEndImg };
        if (end === "blur") window.dispatchEvent(new FocusEvent("blur"));
        mouse("mousemove", 180, end === "blur" ? 1 : 0);
        assert.equal(view.mouseHandler[gesture], false);
        assert.deepEqual(view.selectionStartImg, start);
        assert.deepEqual(view.selectionEndImg, finish);
        assert.equal(view.selectionVisible, true);
      });
    }
  }
});
