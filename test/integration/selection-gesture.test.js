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
