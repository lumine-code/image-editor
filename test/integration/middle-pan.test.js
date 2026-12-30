const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("image editor middle-button panning", () => {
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

  function mouse(target, type, options = {}) {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 1,
      clientX: 160,
      clientY: 140,
      ...options,
    });
    target.dispatchEvent(event);
    return event;
  }

  function middleClick(target = container) {
    assert.equal(mouse(target, "mousedown", { buttons: 4 }).defaultPrevented, true);
    mouse(target, "mouseup");
  }

  function transform() {
    return [view.translateX, view.translateY, view.zoom];
  }

  function twoFrames() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  it("does not latch on a distant middle release without a preceding move", () => {
    mouse(container, "mousedown", { buttons: 4 });
    mouse(window, "mouseup", { clientY: 165 });
    assert.equal(view.mouseHandler.middlePan, null);
    assert.equal(container.classList.contains("middle-autopan"), false);
    assert.equal(view.auto, true);
  });

  it("keeps a held middle drag through another button and never counts time before the drag", (t) => {
    const [x, y] = transform();
    const frames = [];
    t.mock.method(view.window, "requestAnimationFrame", (cb) => frames.push(cb) - 1);
    t.mock.method(view.window, "cancelAnimationFrame", () => {});
    t.mock.method(view.window.performance, "now", () => 100);
    mouse(container, "mousedown", { buttons: 4 });
    mouse(container, "mousedown", { button: 2, buttons: 6 });
    mouse(window, "mouseup", { button: 2, buttons: 4 });
    assert.ok(view.mouseHandler.middlePan, "middle press should still own the gesture");
    mouse(window, "mousemove", { buttons: 4, clientX: 240 });
    const rate = view.mouseHandler.middlePan.velocityX;
    frames.shift()(95);
    assert.equal(view.translateX, x);
    frames.shift()(116);
    assert.equal(view.translateX, x + rate * 0.016);
    assert.equal(view.translateY, y);
    mouse(window, "mouseup", { clientX: 240 });
    assert.equal(view.mouseHandler.middlePan, null);
    frames.shift()(132);
    assert.equal(view.translateX, x + rate * 0.016);
  });

  it("ignores callbacks already queued when the gesture pauses or stops", (t) => {
    middleClick();
    const handler = view.mouseHandler;
    const pan = handler.middlePan;
    const frames = [];
    t.mock.method(pan.window, "requestAnimationFrame", (callback) => frames.push(callback) - 1);
    t.mock.method(pan.window, "cancelAnimationFrame", () => {});
    const before = transform();
    handler.handleMiddlePan({ clientX: 240, clientY: 140 });
    handler.handleMiddlePan({ clientX: 160, clientY: 140 });
    handler.handleMiddlePan({ clientX: 240, clientY: 140 });
    assert.equal(frames.length, 2);
    frames[0](pan.time + 16);
    assert.deepEqual(transform(), before);
    assert.equal(frames.length, 2);
    frames[1](pan.time + 16);
    const moved = transform();
    assert.ok(moved[0] < before[0]);
    assert.equal(frames.length, 3);
    handler.stopMiddlePan();
    frames[2](pan.time + 16);
    assert.deepEqual(transform(), moved);
    assert.equal(frames.length, 3);
  });

  it("autoscrolls from the held pointer position and stops on middle release", async () => {
    const [x, y, zoom] = transform();
    assert.equal(mouse(container, "mousedown", { buttons: 4 }).defaultPrevented, true);
    assert.equal(document.activeElement, view.element);
    mouse(container, "mousemove", { buttons: 4, clientX: 166, clientY: 145 });
    await twoFrames();
    assert.deepEqual(transform(), [x, y, zoom]);
    assert.equal(view.auto, true);

    mouse(window, "mousemove", { buttons: 4, clientX: 240, clientY: 90 });
    await conditionPromise(() => view.translateX < x && view.translateY > y);
    const firstX = view.translateX;
    await conditionPromise(() => view.translateX < firstX);
    assert.equal(view.zoom, zoom);
    assert.equal(view.auto, false);

    mouse(window, "mouseup");
    const stopped = transform();
    mouse(window, "mousemove", { clientX: 260, clientY: 100 });
    await twoFrames();
    assert.deepEqual(transform(), stopped);
    assert.equal(container.classList.contains("middle-autopan"), false);
    container.addEventListener("contextmenu", (event) => event.stopPropagation(), { once: true });
    assert.equal(mouse(container, "contextmenu", { button: 2 }).defaultPrevented, false);
  });

  it("toggles from a short middle click without moving, then pauses at the origin", async () => {
    const [x, y, zoom] = transform();
    middleClick();
    await twoFrames();
    assert.deepEqual(transform(), [x, y, zoom]);
    assert.equal(view.auto, true);
    assert.equal(container.classList.contains("middle-autopan"), true);

    mouse(window, "mousemove", { clientY: 220 });
    await conditionPromise(() => view.translateY < y);
    assert.equal(view.translateX, x);
    assert.equal(view.zoom, zoom);
    mouse(window, "mousemove");
    const paused = transform();
    await twoFrames();
    assert.deepEqual(transform(), paused);

    mouse(window, "mousemove", { clientX: 80 });
    await conditionPromise(() => view.translateX > x);
    middleClick();
    const stopped = transform();
    mouse(window, "mousemove", { clientX: 60 });
    await twoFrames();
    assert.deepEqual(transform(), stopped);
    assert.equal(view.mouseHandler.middlePan, null);
    assert.equal(container.classList.contains("middle-autopan"), false);
  });

  it("stops on Escape, window blur, wheel and window transfer without stealing the toolbar", async () => {
    middleClick();
    mouse(window, "mousemove", { clientX: 240 });
    const start = view.translateX;
    await conditionPromise(() => view.translateX < start);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    view.element.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, true);
    const stopped = transform();
    await twoFrames();
    assert.deepEqual(transform(), stopped);

    middleClick();
    window.dispatchEvent(new Event("blur"));
    assert.equal(view.mouseHandler.middlePan, null);
    middleClick();
    view.prepareWindowChange();
    assert.equal(view.mouseHandler.middlePan, null);

    middleClick();
    const toolbar = view.refs.zoomToFitButton;
    const wheel = new WheelEvent("wheel", { deltaY: -20, bubbles: true, cancelable: true });
    toolbar.dispatchEvent(wheel);
    assert.equal(view.mouseHandler.middlePan, null);
    assert.equal(wheel.defaultPrevented, true);
    assert.ok(view.zoom > stopped[2]);

    middleClick();
    assert.equal(mouse(toolbar, "mousedown", { buttons: 4 }).defaultPrevented, true);
    mouse(toolbar, "mouseup");
    assert.equal(mouse(toolbar, "auxclick").defaultPrevented, true);
    assert.equal(view.mouseHandler.middlePan, null);
    assert.equal(view.zoomMode, "auto");
  });

  it("does not keep panning when another pane becomes active", async () => {
    middleClick();
    const start = view.translateX;
    mouse(window, "mousemove", { clientX: 240 });
    await conditionPromise(() => view.translateX < start);
    const next = await lumine.workspace.open(path.join(path.dirname(item.getPath()), "other.png"), {
      split: "right",
    });
    try {
      assert.equal(lumine.workspace.getActivePaneItem(), next);
      assert.equal(view.mouseHandler.middlePan, null);
      const stopped = transform();
      mouse(window, "mousemove", { clientX: 250 });
      await twoFrames();
      assert.deepEqual(transform(), stopped);
    } finally {
      next.destroy();
    }
  });
});
