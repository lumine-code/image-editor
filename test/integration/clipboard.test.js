const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

describe("image clipboard operations", () => {
  let item, view, write;

  function canvas(color) {
    const source = document.createElement("canvas");
    source.width = 4;
    source.height = 3;
    const ctx = source.getContext("2d");
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 4, 3);
    return source;
  }

  beforeEach(async (t) => {
    window.attachToDOM(lumine.workspace.getElement());
    const { mainModule } = await lumine.packages.activatePackage("image-editor");
    write = t.mock.method(lumine.clipboard, "writeImage", async () => {});
    item = await mainModule.openFromDataUrl(canvas("red").toDataURL(), "Clipboard");
    view = item.view;
    await conditionPromise(() => view.loaded && view.refs.image.complete);
  });

  afterEach(async () => {
    item?.destroy();
    await lumine.packages.deactivatePackage("image-editor");
  });

  async function expectCopy(width, height, rgba) {
    const [bytes] = write.mock.calls.at(-1).arguments;
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    try {
      assert.equal(bitmap.width, width);
      assert.equal(bitmap.height, height);
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      assert.deepEqual([...ctx.getImageData(0, 0, 1, 1).data], rgba);
    } finally {
      bitmap.close();
    }
  }

  it("reuses the displayed PNG for full copies and renders a smaller rectangle", async (t) => {
    await view.commitCanvas(canvas("blue"));
    const bytes = Buffer.from(await item.document.pixelBlob.arrayBuffer());
    const encode = t.mock.method(HTMLCanvasElement.prototype, "toBlob");
    await view.copySelectionToClipboard();
    await view.selectAll();
    await view.copySelectionToClipboard();
    assert.equal(encode.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(write), [[bytes], [bytes]]);
    view.selectionStartImg = { x: 2, y: 1 };
    await view.copySelectionToClipboard();
    assert.equal(encode.mock.callCount(), 1);
    await expectCopy(2, 2, [0, 0, 255, 255]);
  });

  it("copies preview pixels without reusing the underlying edit", async (t) => {
    await view.commitCanvas(canvas("blue"));
    await view.commitCanvas(canvas("lime"), { recordHistory: false });
    const encode = t.mock.method(HTMLCanvasElement.prototype, "toBlob");
    await view.copySelectionToClipboard();
    assert.equal(encode.mock.callCount(), 1);
    await expectCopy(4, 3, [0, 255, 0, 255]);
  });

  it("does not copy another document's PNG when its revision happens to match", async () => {
    await view.commitCanvas(canvas("blue"));
    const other = await lumine.packages
      .getActivePackage("image-editor")
      .mainModule.openFromDataUrl(canvas("red").toDataURL(), "Other image");
    try {
      await conditionPromise(() => other.view.loaded && other.view.refs.image.complete);
      await other.view.commitCanvas(canvas("lime"));
      assert.equal(item.document.pixelRevision, other.document.pixelRevision);
      item.attachDocument(other.document);
      await view.copySelectionToClipboard();
      await expectCopy(4, 3, [0, 0, 255, 255]);
    } finally {
      other.destroy();
    }
  });

  it("rasterizes incoming PNGs even when the displayed document revision matches", async (t) => {
    const blob = await new Promise((resolve) => canvas("blue").toBlob(resolve));
    item.document.publishPixels({ blob, width: 4, height: 3 });
    await view.pixelSyncPromise;
    assert.equal(view.displayedPixelRevision, item.document.pixelRevision);
    const encode = t.mock.method(HTMLCanvasElement.prototype, "toBlob");
    await view.copySelectionToClipboard();
    assert.equal(encode.mock.callCount(), 1);
    await expectCopy(4, 3, [0, 0, 255, 255]);
  });

  it("cancels a pending PNG read before touching the clipboard", async (t) => {
    await view.commitCanvas(canvas("blue"));
    const gate = Promise.withResolvers();
    const read = t.mock.method(item.document.pixelBlob, "arrayBuffer", () => gate.promise);
    const copying = view.copySelectionToClipboard();
    try {
      await conditionPromise(() => read.mock.callCount() > 0, "clipboard reading committed PNG");
      assert.equal(item.document.operationQueue.cancel(), true);
    } finally {
      gate.resolve(new ArrayBuffer(1));
      await copying;
    }
    assert.equal(write.mock.callCount(), 0);
  });

  it("waits for the clipboard write and reports a rejection before continuing", async (t) => {
    const error = t.mock.method(lumine.notifications, "addError", () => {});
    const gate = Promise.withResolvers();
    write.mock.mockImplementation(() => gate.promise);
    const copying = view.copySelectionToClipboard();
    const selecting = view.selectAll();
    await conditionPromise(() => write.mock.callCount() === 1, "clipboard write submitted");
    try {
      assert.equal(view.selectionVisible, false);
      assert.deepEqual(item.document.operationQueue.waiting, ["Select All"]);
    } finally {
      gate.reject(new Error("Clipboard unavailable"));
      await Promise.all([copying, selecting]);
    }
    assert.equal(error.mock.callCount(), 1);
    assert.equal(error.mock.calls[0].arguments[1].detail, "Clipboard unavailable");
    assert.equal(view.selectionVisible, true);
  });
});
