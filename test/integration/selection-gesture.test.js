const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Image selection gestures", () => {
  let item, view, container;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage(path.resolve(__dirname, "../../spec", ".."));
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

  function mouse(type, x, buttons = 1, target = container) {
    const { left, top } = container.getBoundingClientRect();
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        buttons,
        clientX: left + x,
        clientY: top + x,
        movementX: 10,
        movementY: 10,
      }),
    );
  }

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
