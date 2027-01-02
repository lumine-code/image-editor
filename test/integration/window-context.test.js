const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Disposable, ZoomMotion } = require("lumine");

describe("image presentation windows", () => {
  let image;
  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("status-bar");
    await lumine.packages.activatePackage("image-editor");
    image = await lumine.workspace.open(path.join(__dirname, "../../spec", "fixtures/sample.png"));
    await conditionPromise(() => image.view.loaded);
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });

  function mockMotion(t, owner) {
    const media = owner.matchMedia.bind(owner);
    const motion = { matches: false };
    t.mock.method(owner, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? motion : media(query),
    );
    return motion;
  }

  function expectFitted(view) {
    const container = view.refs.imageContainer;
    const zoom = Math.min(
      container.offsetWidth / view.refs.image.naturalWidth,
      container.offsetHeight / view.refs.image.naturalHeight,
    );
    const transform = new view.window.DOMMatrix(
      view.window.getComputedStyle(view.refs.image).transform,
    );
    assert.ok(
      Math.abs(transform.a - zoom) < 0.5 * 10 ** -4,
      `Expected zoom ${zoom} for ${container.offsetWidth}×${container.offsetHeight}, got ${transform.a} with ${view.refs.image.naturalWidth}×${view.refs.image.naturalHeight} image`,
    );
    assert.ok(
      Math.abs(transform.e - (container.offsetWidth - view.refs.image.naturalWidth * zoom) / 2) <
        0.5 * 10 ** -3,
    );
    assert.ok(
      Math.abs(transform.f - (container.offsetHeight - view.refs.image.naturalHeight * zoom) / 2) <
        0.5 * 10 ** -3,
    );
  }

  it("finishes a deferred filter after its source window is attached and closed", async (t) => {
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(image));
    const view = image.view;
    const frames = [];
    t.mock.method(extra.getDOMWindow(), "requestAnimationFrame", (callback) =>
      frames.push(callback),
    );
    t.mock.method(extra.getDOMWindow(), "cancelAnimationFrame", () => {});
    const apply = t.mock.fn();
    view.runFilterOperation({ apply, defer: true });
    assert.equal(view.filterInProgress, true);
    frames.shift()();
    const lateFrame = frames.shift();
    await lumine.workspace.attachWindow(extra);
    lateFrame();
    await conditionPromise(() => apply.mock.callCount() === 1);
    assert.equal(view.filterInProgress, false);
    assert.equal(view.deferredFilterRun, null);
  });

  it("animates zoom using the clock of the image's current window", async (t) => {
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(image));
    const view = image.view;
    const domWindow = extra.getDOMWindow();
    mockMotion(t, domWindow);
    view.element.style.height = "300px";
    view.disableAutoZoom();
    view.zoom = 1;
    view.updateTransform({ immediate: true });
    assert.ok(view.element.offsetHeight > 0);
    const frames = [];
    t.mock.method(window.performance, "now", () => 20000);
    t.mock.method(domWindow.performance, "now", () => 100);
    t.mock.method(domWindow, "requestAnimationFrame", (callback) => frames.push(callback));
    t.mock.method(domWindow, "cancelAnimationFrame", () => {});
    const render = t.mock.method(view, "_renderTransform");
    const controls = t.mock.method(view, "_syncZoomControls");
    view.zoom = 1.5;
    view.updateTransform();
    view.zoom = 2;
    view.updateTransformSmooth(120);
    assert.equal(frames.length, 1);
    frames[0](99);
    const transform = () => new domWindow.DOMMatrix(view.refs.image.style.transform);
    assert.equal(transform().a, 1);
    assert.equal(render.mock.callCount(), 0);
    assert.equal(frames.length, 2);
    frames[1](160);
    assert.ok(transform().a > 1);
    assert.ok(transform().a < 2);
    assert.equal(frames.length, 3);
    frames[2](220);
    assert.equal(transform().a, 2);
    assert.equal(render.mock.callCount(), 2);
    assert.equal(controls.mock.callCount(), 1);
    assert.equal(view.transformFrame.pending, false);
  });

  it("resumes a pending transform after a cancelled transfer and ignores the old frame", (t) => {
    const view = image.view;
    view.disableAutoZoom();
    view.updateTransform({ immediate: true });
    const previous = view.renderedTransform;
    const frames = [];
    t.mock.method(view.window, "requestAnimationFrame", (callback) => frames.push(callback) - 1);
    const cancel = t.mock.method(view.window, "cancelAnimationFrame", () => {});
    view.translateX += 27;
    view.updateTransform();
    const state = view.prepareWindowChange();
    globalThis.assertCalledWith(cancel, 0);
    view.cancelWindowChange({ state });
    frames[0](100);
    assert.equal(view.renderedTransform, previous);
    assert.equal(view.transformFrame.pending, true);
    frames[1](116);
    assert.equal(view.renderedTransform.translateX, view.translateX);
    assert.equal(view.transformFrame.pending, false);
  });

  it("advances wheel zoom when pulses repeatedly arrive after the frame timestamp", (t) => {
    const view = image.view;
    let time = 100;
    const frames = [];
    const owner = view.window;
    view.element.style.height = "300px";
    view.disableAutoZoom();
    view.zoom = 1;
    view.updateTransform({ immediate: true });
    const motion = mockMotion(t, owner);
    t.mock.method(owner.performance, "now", () => time);
    t.mock.method(owner, "requestAnimationFrame", (callback) => frames.push(callback));
    t.mock.method(owner, "cancelAnimationFrame", () => {});
    const container = view.refs.imageContainer;
    const ctrlKey = lumine.config.get("image-editor.switchZoomAndNavigation");
    for (let i = 0; i < 10; i++) {
      const event = new owner.WheelEvent("wheel", {
        deltaY: -10,
        clientX: 120,
        clientY: 72,
        ctrlKey,
        bubbles: true,
        cancelable: true,
      });
      container.dispatchEvent(event);
      assert.ok(event.defaultPrevented);
      assert.ok(view.transformMotion instanceof ZoomMotion);
      assert.equal(view.transformMotion.endTime, time + ZoomMotion.duration);
      assert.equal(frames.length, 1);
      const before = view.renderedTransform.zoom;
      frames.shift()(time - 1);
      if (i > 0) assert.ok(view.renderedTransform.zoom > before);
      time += 8;
    }
    assert.ok(Math.abs(view.zoom - 1.2) < 1e-12, "Ten short pulses give one notch");
    frames.shift()(view.transformMotion.endTime);
    assert.equal(view.renderedTransform.zoom, view.zoom);
    assert.equal(view.transformFrame.pending, false);
    time += ZoomMotion.duration + 20;
    view.zoomIn();
    frames.shift()(time + 8);
    assert.notEqual(view.renderedTransform.zoom, view.zoom);
    motion.matches = true;
    frames.shift()(time + 16);
    assert.equal(view.renderedTransform.zoom, view.zoom);
    assert.equal(view.transformFrame.pending, false);
    time += 20;
    view.zoomOut();
    frames.shift()(time);
    assert.equal(view.renderedTransform.zoom, view.zoom);
    assert.equal(view.transformFrame.pending, false);
  });

  it("coalesces opposite wheel pulses before paint and interrupts a pan at its displayed position", (t) => {
    const view = image.view;
    const owner = view.window;
    mockMotion(t, owner);
    view.element.style.cssText = "position:absolute;width:700px;height:500px";
    view.disableAutoZoom();
    view.zoom = 1;
    view.translateX = view.translateY = 0;
    view.updateTransform({ immediate: true });
    const frames = [];
    let now = 120;
    t.mock.method(owner.performance, "now", () => now);
    t.mock.method(owner, "requestAnimationFrame", (fn) => frames.push(fn));
    t.mock.method(owner, "cancelAnimationFrame", () => {});
    const container = view.refs.imageContainer;
    const ctrlKey = lumine.config.get("image-editor.switchZoomAndNavigation");
    for (const deltaY of [-100, 100]) {
      container.dispatchEvent(
        new owner.WheelEvent("wheel", {
          clientX: 120,
          clientY: 72,
          deltaY,
          ctrlKey,
          bubbles: true,
          cancelable: true,
        }),
      );
      now += 2;
    }
    assert.equal(frames.length, 1);
    frames.shift()(now);
    assert.deepEqual(view.renderedTransform, { translateX: 0, translateY: 0, zoom: 1 });
    assert.ok(!view.transformFrame.pending);

    // A pure pan changes both the target and the displayed offset at constant scale.
    view.scrollRight();
    const target = view.translateX;
    frames.shift()(now + ZoomMotion.duration / 2);
    const shown = view.renderedTransform;
    assert.ok(target < shown.translateX && shown.translateX < 0);
    assert.equal(shown.zoom, 1);
    view.interruptSmoothTransform();
    frames.shift()(now + ZoomMotion.duration);
    assert.equal(view.translateX, shown.translateX);
    assert.ok(view.renderedTransform === shown);
    assert.ok(!view.transformFrame.pending);
  });

  it("keeps the pixel under a moving zoom pivot through reversals and a switch to reduced motion", async (t) => {
    const view = image.view;
    const owner = view.window;
    const motion = mockMotion(t, owner);
    view.element.style.cssText = "position:absolute;width:700px;height:500px;top:0;left:0";
    view.disableAutoZoom();
    view.zoom = 1;
    view.translateX = view.translateY = 0;
    view.updateTransform({ immediate: true });
    const container = view.refs.imageContainer;
    const rect = container.getBoundingClientRect();
    assert.ok(rect.width > 400 && rect.height > 200);
    const ctrlKey = lumine.config.get("image-editor.switchZoomAndNavigation");
    const frames = [];
    let time = 100;
    t.mock.method(owner.performance, "now", () => time);
    t.mock.method(owner, "requestAnimationFrame", (fn) => frames.push(fn));
    t.mock.method(owner, "cancelAnimationFrame", () => {});
    function advance(ms) {
      assert.equal(frames.length, 1);
      time += ms;
      frames.shift()(time);
    }
    function pulse(clientX, clientY, deltaY) {
      const x = clientX - rect.left,
        y = clientY - rect.top;
      const shown = view.renderedTransform;
      const u = (x - shown.translateX) / shown.zoom;
      const v = (y - shown.translateY) / shown.zoom;
      const event = new owner.WheelEvent("wheel", {
        ctrlKey,
        clientX,
        clientY,
        deltaY,
        bubbles: true,
        cancelable: true,
      });
      container.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      return () => {
        const m = new owner.DOMMatrix(view.refs.image.style.transform);
        assert.ok(Math.abs(m.e + u * m.a - x) < 0.01, "horizontal pivot moved");
        assert.ok(Math.abs(m.f + v * m.d - y) < 0.01, "vertical pivot moved");
      };
    }
    const first = pulse(110, 120, -100);
    advance(18);
    first();
    assert.ok(view.renderedTransform.zoom > 1 && view.renderedTransform.zoom < 1.2);
    const second = pulse(390, 175, -100);
    assert.ok(Math.abs(view.zoom - 1.44) < 1e-12);
    advance(20);
    second();
    const back = pulse(160, 150, 100);
    advance(12);
    back();
    motion.matches = true;
    advance(8);
    back();
    assert.equal(frames.length, 0);
    assert.equal(view.renderedTransform.zoom, view.zoom);
    const small = pulse(110, 130, 0.25);
    advance(16);
    small();
    assert.ok(view.zoom < 1.2 && view.zoom > 1.199);
    assert.equal(frames.length, 0);
  });

  it("changes the pivot at the zoom cap without moving the original deadline", (t) => {
    const view = image.view;
    mockMotion(t, window);
    view.element.style.cssText = "position:absolute;width:700px;height:500px";
    view.disableAutoZoom();
    view.zoom = 90;
    view.translateX = view.translateY = 0;
    view.updateTransform({ immediate: true });
    const frames = [];
    let time = 10;
    t.mock.method(window.performance, "now", () => time);
    t.mock.method(window, "requestAnimationFrame", (fn) => frames.push(fn));
    t.mock.method(window, "cancelAnimationFrame", () => {});
    const { left, top } = view.refs.imageContainer.getBoundingClientRect();
    const zoom = (x) =>
      view.zoomToMousePosition(
        view.zoom * 1.2,
        { clientX: left + x, clientY: top + 100 },
        { smooth: true },
      );
    zoom(100);
    const end = view.transformMotion.endTime;
    time += 12;
    frames.shift()(time);
    const shown = view.renderedTransform;
    const u = (400 - shown.translateX) / shown.zoom;
    zoom(400);
    frames.shift()(end);
    assert.equal(view.renderedTransform.zoom, 100);
    assert.ok(Math.abs(view.renderedTransform.translateX + u * 100 - 400) < 1e-8);
    assert.equal(view.transformFrame.pending, false);
    zoom(200);
    assert.equal(frames.length, 0);
  });

  it("anchors a center command on the current interpolation after a mouse zoom", (t) => {
    const view = image.view;
    mockMotion(t, window);
    view.element.style.cssText = "position:absolute;width:700px;height:500px";
    view.disableAutoZoom();
    view.zoom = 1;
    view.translateX = view.translateY = 0;
    view.updateTransform({ immediate: true });
    const frames = [];
    let time = 10;
    t.mock.method(window.performance, "now", () => time);
    t.mock.method(window, "requestAnimationFrame", (fn) => frames.push(fn));
    t.mock.method(window, "cancelAnimationFrame", () => {});
    view.zoomToMousePosition(2, { clientX: 80, clientY: 100 }, { smooth: true });
    time += 16;
    frames.shift()(time);
    const shown = view.renderedTransform;
    const cx = view.refs.imageContainer.offsetWidth / 2,
      cy = view.refs.imageContainer.offsetHeight / 2;
    const u = (cx - shown.translateX) / shown.zoom,
      v = (cy - shown.translateY) / shown.zoom;
    view.zoomToCenterPoint(3, { smooth: true });
    frames.shift()(time + 150);
    assert.ok(Math.abs(view.translateX + u * view.zoom - cx) < 1e-8);
    assert.ok(Math.abs(view.translateY + v * view.zoom - cy) < 1e-8);
  });

  it("filters small previews and aligns a centered native-resolution image before painting", async () => {
    const view = image.view;
    const { image: img, imageContainer } = view.refs;
    view.element.style.cssText = "position:absolute;width:401px;height:321px;top:0;left:0";
    imageContainer.style.cssText = "flex:none;width:401px;height:257px";
    assert.ok(imageContainer.offsetWidth > 0 && imageContainer.offsetHeight > 0);
    view.disableAutoZoom();
    view.zoom = 0.25;
    view.updateTransform({ immediate: true });
    assert.equal(view.window.getComputedStyle(img).imageRendering, "auto");

    const ratio = view.window.devicePixelRatio;
    view.zoom = 1 / ratio;
    view.translateX = -13.5 / ratio;
    view.translateY = 7.5 / ratio;
    view.updateTransform({ immediate: true });
    view.zoomToCenterPoint(1 / ratio, { smooth: true });
    const aligned = (n) => Math.abs(n * ratio - Math.round(n * ratio)) < 1e-6;
    // The animation must already target the same grid as its final frame.
    assert.ok(aligned(view.translateX) && aligned(view.translateY));
    await conditionPromise(() => !view.transformFrame.pending, "native zoom settled");
    const matrix = new view.window.DOMMatrix(img.style.transform);
    assert.ok(Math.abs(matrix.e - view.translateX) < 0.001);
    assert.ok(Math.abs(matrix.f - view.translateY) < 0.001);
    assert.ok(Math.abs(matrix.a * ratio - 1) < 0.001);
    assert.ok(view.refs.image === img, "preserved the decoded image");
  });

  it("chooses layer promotion by source dimensions and keeps it stable during zoom", () => {
    const { viewport, refs } = image.view;
    for (const [width, height, hint] of [
      [4096, 2048, "transform"],
      [4095, 2048, ""],
      [4094, 2048, ""],
      [4096, 2047, ""],
      [7680, 4320, "transform"],
    ]) {
      viewport.setImageSize(width, height);
      for (const scale of [0.25, 1, 0.5]) {
        viewport._renderTransform(0, 0, scale);
        assert.equal(refs.image.style.willChange, hint);
      }
    }
  });

  it("keeps the original mouse pivot when a wheel pulse lands on native scale", () => {
    const view = image.view;
    view.element.style.cssText = "position:absolute;width:401px;height:321px;top:0;left:0";
    const rect = view.refs.imageContainer.getBoundingClientRect();
    assert.ok(rect.width > 0 && rect.height > 0);
    const native = 1 / view.window.devicePixelRatio;
    view.disableAutoZoom();
    view.zoom = native * 2;
    view.translateX = 0;
    view.translateY = 0;
    view.updateTransform({ immediate: true });
    view.zoomToMousePosition(native, { clientX: rect.left + 101, clientY: rect.top + 77 });
    assert.ok(Math.abs(view.translateX - 50.5) < 1e-6);
    assert.ok(Math.abs(view.translateY - 38.5) < 1e-6);
  });

  it("fits resized image bounds before paint, without waiting for another animation frame", async () => {
    lumine.config.set("image-editor.autoZoomLimit", false);
    const view = image.view;
    view.element.style.height = "300px";
    const container = view.refs.imageContainer;
    Object.assign(container.style, { flex: "none", width: "160px", height: "100px" });
    view.zoomToFit();
    await conditionPromise(() => view.renderedTransform?.zoom === 50);
    const resized = new Promise((resolve) => {
      const observer = new ResizeObserver(() => {
        if (container.offsetWidth !== 80) return;
        expectFitted(view);
        observer.disconnect();
        resolve();
      });
      observer.observe(container);
    });
    container.style.width = "80px";
    await resized;
  });

  it("fits the adopted image to its attached pane before the transfer completes", async () => {
    lumine.config.set("image-editor.autoZoomLimit", false);
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(image));
    const view = image.view;
    view.element.style.height = "300px";
    Object.assign(view.refs.imageContainer.style, {
      flex: "none",
      width: "160px",
      height: "100px",
    });
    await conditionPromise(() => view.renderedTransform?.zoom === 50);
    view.refs.imageContainer.style.width = "80px";
    await lumine.workspace.attachWindow(extra);
    assert.equal(view.document, document);
    expectFitted(view);
  });

  it("uses the last decoded size during adoption while natural dimensions are unavailable", () => {
    lumine.config.set("image-editor.autoZoomLimit", false);
    const view = image.view;
    const { image: img, imageContainer } = view.refs;
    view.element.style.height = "300px";
    Object.assign(imageContainer.style, { flex: "none", width: "160px", height: "100px" });
    view.zoomToFit({ immediate: true });
    assert.equal(view.renderedTransform.zoom, 50);
    imageContainer.style.width = "80px";
    Object.defineProperties(img, {
      naturalWidth: { configurable: true, value: 0 },
      naturalHeight: { configurable: true, value: 0 },
    });
    try {
      view.didChangeWindow();
    } finally {
      delete img.naturalWidth;
      delete img.naturalHeight;
    }
    expectFitted(view);
  });

  it("keeps a manual viewport, including a pending pan, when its pane is attached", async () => {
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(image));
    const view = image.view;
    view.disableAutoZoom();
    view.zoom = 2;
    view.translateX = 17;
    view.translateY = 23;
    view.updateTransform();
    await lumine.workspace.attachWindow(extra);
    const transform = new DOMMatrix(getComputedStyle(view.refs.image).transform);
    assert.equal(view.auto, false);
    assert.equal(transform.a, 2);
    assert.equal(transform.e, 17);
    assert.equal(transform.f, 23);
  });

  it("keeps the same pixels, view and document while rebinding pointer input to its new window", async (t) => {
    const view = image.view;
    const element = lumine.views.getView(image);
    const document = image.document;
    const pixels = view.refs.image.naturalWidth;
    const move = t.mock.method(view.mouseHandler, "handleMouseMove", () => {});
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(image));
    assert.equal(image.view, view);
    assert.equal(image.document, document);
    assert.equal(view.refs.image.naturalWidth, pixels);
    const drag = () =>
      view.refs.imageContainer.dispatchEvent(
        new view.window.MouseEvent("mousedown", { bubbles: true, button: 2, buttons: 2 }),
      );
    drag();
    extra
      .getDocument()
      .body.dispatchEvent(
        new (extra.getDOMWindow().MouseEvent)("mousemove", { bubbles: true, buttons: 2 }),
      );
    assert.equal(move.mock.callCount(), 1);
    window.document.body.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    assert.equal(move.mock.callCount(), 1);
    assert.equal(element.ownerDocument, extra.getDocument());
    await lumine.workspace.attachWindow(extra);
    assert.equal(view.mouseHandler.panning, false);
    drag();
    window.document.body.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 2 }));
    assert.equal(move.mock.callCount(), 2);
    window.dispatchEvent(new MouseEvent("mouseup", { button: 2 }));
  });

  it("routes a detached image's status action through the metadata service", async (t) => {
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(image));
    await conditionPromise(() =>
      extra.getElement().querySelector(".status-image")?.textContent.includes("2x2"),
    );
    const mainTile = lumine.workspace.getMainWindow().getElement().querySelector(".status-image");
    assert.equal(mainTile.style.display, "none");
    const showForItem = t.mock.fn(async () => {});
    const main = lumine.packages.getActivePackage("image-editor").mainModule;
    const lease = main.consumeMetadata({ showForItem });
    try {
      extra.getElement().querySelector(".status-image").click();
      assert.deepEqual(globalThis.callArgs(showForItem), [[image, { focus: true }]]);
      assert.equal(
        showForItem.mock.calls.at(-1).arguments[0].element.ownerDocument,
        extra.getDocument(),
      );
    } finally {
      lease.dispose();
    }
  });

  it("steps through the images in the command's own window", async () => {
    const first = image.getPath();
    const second = path.join(path.dirname(first), "other.png");
    const main = lumine.packages.getActivePackage("image-editor").mainModule;
    const lease = main.consumeTreeViewDirectory({
      listFiles: async () => [first, second],
      onDidChange: () => new Disposable(),
      watchDirectory: () => new Disposable(),
    });
    lumine.config.set("image-editor.scrollCycle", true);
    try {
      const extra = await lumine.workspace.openEditorWindow({ show: false });
      const extraImage = await lumine.workspace.open(second, {
        pane: extra.getEditorContainer().getActivePane(),
      });
      await conditionPromise(
        () =>
          extraImage.view.loaded && extraImage.view.canStepImage(-1) && image.view.canStepImage(1),
      );

      await lumine.commands.dispatch(image.element, "image-editor:next-images-in-visible-panes");
      assert.equal(image.getPath(), second);
      assert.equal(extraImage.getPath(), second);

      await lumine.commands.dispatch(
        extraImage.element,
        "image-editor:previous-images-in-visible-panes",
      );
      assert.equal(extraImage.getPath(), first);
      assert.equal(image.getPath(), second);
    } finally {
      lease.dispose();
    }
  });

  it("opens Save As in the image's window", async (t) => {
    const extra = await lumine.workspace.detachPane(lumine.workspace.paneForItem(image));
    const dialog = t.mock.method(extra, "showSaveDialog", async () => ({ canceled: true }));
    const mainDialog = t.mock.method(lumine.window, "showSaveDialog", async () => ({
      canceled: true,
    }));
    assert.equal(await image.saveAs(), false);
    assert.equal(dialog.mock.callCount(), 1);
    assert.equal(mainDialog.mock.callCount(), 0);
  });

  it("does not ask about shared dirty contents when another image view remains", async (t) => {
    const copy = image.copy();
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    extra.getEditorContainer().getActivePane().activateItem(copy);
    image.setFileState("modified");
    lumine.config.set("core.promptOnCloseDirtyBuffer", true);
    const confirm = t.mock.method(extra, "confirm", async () => 1);
    assert.equal(await extra.close(), true);
    assert.equal(confirm.mock.callCount(), 0);
    assert.equal(image.destroyed, false);
  });
});
