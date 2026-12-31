const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

describe("large image edits", () => {
  let items, main;
  const width = 2049;
  const height = 1953;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("image-editor")).mainModule;
    items = [];
  });

  afterEach(async () => {
    for (const item of items) item.destroy();
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.workspace.discardEditorWindows();
  });

  async function open(disk = false) {
    const source = document.createElement("canvas");
    source.width = width;
    source.height = height;
    const ctx = source.getContext("2d");
    ctx.fillStyle = "#324667";
    ctx.fillRect(0, 0, width - 5, height - 2);
    ctx.clearRect(0, 0, 256, 256);
    const tile = ctx.createImageData(256, 256);
    for (let i = 0; i < 65536; i++) {
      const color = i & 255;
      tile.data.set([color, 255 - color, 171, i >> 8], i * 4);
    }
    ctx.putImageData(tile, 0, 0);
    const url = source.toDataURL();
    let item;
    if (disk) {
      const file = path.join(globalThis.createTempDirectory("image-turn-"), "corners.png");
      fs.writeFileSync(file, Buffer.from(url.split(",")[1], "base64"));
      item = await lumine.workspace.open(file);
    } else {
      item = await main.openFromDataUrl(url, "Transparent corners");
    }
    items.push(item);
    await ready(item);
    return item;
  }

  it("uses the displayed PNG after a disk replacement and shares a small lossless undo frame", async (t) => {
    const file = path.join(globalThis.createTempDirectory("image-source-"), "plot.png");
    const source = document.createElement("canvas");
    source.width = source.height = 4000;
    const ctx = source.getContext("2d");
    ctx.fillStyle = "#123456";
    ctx.fillRect(0, 0, 4000, 4000);
    const png = Buffer.from(source.toDataURL().split(",")[1], "base64");
    source.width = 0;
    fs.writeFileSync(file, png);
    const item = await lumine.workspace.open(file);
    items.push(item);
    await ready(item);
    const view = item.view;
    const url = view.refs.image.src;
    assert.ok(url.startsWith("blob:"), "owned PNG source");
    assert.equal(view.displayedPng(), null, "never trust file metadata for clipboard output");
    const copy = await item.copy();
    items.push(copy);
    await lumine.workspace.open(copy, { split: "right" });
    await ready(copy);
    assert.equal(copy.view.imageSize, png.length);
    assert.ok(copy.view.displayedBlob() === view.sources.currentFile(), "split shares input bytes");
    copy.destroy();
    const capture = t.mock.method(window, "createImageBitmap");
    const run = t.mock.method(require("../../lib/transform-worker").prototype, "run");
    const sample = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const pixel = () => {
      sample.drawImage(view.refs.image, 0, 0, 1, 1, 0, 0, 1, 1);
      return [...sample.getImageData(0, 0, 1, 1).data];
    };
    // Isolate the source race from the independent external-change dialog.
    t.mock.method(view, "updateImageURI", async () => {});
    fs.writeFileSync(file, "replacement");
    await view.invertColors();
    assert.equal(run.mock.calls[0].arguments[0].blob.size, png.length);
    assert.equal(run.mock.calls[0].arguments[0].initial, false, "kept the original PNG");
    assert.equal(capture.mock.callCount(), 0);
    assert.deepEqual(pixel(), [237, 203, 169, 255]);
    await conditionPromise(() => !view.sources.fileBlob(url), "released the previous file URL");
    const entry = view.historyManager.getCurrentState();
    assert.equal(entry.compact, true);
    assert.equal(entry.blob.type, "image/png");
    assert.ok(entry.blob === item.document.pixelBlob, "shared the display encoding");
    await view.invertColors();
    assert.deepEqual(pixel(), [18, 52, 86, 255]);
    await view.undo();
    assert.deepEqual(pixel(), [237, 203, 169, 255]);
    await view.undo();
    assert.deepEqual(pixel(), [18, 52, 86, 255]);
    assert.equal(view.displayedPng(), null, "undo does not turn a file into a canvas encoding");
    await view.redo();
    assert.deepEqual(pixel(), [237, 203, 169, 255]);
    await view.redo();
    assert.deepEqual(pixel(), [18, 52, 86, 255]);
  });

  it("uses the displayed JPEG in the worker and keeps a lossless original for ordinary history", async (t) => {
    const file = path.join(globalThis.createTempDirectory("image-source-"), "photo.jpg");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2000;
    const ctx = canvas.getContext("2d");
    const tile = ctx.createImageData(128, 128);
    for (let i = 0; i < tile.data.length; i += 4) {
      tile.data.set([i & 255, (i * 13) & 255, (i * 47) & 255, 255], i);
    }
    for (let y = 0; y < 2000; y += 128)
      for (let x = 0; x < 2000; x += 128) ctx.putImageData(tile, x, y);
    const jpeg = Buffer.from(canvas.toDataURL("image/jpeg", 0.95).split(",")[1], "base64");
    assert.ok(jpeg.length > 512 * 1024);
    canvas.width = 0;
    fs.writeFileSync(file, jpeg);
    const item = await lumine.workspace.open(file);
    items.push(item);
    await ready(item);
    const view = item.view;
    const before = digest(view.refs.image);
    const capture = t.mock.method(window, "createImageBitmap");
    const run = t.mock.method(require("../../lib/transform-worker").prototype, "run");
    await view.flipHorizontal();
    assert.equal(run.mock.calls[0].arguments[0].blob.type, "image/jpeg");
    assert.equal(capture.mock.callCount(), 0);
    assert.notEqual(digest(view.refs.image), before);
    await view.undo();
    assert.equal(digest(view.refs.image), before);
  });

  function ready(item) {
    return conditionPromise(
      () => item.view.loaded && item.view.refs.image.complete && !item.view.pixelSyncPromise,
    );
  }

  function digest(image, matrix) {
    const canvas = document.createElement("canvas");
    canvas.width = matrix ? image.naturalHeight : image.naturalWidth;
    canvas.height = matrix ? image.naturalWidth : image.naturalHeight;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (matrix) ctx.setTransform(...matrix);
    ctx.drawImage(image, 0, 0);
    const hash = createHash("sha256")
      .update(ctx.getImageData(0, 0, canvas.width, canvas.height).data)
      .digest("hex");
    canvas.width = 0;
    return hash;
  }

  it("filters a clipped full selection on one worker and reuses the displayed translucent pixels", async (t) => {
    const item = await open(true);
    const view = item.view;
    const doc = item.document;
    doc.historyManager.largeImagePixels = 8e6;
    const filters = require("../../lib/filters");
    const fallback = t.mock.method(require("../../lib/transforms"), "imageToCanvas");
    const run = t.mock.method(require("../../lib/transform-worker").prototype, "run");
    const start = { x: -5, y: -7 };
    const end = { x: width + 3, y: height + 4 };
    view.selectionStartImg = { ...start };
    view.selectionEndImg = { ...end };
    view.setSelectionVisibility(true);
    view.updateSelectionBox();

    // Read the reference pixels back between filters, just like reopening a
    // PNG. Passing unrounded RGB through both filters gives a different image.
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(view.refs.image, 0, 0);
    const reference = (filter, ...args) => {
      const pixels = ctx.getImageData(0, 0, width, height);
      filter(pixels, ...args);
      ctx.putImageData(pixels, 0, 0);
      return createHash("sha256")
        .update(ctx.getImageData(0, 0, width, height).data)
        .digest("hex");
    };
    const first = reference(filters.applyBrightnessContrast, 12, -18);
    const second = reference(filters.applySaturation, 31);
    canvas.width = 0;

    const adjusting = view.applyBrightnessContrast(12, -18);
    const saturating = view.applySaturation(31);
    await Promise.all([adjusting, saturating]);
    assert.equal(run.mock.callCount(), 2);
    assert.equal(run.mock.calls[0].arguments[0].initial, true);
    assert.equal(run.mock.calls[1].arguments[0].reuse, true);
    assert.equal(fallback.mock.callCount(), 0);
    assert.equal(digest(view.refs.image), second);
    assert.equal(view.selectionVisible, true);
    assert.deepEqual(view.selectionStartImg, start);
    assert.deepEqual(view.selectionEndImg, end);
    assert.equal(doc.historyManager.length, 3);
    await view.undo();
    assert.equal(digest(view.refs.image), first);
    await view.redo();
    assert.equal(digest(view.refs.image), second);
  });

  it("keeps the original and the translucent edges of successive partial edits", async (t) => {
    const item = await open();
    const view = item.view;
    item.document.historyManager.largeImagePixels = 8e6;
    const run = t.mock.method(require("../../lib/transform-worker").prototype, "run");
    const filters = require("../../lib/filters");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(view.refs.image, 0, 0);
    const original = digest(view.refs.image);
    const results = [];
    for (const [command, filter, args, extra] of [
      ["invertColors", "invertColors", [], []],
      ["sharpenImage", "applySharpenKernel", [0.7], [113, 127]],
    ]) {
      view.selectionStartImg = { x: 158, y: 170 };
      view.selectionEndImg = { x: 45, y: 43 };
      view.setSelectionVisibility(true);
      const region = ctx.getImageData(45, 43, 113, 127);
      filters[filter](region, ...extra, ...args);
      ctx.putImageData(region, 45, 43);
      const expected = createHash("sha256")
        .update(ctx.getImageData(0, 0, width, height).data)
        .digest("hex");
      await view[command](...args);
      assert.equal(digest(view.refs.image), expected);
      results.push(expected);
    }
    canvas.width = 0;
    assert.equal(run.mock.calls[0].arguments[0].initial, true);
    assert.equal(run.mock.calls[1].arguments[0].reuse, true);
    await view.undo();
    assert.equal(digest(view.refs.image), results[0]);
    await view.undo();
    assert.equal(digest(view.refs.image), original);
    await view.redo();
    assert.equal(digest(view.refs.image), results[0]);
  });

  it("reuses worker pixels before and after a partial filter without changing its neighbors", async (t) => {
    const item = await open();
    const view = item.view;
    item.document.historyManager.largeImagePixels = 8e6;
    const run = t.mock.method(require("../../lib/transform-worker").prototype, "run");
    await view.invertColors();
    view.selectionStartImg = { x: 300, y: 300 };
    view.selectionEndImg = { x: 301, y: 301 };
    view.setSelectionVisibility(true);
    await view.invertColors();
    assert.equal(run.mock.callCount(), 2);
    assert.equal(run.mock.calls[1].arguments[0].reuse, true);
    assert.deepEqual(run.mock.calls[1].arguments[0].area, {
      hasSelection: true,
      left: 300,
      top: 300,
      width: 1,
      height: 1,
    });
    await view.selectAll();
    await view.invertColors();
    assert.equal(run.mock.callCount(), 3);
    assert.equal(run.mock.calls[2].arguments[0].reuse, true);
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    ctx.drawImage(view.refs.image, 300, 300, 2, 1, 0, 0, 2, 1);
    assert.deepEqual(
      [...ctx.getImageData(0, 0, 2, 1).data],
      [205, 185, 152, 255, 50, 70, 103, 255],
    );
  });

  it("preserves decoded pixels, uses warm pixels across turns and records the original for undo", async (t) => {
    const item = await open(true);
    const view = item.view;
    const doc = item.document;
    doc.historyManager.largeImagePixels = 8e6;
    const original = digest(view.refs.image);
    const rotated = digest(view.refs.image, [0, 1, -1, 0, height, 0]);
    const TransformWorker = require("../../lib/transform-worker");
    const transform = t.mock.method(TransformWorker.prototype, "run");
    const capture = t.mock.method(window, "createImageBitmap");
    await view.rotate(90);
    assert.equal(transform.mock.callCount(), 1);
    const input = capture.mock.calls.find((call) => call.arguments[0] === view.refs.image);
    assert.ok(input, "capture the displayed file");
    assert.equal((await input.result).width, 0);
    const worker = doc.transformWorker.worker;
    assert.ok(worker, "keep a warm transform worker");
    assert.equal(view.refs.image.naturalWidth, height);
    assert.equal(digest(view.refs.image), rotated);
    assert.equal(doc.historyManager.length, 2);
    await view.rotate(-90);
    assert.equal(transform.mock.calls[1].arguments[0].reuse, true);
    assert.ok(doc.transformWorker.worker === worker, "same worker for consecutive edits");
    assert.equal(digest(view.refs.image), original);
    await view.undo();
    assert.equal(digest(view.refs.image), rotated);
    await view.undo();
    assert.equal(digest(view.refs.image), original);
    await view.redo();
    assert.equal(digest(view.refs.image), rotated);
    await view.flipHorizontal();
    assert.equal(transform.mock.calls[2].arguments[0].reuse, false);
    await view.flipVertical();
    await view.rotate(90);
    assert.equal(digest(view.refs.image), original);
    const terminate = t.mock.method(worker, "terminate");
    item.destroy();
    assert.equal(terminate.mock.callCount(), 1);
  });

  it("never reuses a cancelled result, even if its transformation has finished", async (t) => {
    const item = await open();
    const view = item.view;
    await view.flipHorizontal();
    const expected = digest(view.refs.image, [0, 1, -1, 0, height, 0]);
    const revision = item.document.pixelRevision;
    const gate = gateWorker(t);
    const cancelled = view.flipVertical();
    await gate.entered;
    try {
      assert.equal(item.document.operationQueue.cancel(), true);
    } finally {
      gate.release();
      await cancelled;
    }
    assert.equal(item.document.pixelRevision, revision);
    await view.rotate(90);
    assert.equal(digest(view.refs.image), expected);
  });

  it("allows another turn while a cancelled disk capture is still pending", async (t) => {
    const item = await open(true);
    const view = item.view;
    const doc = item.document;
    const expected = digest(view.refs.image, [0, -1, 1, 0, 0, width]);
    const snapshot = window.createImageBitmap.bind(window);
    const held = Promise.withResolvers();
    const capture = t.mock.method(window, "createImageBitmap");
    capture.mock.mockImplementationOnce(() => held.promise);
    const revision = doc.pixelRevision;
    const cancelled = view.rotate(90);
    assert.equal(capture.mock.callCount(), 1);
    const worker = doc.transformWorker.worker;
    const late = await snapshot(view.refs.image);
    try {
      assert.equal(doc.operationQueue.cancel(), true);
      await cancelled;
      assert.equal(doc.pixelRevision, revision);
      await view.rotate(-90);
      assert.ok(doc.transformWorker.worker !== worker, "restart after a cancelled capture");
    } finally {
      held.resolve(late);
    }
    await conditionPromise(() => late.width === 0, "discard cancelled bitmap");
    assert.equal(doc.pixelRevision, revision + 1);
    assert.equal(doc.historyManager.length, 2);
    assert.equal(digest(view.refs.image), expected);
  });

  it("terminates a pending transform with its last owner, including a late ready message", async (t) => {
    const item = await open();
    const workers = [];
    // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium worker in Electron.
    const Worker = window.Worker;
    t.mock.method(window, "Worker", function (url) {
      const worker = new Worker(url);
      t.mock.method(worker, "postMessage", () => {});
      t.mock.method(worker, "terminate");
      workers.push(worker);
      return worker;
    });
    const doc = item.document;
    const publish = t.mock.method(doc, "publishPixels");
    const edit = item.view.rotate(90);
    await conditionPromise(() => workers.length === 1, "pending image worker");
    item.destroy();
    await edit;
    const [worker] = workers;
    worker.dispatchEvent(new MessageEvent("message", { data: "ready" }));
    assert.equal(worker.terminate.mock.callCount(), 1);
    assert.equal(doc.operationQueue.running, null);
    assert.equal(doc.historyManager.length, 0);
    assert.equal(publish.mock.callCount(), 0);
  });

  function gateWorker(t) {
    // Let the real worker finish, holding publication until the test releases it.
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const TransformWorker = require("../../lib/transform-worker");
    const run = TransformWorker.prototype.run;
    t.mock.method(TransformWorker.prototype, "run", async function (...args) {
      const data = await run.apply(this, args).catch((error) => {
        entered.reject(error);
        throw error;
      });
      entered.resolve(data);
      await gate.promise;
      return data;
    });
    return { entered: entered.promise, release: gate.resolve };
  }

  it("discards provisional pixels after a cancelled warm filter and preserves the selection", async (t) => {
    const item = await open();
    const view = item.view;
    const original = digest(view.refs.image);
    await view.flipHorizontal();
    await view.selectAll();
    const flipped = digest(view.refs.image);
    const viewport = view.capturePaneViewState();
    const gate = gateWorker(t);
    const editing = view.applySepia();
    const result = await gate.entered;
    try {
      assert.equal(item.document.operationQueue.cancel(), true);
    } finally {
      gate.release();
      await editing;
    }
    assert.equal(result.output.width, 0);
    assert.equal(result.original, undefined);
    assert.deepEqual(view.capturePaneViewState(), viewport);
    assert.equal(view.historyManager.length, 2);
    assert.equal(digest(view.refs.image), flipped);
    await view.flipHorizontal();
    assert.equal(digest(view.refs.image), original);
  });

  it("finishes a deferred full-image filter for a surviving split with compact history", async (t) => {
    const item = await open();
    const { item: copy } = await lumine.workspace.copyPaneItem(item, { splitDirection: "right" });
    items.push(copy);
    await ready(copy);
    const doc = item.document;
    const gate = gateWorker(t);
    const original = digest(item.view.refs.image);
    const editing = item.view.applyHueShift(180);
    await gate.entered;
    try {
      item.destroy();
    } finally {
      gate.release();
      await editing;
    }
    await ready(copy);
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.drawImage(copy.view.refs.image, 300, 300, 1, 1, 0, 0, 1, 1);
    const expected = new Uint8ClampedArray([50, 70, 103, 255]);
    require("../../lib/filters").applyHueShift({ data: expected }, 180);
    assert.deepEqual([...ctx.getImageData(0, 0, 1, 1).data], [...expected]);
    assert.equal(doc.historyManager.length, 2);
    for (const entry of doc.historyManager.history)
      assert.equal((await doc.historyManager.blobFor(entry)).type, "image/png");
    const edited = digest(copy.view.refs.image);
    await copy.view.undo();
    assert.equal(doc.historyManager.canRedo(), true);
    assert.equal(digest(copy.view.refs.image), original);
    await copy.view.redo();
    assert.equal(digest(copy.view.refs.image), edited);
  });

  it("cancels before publication, preserving the old image, selection and viewport", async (t) => {
    const item = await open();
    const view = item.view;
    const doc = item.document;
    await view.selectAll();
    const old = view.refs.image.src;
    const viewport = view.capturePaneViewState();
    const revision = doc.pixelRevision;
    const gate = gateWorker(t);
    const edit = view.rotate(90);
    const result = await gate.entered;
    try {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      assert.equal(view.refs.image.src, old);
      assert.deepEqual(view.capturePaneViewState(), viewport);
      assert.equal(doc.operationQueue.cancel(), true);
    } finally {
      gate.release();
      await edit;
    }
    assert.equal(result.output.width, 0);
    assert.equal(result.original.width, 0);
    assert.equal(doc.pixelRevision, revision);
    assert.equal(doc.historyManager.length, 0);
    assert.deepEqual(view.capturePaneViewState(), viewport);
  });

  it("publishes to a surviving split after its source closes and settles compact history", async (t) => {
    const item = await open();
    const { item: copy } = await lumine.workspace.copyPaneItem(item, { splitDirection: "right" });
    items.push(copy);
    await ready(copy);
    const doc = item.document;
    const expected = digest(copy.view.refs.image, [0, 1, -1, 0, height, 0]);
    const gate = gateWorker(t);
    const edit = item.view.rotate(90);
    await gate.entered;
    try {
      item.destroy();
    } finally {
      gate.release();
    }
    await edit;
    await ready(copy);
    assert.equal(digest(copy.view.refs.image), expected);
    assert.equal(doc.historyManager.length, 2);
    for (const entry of doc.historyManager.history) {
      assert.equal((await doc.historyManager.blobFor(entry)).type, "image/png");
    }
    await copy.view.undo();
    assert.equal(copy.view.refs.image.naturalWidth, width);
  });
});
