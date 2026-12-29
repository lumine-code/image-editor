const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

describe("SVG source changes", () => {
  let directory, item, view;
  const sized = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24">';
  function write(name, text) {
    const file = path.join(directory, name + ".svg");
    fs.writeFileSync(file, text);
    return file;
  }

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("image-editor");
    const ImageEditor = require(path.join(pack.path, "lib", "editor"));
    directory = fs.mkdtempSync(path.join(lumine.getConfigDirPath(), "svg-"));
    item = new ImageEditor(write("initial", sized + "</svg>"));
    await lumine.workspace.open(item);
    view = item.view;
    await globalThis.conditionPromise(() => view.loaded && view.refs.image.complete);
  });

  afterEach(async () => {
    item?.destroy();
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  it("uses the original URL for a sized SVG and releases pooled bitmaps only after switching", async (t) => {
    const next = write("sized", sized + "<metadata>" + "1".repeat(300000) + "</metadata></svg>");
    const open = fs.promises.open;
    const reads = [];
    t.mock.method(fs.promises, "open", async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === next) reads.push(t.mock.method(handle, "readFile"));
      return handle;
    });
    const canvas = view.getPooledCanvas(320, 240);
    view.returnCanvasToPool(canvas);
    assert.equal(view.canvasPool.size, 1);
    assert.equal(await view.loadImageFromNavigation(next, { pending: true }), true);
    assert.equal(reads.length, 1);
    assert.equal(reads[0].mock.callCount(), 0);
    assert.equal(view.refs.image.src.split("?")[0], lumine.application.getMediaURL(next));
    assert.equal(view.canvasPool.size, 0);
    assert.equal(canvas.width, 0);
  });

  for (const [label, length] of [
    ["a split UTF-8 character", 2],
    ["a long XML preamble", 70000],
  ]) {
    it(`loads viewBox dimensions with ${label} and preserves the exact body`, async () => {
      const start =
        "<!--α" +
        "0".repeat(length) +
        '--><svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="0 0 640 480"><metadata>';
      const body = "2".repeat(Math.max(0, 65535 - Buffer.byteLength(start))) + "λ3";
      const file = write("viewbox", start + body + "</metadata></svg>");
      assert.equal(await view.loadImageFromNavigation(file, { pending: true }), true);
      const image = view.refs.image;
      assert.equal(image.naturalWidth, 640);
      assert.equal(image.naturalHeight, 480);
      assert.ok(image.src.startsWith("data:image/svg+xml;base64,"));
      const text = Buffer.from(image.src.split(",")[1], "base64").toString("utf8");
      assert.ok(text.endsWith("<metadata>" + body + "</metadata></svg>"));
      const url = image.src;
      await view.updateImageURI({ force: true });
      assert.equal(image.src, url);
    });
  }

  it("closes a cancelled header read without decoding or replacing the current source", async (t) => {
    const next = write("cancelled", sized + "</svg>");
    const previous = item.getPath();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const open = fs.promises.open;
    t.mock.method(fs.promises, "open", async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === next) {
        const read = handle.read.bind(handle);
        t.mock.method(handle, "read", async (...args) => {
          entered.resolve(handle);
          await release.promise;
          return read(...args);
        });
      }
      return handle;
    });
    const decode = t.mock.method(view, "_decodeImage");
    const controller = new AbortController();
    const navigation = view.loadImageFromNavigation(next, {
      pending: true,
      signal: controller.signal,
    });
    const handle = await entered.promise;
    controller.abort();
    release.resolve();
    await assert.rejects(navigation, { name: "AbortError" });
    assert.equal(handle.fd, -1);
    assert.equal(decode.mock.callCount(), 0);
    assert.equal(item.getPath(), previous);
  });

  it("releases every owned URL if the view closes before the next load event", async (t) => {
    const revoke = t.mock.method(URL, "revokeObjectURL");
    const url = () => URL.createObjectURL(new Blob([sized + "</svg>"], { type: "image/svg+xml" }));
    const first = view.setImageSource(url());
    await view.refs.image.decode();
    const second = view.setImageSource(url());
    const third = view.setImageSource(url());
    assert.equal(revoke.mock.callCount(), 0);
    item.destroy();
    assert.deepEqual(new Set(globalThis.callArgs(revoke).flat()), new Set([first, second, third]));
  });
});
