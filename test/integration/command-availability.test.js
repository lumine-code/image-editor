const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const withAvailability = require("../../lib/command-availability");

describe("image command availability", () => {
  it("checks loaded pixels, selection, read-only state and history without doing image work", (t) => {
    const element = document.createElement("div");
    const view = {
      loaded: false,
      readOnly: false,
      selectionVisible: false,
      historyManager: { canUndo: () => false, canRedo: () => false },
    };
    const handler = t.mock.fn();
    const actions = [
      "crop-to-selection",
      "copy-selection",
      "invert-colors",
      "zoom-to-selection",
      "undo",
      "redo",
    ];
    const lease = lumine.commands.add(
      element,
      withAvailability(
        view,
        Object.fromEntries(actions.map((name) => ["image-editor:" + name, handler])),
      ),
    );
    const available = (name) => lumine.commands.canDispatch(element, "image-editor:" + name);
    try {
      assert.equal(available("invert-colors"), false);
      view.loaded = true;
      assert.equal(available("invert-colors"), true);
      assert.equal(available("crop-to-selection"), false);
      assert.equal(available("copy-selection"), true);
      view.selectionVisible = true;
      assert.equal(available("crop-to-selection"), true);
      view.readOnly = true;
      assert.equal(available("crop-to-selection"), false);
      assert.equal(available("copy-selection"), false);
      assert.equal(available("zoom-to-selection"), true);
      assert.equal(available("undo"), false);
      view.historyManager.canUndo = () => true;
      assert.equal(available("undo"), true);
      assert.equal(available("redo"), false);
      assert.equal(handler.mock.callCount(), 0);
      view._destroyed = true;
      assert.equal(available("copy-selection"), false);
    } finally {
      lease.dispose();
    }
  });
  it("rejects direct crop and canvas mutation before touching pixels in a read-only view", (t) => {
    const View = require("../../lib/view");
    const view = Object.create(View.prototype);
    view.readOnly = true;
    view.runImageOperation = t.mock.fn();
    view.cropToSelection();
    view.resizeCanvasToSelection();
    assert.equal(view.runImageOperation.mock.callCount(), 0);
  });
});
