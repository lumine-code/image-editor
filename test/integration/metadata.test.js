const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("image metadata", () => {
  let pack, image;
  const rows = (item) => item.getMetadata().flatMap((section) => section.rows);

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    pack = await lumine.packages.activatePackage("image-editor");
    image = await lumine.workspace.open(path.join(__dirname, "../../spec", "fixtures/sample.png"));
    await conditionPromise(() => image.editorView?.loaded);
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("image-editor");
  });

  it("reports current shared pixels after an unsaved resize and retires subscriptions", async (t) => {
    const copy = image.copy();
    const changed = t.mock.fn();
    const lease = copy.onDidChangeMetadata(changed);
    try {
      assert.equal(rows(copy).find((row) => row.id === "width").value, 2);
      image.view.resizeImage(4, 3);
      await conditionPromise(() => rows(copy).find((row) => row.id === "width")?.value === 4);
      assert.equal(rows(copy).find((row) => row.id === "height").value, 3);
      assert.deepEqual(
        rows(copy).find((row) => row.id === "rgba-size"),
        {
          id: "rgba-size",
          label: "RGBA buffer estimate",
          value: 48,
          format: "bytes",
        },
      );
      assert.ok(changed.mock.callCount() > 0);
      lease.dispose();
      changed.mock.resetCalls();
      image.document.emitter.emit("did-change-history");
      assert.equal(changed.mock.callCount(), 0);
    } finally {
      lease.dispose();
      copy.destroy();
    }
  });

  it("handles images without paths and respects cancellation", () => {
    const ImageEditor = image.constructor;
    const temporary = ImageEditor.fromDataUrl("data:image/png;base64,", "Untitled image");
    try {
      temporary.document.publishPixels({ width: 12, height: 8 });
      assert.equal(temporary.getPath(), null);
      assert.equal(rows(temporary).find((row) => row.id === "width").value, 12);
      assert.equal(rows(temporary).find((row) => row.id === "format").value, "PNG");
      const controller = new AbortController();
      controller.abort();
      assert.throws(() => temporary.getMetadata({ signal: controller.signal }));
    } finally {
      temporary.destroy();
    }
  });

  it("owns each metadata service edge and disables the retained action without one", async (t) => {
    const main = pack.mainModule;
    const first = { showForItem: t.mock.fn(async () => {}) };
    const second = { showForItem: t.mock.fn(async () => {}) };
    const firstLease = main.consumeMetadata(first);
    const secondLease = main.consumeMetadata(second);
    firstLease.dispose();
    await main.showMetadata(image);
    assert.equal(first.showForItem.mock.callCount(), 0);
    assert.deepEqual(
      second.showForItem.mock.calls.map((call) => call.arguments),
      [[image, { focus: true }]],
    );
    secondLease.dispose();
    assert.equal(lumine.commands.canDispatch(image.element, "image-editor:show-properties"), false);
  });
});
