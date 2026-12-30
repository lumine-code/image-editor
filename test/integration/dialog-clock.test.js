const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("lumine");

describe("Image preview dialog window ownership", () => {
  let extra, preview;

  beforeEach(async () => {
    extra = await lumine.workspace.openEditorWindow({ show: false });
  });

  afterEach(async () => {
    preview?.cleanup();
    await lumine.workspace.discardEditorWindows();
  });

  function sourceImage() {
    const document = extra.getDocument();
    const source = document.createElement("canvas");
    source.width = source.height = 2;
    source.naturalWidth = source.naturalHeight = 2;
    return source;
  }

  function createPreview(renderPreview = mock.fn(), resizePreview) {
    const document = extra.getDocument();
    preview = require("../../lib/dialogs").forDocument(document).createPreviewPanel({
      sourceImage: sourceImage(),
      renderPreview,
      resizePreview,
    });
    document.body.append(preview.container);
    return renderPreview;
  }

  it("uses the configured fraction step before assigning the initial value", () => {
    const dialogs = require("../../lib/dialogs").forDocument(extra.getDocument());
    const { slider, valueLabel } = dialogs.createSliderControl({
      label: "Strength",
      min: 0.1,
      max: 3,
      default: 1,
      step: 0.1,
    });
    assert.equal(slider.valueAsNumber, 1);
    assert.equal(valueLabel.textContent, "1");
  });

  it("uses the preview document's resize observer and preview clock", (t) => {
    const window = extra.getDOMWindow();
    const resize = t.mock.method(window, "ResizeObserver");
    const timer = t.mock.method(window, "setTimeout");
    createPreview();
    preview.schedulePreview([3]);
    assert.ok(resize.mock.callCount() > 0);
    assert.ok(timer.mock.callCount() > 0);
  });

  it("keeps the first deadline through a stream and renders the newest values", (t) => {
    const window = extra.getDOMWindow();
    const render = createPreview();
    preview.renderNow([0]);
    const callbacks = [];
    t.mock.method(window, "setTimeout", (callback, delay) => {
      assert.equal(delay, 60);
      callbacks.push(callback);
      return 1; // Allow a later timer to reuse a cancelled handle.
    });
    const clear = t.mock.method(window, "clearTimeout", () => {});

    for (let value = 1; value <= 8; value++) preview.schedulePreview([value]);
    assert.equal(callbacks.length, 1);
    assert.equal(clear.mock.callCount(), 0);
    callbacks[0]();
    assert.deepEqual(render.mock.calls.at(-1).arguments[2], [8]);
    preview.schedulePreview([9]);
    preview.refreshSource([10]);
    assert.equal(clear.mock.callCount(), 1);
    preview.schedulePreview([11]);
    preview.schedulePreview([12]);
    assert.equal(callbacks.length, 3);
    callbacks[1]();
    assert.equal(render.mock.callCount(), 3);
    callbacks[2]();
    assert.deepEqual(
      render.mock.calls.map(({ arguments: args }) => args[2]),
      [[0], [8], [10], [12]],
    );
  });

  it("refits rendered output once per size and consumes pending changes on resize or reload", (t) => {
    const window = extra.getDOMWindow();
    const observer = t.mock.method(window, "ResizeObserver");
    const timer = t.mock.method(window, "setTimeout");
    const clear = t.mock.method(window, "clearTimeout");
    const refit = t.mock.fn();
    const render = createPreview(t.mock.fn(), refit);
    const resized = observer.mock.calls.at(-1).arguments[0];
    preview.container.style.cssText = "width: 320px; height: 240px";
    assert.equal(preview.container.clientWidth, 320);
    preview.renderNow([1]);
    resized();
    assert.equal(render.mock.callCount(), 1);
    assert.equal(refit.mock.callCount(), 0);

    preview.container.style.width = "400px";
    resized();
    resized();
    assert.equal(preview.canvas.width, 384);
    assert.equal(refit.mock.callCount(), 1);
    assert.equal(render.mock.callCount(), 1);

    preview.schedulePreview([2]);
    const pending = timer.mock.calls.at(-1);
    resized();
    assert.equal(render.mock.callCount(), 1);
    preview.container.style.height = "300px";
    resized();
    globalThis.assertCalledWith(clear, pending.result);
    pending.arguments[0]();
    assert.deepEqual(render.mock.calls.at(-1).arguments[2], [2]);
    assert.equal(render.mock.callCount(), 2);

    preview.schedulePreview([3]);
    const superseded = timer.mock.calls.at(-1);
    const previous = preview.sourceCanvas;
    preview.refreshSource();
    globalThis.assertCalledWith(clear, superseded.result);
    superseded.arguments[0]();
    resized();
    assert.ok(preview.sourceCanvas !== previous, "Reload should replace the preview source");
    assert.deepEqual(render.mock.calls.at(-1).arguments[2], [3]);
    assert.equal(render.mock.callCount(), 3);
    assert.equal(refit.mock.callCount(), 1);
  });

  it("updates only for a changed image selection and disables Apply outside the image", (t) => {
    const window = extra.getDOMWindow();
    const document = extra.getDocument();
    const emitter = new Emitter();
    const apply = t.mock.fn();
    const renderPreview = t.mock.fn();
    let area = { hasSelection: true, left: 0, top: 0, width: 1, height: 1 };
    const dialogs = require("../../lib/dialogs").forDocument(document);
    preview = dialogs.showAdjustmentDialog(
      "Test",
      [{ label: "Amount", min: 0, max: 10, step: 1, default: 1 }],
      () => area && { ...area },
      apply,
      emitter,
      { sourceImage: sourceImage(), renderPreview },
    );
    const button = preview.dialogElement.querySelector(".btn-primary");
    const timer = t.mock.method(window, "setTimeout");
    document.dispatchEvent(new window.MouseEvent("mouseup"));
    emitter.emit("selection-visibility-changed");
    emitter.emit("did-change-selection");
    assert.equal(timer.mock.callCount(), 0);
    assert.equal(renderPreview.mock.callCount(), 1);

    area.left = 1;
    emitter.emit("did-change-selection");
    assert.equal(timer.mock.callCount(), 1);
    emitter.emit("did-load");
    assert.equal(renderPreview.mock.calls.at(-1).arguments[3].left, 1);
    area = null;
    emitter.emit("did-change-selection");
    assert.equal(button.disabled, true);
    assert.match(preview.dialogElement.textContent, /does not overlap/);
    button.click();
    assert.equal(apply.mock.callCount(), 0);
    emitter.emit("did-load");
    assert.equal(renderPreview.mock.calls.at(-1).arguments[3], null);

    area = { hasSelection: false, left: 0, top: 0, width: 2, height: 2 };
    emitter.emit("selection-visibility-changed");
    assert.equal(button.disabled, false);
    assert.match(preview.dialogElement.textContent, /entire image/);
    button.click();
    assert.equal(apply.mock.callCount(), 1);
    assert.equal(emitter.listenerCountForEventName("did-change-selection"), 0);
  });

  it("tracks primary movement only during a header drag in the owning window", (t) => {
    const window = extra.getDOMWindow();
    const document = extra.getDocument();
    const listen = t.mock.method(window, "addEventListener");
    preview = require("../../lib/dialogs").forDocument(document).createDraggableDialog("Move");
    const { dialogElement, titleElement, bodyElement } = preview;
    document.body.append(dialogElement);
    const mouse = (target, type, clientX, buttons, button = 0) =>
      target.dispatchEvent(
        new window.MouseEvent(type, { bubbles: true, button, buttons, clientX }),
      );
    const moves = () => listen.mock.calls.filter(({ arguments: args }) => args[0] === "mousemove");
    mouse(bodyElement, "mousedown", 0, 1);
    mouse(titleElement, "mousedown", 0, 2, 2);
    assert.equal(moves().length, 0);
    mouse(titleElement, "mousedown", 10, 1);
    assert.equal(moves().length, 1);
    const signal = moves().at(-1).arguments[2].signal;
    mouse(window, "mousemove", 20, 1);
    const start = dialogElement.getBoundingClientRect().left;
    mouse(window, "mouseup", 30, 1, 2);
    assert.equal(signal.aborted, false);
    bodyElement.addEventListener("mouseup", (event) => event.stopPropagation());
    mouse(bodyElement, "mouseup", 45, 0);
    assert.equal(signal.aborted, true);
    assert.equal(dialogElement.getBoundingClientRect().left - start, 25);

    for (const stop of [
      () => mouse(window, "mousemove", 70, 0),
      () => window.dispatchEvent(new window.Event("blur")),
      () => preview.cleanup(),
    ]) {
      mouse(titleElement, "mousedown", 45, 1);
      const current = moves().at(-1).arguments[2].signal;
      assert.equal(current.aborted, false);
      stop();
      assert.equal(current.aborted, true);
      mouse(window, "mousemove", 80, 1);
      assert.equal(dialogElement.getBoundingClientRect().left - start, 25);
    }
    mouse(titleElement, "mousedown", 0, 1);
    assert.equal(moves().length, 4);
  });

  it("ignores an already queued preview after cleanup", (t) => {
    const callbacks = [];
    for (const target of [window, extra.getDOMWindow()]) {
      t.mock.method(target, "setTimeout", (callback) => {
        callbacks.push(callback);
        return callbacks.length;
      });
      t.mock.method(target, "clearTimeout", () => {});
    }
    const render = createPreview();
    preview.schedulePreview([3]);
    const callback = callbacks.at(-1);
    preview.cleanup();
    callback();
    assert.equal(render.mock.callCount(), 0);
  });

  it("releases the preview when its presentation unloads", (t) => {
    const window = extra.getDOMWindow();
    const resize = t.mock.method(window, "ResizeObserver");
    createPreview();
    const observer = resize.mock.calls.at(-1)?.result;
    if (!observer) {
      assert.fail("The preview did not create an observer in its owning window");
      return;
    }
    const disconnect = t.mock.method(observer, "disconnect");
    window.dispatchEvent(new window.Event("unload"));
    assert.equal(disconnect.mock.callCount(), 1);
  });
});
