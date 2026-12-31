const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("image editor operation queue", () => {
  const crop = "image-editor:crop-to-selection";
  const autoSelect = "image-editor:auto-select-with-border";
  const saveAll = "window:save-all";
  const sourceHeight = 100;
  const cropHeight = 84;
  const width = 120;
  const croppedContent = { hasSelection: true, left: 19, top: 19, width: 72, height: 62 };

  let main, items, releaseEncode, directory;

  let mocks;
  beforeEach(async (t) => {
    mocks = t.mock;

    window.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("image-editor")).mainModule;
    items = [];
    releaseEncode = null;
    directory = null;
  });

  afterEach(async () => {
    const files = new Set(items.map((item) => item.file).filter(Boolean));
    for (const item of items) item.destroy();
    releaseEncode?.();
    await Promise.all([...files].map((file) => file.closed));
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    if (directory) {
      await fs.promises.rm(path.join(directory, "sample.png"), { force: true });
      await fs.promises.rmdir(directory);
    }
  });

  function sample() {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = sourceHeight;
    const context = canvas.getContext("2d");
    context.fillStyle = "white";
    context.fillRect(0, 0, width, sourceHeight);
    context.fillStyle = "black";
    context.fillRect(20, 20, 70, 60);
    context.fillRect(10, 85, 20, 3);
    return canvas;
  }

  async function ready(item) {
    items.push(item);
    const view = item.view;
    await conditionPromise(() => view.loaded && view.refs.image.complete);
    return view;
  }

  async function openSample(title = "Image with a caption") {
    return ready(await main.openFromDataUrl(sample().toDataURL(), title));
  }

  it("releases a cancelled command before shared pixels arrive", async () => {
    const view = await openSample();
    const queue = view.editor.document.operationQueue;
    const decode = Promise.withResolvers();
    view.edits.trackPixelSync(decode.promise);
    try {
      const selecting = view.selectAll();
      assert.equal(queue.cancel(), true);
      await conditionPromise(() => !queue.running, "cancel while waiting for pixels");
      await selecting;
      assert.equal(view.selectionVisible, false);
    } finally {
      decode.resolve();
    }
    await view.selectAll();
    assert.equal(view.selectionVisible, true);
  });

  it("retires a superseded navigation while the shared queue is still busy", async () => {
    const { view, filePath } = await openFileSample();
    const work = Promise.withResolvers();
    const busy = view.runImageOperation("Hold", () => work.promise);
    const controller = new AbortController();
    try {
      const previous = view.loadImageFromNavigation(filePath);
      const next = view.loadImageFromNavigation(filePath, { signal: controller.signal });
      assert.equal(await previous, false);
      controller.abort();
      assert.equal(await next, false);
      assert.equal(view.editor.document.operationQueue.running.label, "Hold");
    } finally {
      work.resolve();
      await busy;
    }
  });

  it("releases closed trees and temporary source bytes only after their last owner closes", async () => {
    const first = await openSample();
    const item = first.editor;
    const root = lumine.views.getView(item);
    const model = item.document;
    const copy = await item.copy();
    await lumine.workspace.open(copy, { split: "right" });
    const second = await ready(copy);
    const url = item.getDataUrl();
    assert.ok(url?.length > 0);
    item.destroy();
    assert.equal(item.editorView, null);
    assert.equal(item.view, undefined);
    assert.equal(copy.getDataUrl(), url);
    assert.equal(model.destroyed, false);
    await conditionPromise(() => !root.hasChildNodes(), "released closed tab DOM");
    second.showBrightnessContrastDialog();
    second.zoomIn();
    copy.destroy();
    assert.equal(model.destroyed, true);
    assert.equal(model._dataUrl, null);
    assert.equal(model.pixelSource, null);
    assert.equal(second.activeDialogs.size, 0);
    assert.equal(second.transformFrame.pending, false);
    assert.equal(second.canvasPool.size, 0);
    assert.equal(second.sources.current, null);
    assert.ok(!document.querySelector(".image-editor-dialog-backdrop"));
  });

  it("evicts only idle canvases on hide and preserves the presented image on return", async () => {
    const view = await openSample("Retained pixels");
    const pane = lumine.workspace.paneForItem(view.editor);
    view.element.style.cssText = "position:absolute;top:0;left:0;width:400px;height:300px";
    await conditionPromise(() => view.refs.imageContainer.offsetHeight > 0, "visible image");
    await view.invertColors();
    await view.selectAll();
    view.disableAutoZoom();
    view.zoom = 2;
    view.translateX = -17;
    view.translateY = 29;
    view.updateTransform({ immediate: true });
    const before = view.capturePaneViewState();
    const displayed = view.refs.image;
    const url = displayed.src;
    const held = view.getPooledCanvas(60, 40);
    const idle = view.getPooledCanvas(100, 50);
    view.returnCanvasToPool(idle);
    assert.ok(view.canvasPool.size > 0);
    await openSample("Cover");
    await conditionPromise(() => view.canvasPool.size === 0, "hidden canvas eviction");
    assert.equal(idle.width, 0);
    assert.equal(held.width, 60);
    pane.activateItem(view.editor);
    await conditionPromise(() => view.refs.imageContainer.offsetHeight > 0, "restored image");
    view.returnCanvasToPool(held);
    assert.equal(held.width, 0, "late return cannot refill a retired pool");
    assert.ok(view.refs.image === displayed, "reused the image element");
    assert.equal(displayed.src, url);
    assert.deepEqual(view.capturePaneViewState(), before);
    assert.equal(view.historyManager.canUndo(), true);
    await view.undo();
    assert.equal(view.historyManager.canRedo(), true);
  });

  async function openFileSample() {
    directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "image-operation-queue-"));
    const filePath = path.join(directory, "sample.png");
    const original = Buffer.from(sample().toDataURL().split(",")[1], "base64");
    await fs.promises.writeFile(filePath, original);
    return { filePath, original, view: await ready(await lumine.workspace.open(filePath)) };
  }

  function samplePixel(image, x, y) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    context.drawImage(image, x, y, 1, 1, 0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  }

  function selectCrop(view) {
    view.selectionStartImg = { x: 0, y: 0 };
    view.selectionEndImg = { x: width, y: cropHeight };
    view.setSelectionVisibility(true);
    view.updateSelectionBox();
  }

  function holdCropEncode() {
    const encoded = Promise.withResolvers();
    const nativeEncode = HTMLCanvasElement.prototype.toBlob;
    let intercept = true;
    mocks.method(HTMLCanvasElement.prototype, "toBlob", function (callback, ...args) {
      if (!intercept || this.width !== width || this.height !== cropHeight)
        return nativeEncode.call(this, callback, ...args);
      intercept = false;
      return nativeEncode.call(
        this,
        (blob) => {
          releaseEncode = (result = blob) => {
            releaseEncode = null;
            callback(result);
          };
          encoded.resolve();
        },
        ...args,
      );
    });
    return encoded.promise;
  }

  function dispatch(view, command) {
    return lumine.commands.dispatch(view.element, command);
  }

  function holdNextBlobDecode(view, onDisplay) {
    const prototype = view.window.HTMLImageElement.prototype;
    const decode = prototype.decode;
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    let held = false;
    mocks.method(prototype, "decode", async function () {
      if (this === view.refs.image) onDisplay?.();
      if (!held && this.src.startsWith("blob:")) {
        held = true;
        started.resolve(this);
        await gate.promise;
      }
      return decode.call(this);
    });
    return { started: started.promise, release: gate.resolve, fail: gate.reject };
  }

  function afterPaint() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  for (const auto of [true, false]) {
    it(`presents a crop and its ${auto ? "automatic" : "manual"} transform together`, async () => {
      const view = await openSample();
      const image = view.refs.image;
      view.element.style.cssText = "position:absolute;width:60px;height:50px;top:0;left:0";
      await afterPaint();
      if (auto) view.zoomToFit({ immediate: true });
      else {
        view.disableAutoZoom();
        view.zoom = 2;
        view.translateX = -40;
        view.translateY = -20;
        view.updateTransform({ immediate: true });
      }
      view.selectionStartImg = { x: 25, y: 12 };
      view.selectionEndImg = { x: 105, y: 52 };
      view.setSelectionVisibility(true);
      view.updateSelectionBox();
      const previous = image.src;
      const previousTransform = image.style.transform;
      let swap;
      const gate = holdNextBlobDecode(view, () => {
        swap = {
          transform: new DOMMatrix(image.style.transform),
          selection: view.selectionVisible,
          pending: view.transformFrame.pending,
        };
      });
      const cropping = view.cropToSelection();
      try {
        const decoding = await gate.started;
        assert.equal(decoding.isConnected, false);
        await afterPaint();
        assert.equal(image.src, previous);
        assert.equal(image.style.transform, previousTransform);
        assert.equal(view.selectionVisible, true);
        assert.equal(view.historyManager.length, 0);
      } finally {
        gate.release();
        await cropping;
      }
      const { transform, selection, pending } = swap;
      assert.equal(selection, false);
      assert.equal(pending, false);
      assert.equal(transform.a, auto ? 0.75 : 2);
      assert.equal(transform.e, auto ? 0 : 10);
      assert.equal(transform.f, auto ? 10 : 4);
      assert.equal(image.naturalWidth, 80);
      assert.equal(image.naturalHeight, 40);
      await view.undo();
      assert.equal(image.style.transform, previousTransform);
      await view.redo();
      assert.equal(new DOMMatrix(image.style.transform).toString(), transform.toString());
    });
  }

  for (const cancel of [true, false]) {
    it(`keeps the original and releases the crop URL if decoding ${cancel ? "is cancelled" : "fails"}`, async (t) => {
      const view = await openSample();
      selectCrop(view);
      const previous = view.refs.image.src;
      const revision = view.editor.document.pixelRevision;
      const revoke = t.mock.method(URL, "revokeObjectURL");
      const report = t.mock.method(lumine.notifications, "addError", () => {});
      const gate = holdNextBlobDecode(view);
      const cropping = view.cropToSelection();
      const decoding = await gate.started;
      const url = decoding.src;
      if (cancel) {
        view.refs.operationCancelButton.click();
        gate.release();
      } else gate.fail(new Error("Could not decode crop"));
      await cropping;
      assert.equal(report.mock.callCount(), cancel ? 0 : 1);
      assert.equal(view.refs.image.src, previous);
      assert.equal(view.selectionVisible, true);
      assert.equal(view.editor.document.pixelRevision, revision);
      assert.equal(view.historyManager.length, 0);
      globalThis.assertCalledWith(revoke, url);
    });
  }

  it("keeps the cropped view and history cursor when an undo frame cannot decode", async (t) => {
    const view = await openSample();
    selectCrop(view);
    await view.cropToSelection();
    const previous = view.refs.image.src;
    const entry = view.historyManager.getCurrentState();
    const report = t.mock.method(lumine.notifications, "addError", () => {});
    const gate = holdNextBlobDecode(view);
    const undoing = view.undo();
    await gate.started;
    gate.fail(new Error("Could not decode undo frame"));
    await undoing;
    assert.equal(report.mock.callCount(), 1);
    assert.equal(view.refs.image.src, previous);
    assert.equal(view.historyManager.getCurrentState(), entry);
    assert.equal(view.editor.document.pixelHeight, cropHeight);
    await view.undo();
    assert.equal(view.refs.image.naturalHeight, sourceHeight);
  });

  it("discards a superseded preview even if its decode finishes last", async (t) => {
    const view = await openSample();
    const gate = holdNextBlobDecode(view);
    const revoke = t.mock.method(URL, "revokeObjectURL");
    const first = view.commitCanvas(sample(), { recordHistory: false });
    const decoding = await gate.started;
    const second = sample();
    second.height = cropHeight;
    try {
      await view.commitCanvas(second, { recordHistory: false });
    } finally {
      gate.release();
      await first;
    }
    assert.equal(view.refs.image.naturalHeight, cropHeight);
    globalThis.assertCalledWith(revoke, decoding.src);
    assert.ok(
      !revoke.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [view.refs.image.src]),
      ),
    );
    assert.equal(view.historyManager.length, 0);
  });

  it("runs Auto Select With Border after the crop replaces the displayed pixels", async () => {
    const view = await openSample();
    selectCrop(view);
    const encoded = holdCropEncode();
    const cropping = dispatch(view, crop);
    await encoded;

    const selecting = dispatch(view, autoSelect);
    assert.equal(view.refs.image.naturalHeight, sourceHeight);
    assert.deepEqual(view.selectionEndImg, { x: width, y: cropHeight });

    releaseEncode();
    await Promise.all([cropping, selecting]);
    await conditionPromise(
      () => view.refs.image.naturalHeight === cropHeight && view.selectionVisible,
    );
    assert.deepEqual(view.getSelectionArea(), croppedContent);
  });

  it("scans large selections in bands and respects cancellation and newer selections", async (t) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1024;
    const ctx = canvas.getContext("2d");
    ctx.fillRect(153, 256, 2, 1);
    ctx.fillRect(931, 817, 1, 1);
    const view = await ready(await main.openFromDataUrl(canvas.toDataURL(), "Two black marks"));
    const read = t.mock.method(CanvasRenderingContext2D.prototype, "getImageData");
    const selecting = view.autoSelect();
    assert.equal(view.refs.undoButton.disabled, true);
    assert.equal(view.refs.redoButton.disabled, true);
    assert.equal(view.editor.document.operationQueue.cancel(), true);
    await selecting;
    assert.equal(view.selectionVisible, false);
    const superseded = view.autoSelect();
    view.selectionStartImg = { x: 25, y: 30 };
    view.selectionEndImg = { x: 45, y: 60 };
    view.setSelectionVisibility(true);
    await superseded;
    assert.deepEqual(view.selectionStartImg, { x: 25, y: 30 });
    assert.deepEqual(view.selectionEndImg, { x: 45, y: 60 });
    read.mock.resetCalls();
    await view.autoSelect();
    assert.deepEqual(view.selectionStartImg, { x: 153, y: 256 });
    assert.deepEqual(view.selectionEndImg, { x: 932, y: 818 });
    const reads = read.mock.calls.filter(({ arguments: args }) => args[2] === canvas.width);
    assert.ok(reads.length > 1);
    assert.ok(reads.every(({ arguments: args }) => args[3] <= 256));
    assert.equal(
      reads.reduce((sum, call) => sum + call.arguments[3], 0),
      canvas.height,
    );
  });

  it("waits for shared pixels before selecting in a sibling pane", async () => {
    const source = await openSample();
    const { item } = await lumine.workspace.copyPaneItem(source.editor, {
      splitDirection: "right",
    });
    const sibling = await ready(item);
    selectCrop(source);
    const encoded = holdCropEncode();
    const cropping = dispatch(source, crop);
    await encoded;

    const selecting = dispatch(sibling, autoSelect);
    assert.equal(sibling.selectionVisible, false);

    releaseEncode();
    await Promise.all([cropping, selecting]);
    await conditionPromise(
      () => sibling.refs.image.naturalHeight === cropHeight && sibling.selectionVisible,
    );
    assert.deepEqual(sibling.getSelectionArea(), croppedContent);
    assert.equal(source.selectionVisible, false);
  });

  it("runs an operation on a different image while the first image is busy", async () => {
    const source = await openSample();
    lumine.workspace.paneForItem(source.editor).splitRight({ activate: true });
    const other = await openSample("Another image with a caption");
    selectCrop(source);
    const encoded = holdCropEncode();
    const cropping = dispatch(source, crop);
    await encoded;

    const selecting = dispatch(other, autoSelect);
    await selecting;
    assert.equal(source.refs.image.naturalHeight, sourceHeight);
    assert.deepEqual(other.getSelectionArea(), {
      hasSelection: true,
      left: 8,
      top: 18,
      width: 84,
      height: 72,
    });

    releaseEncode();
    await cropping;
    await conditionPromise(() => source.refs.image.naturalHeight === cropHeight);
  });

  it("cancels a crop before publication and clears the operations behind it", async () => {
    const view = await openSample();
    selectCrop(view);
    const image = view.refs.image;
    const originalSrc = image.src;
    const originalFileState = view.editor.getFileState();
    const encoded = holdCropEncode();
    const cropping = dispatch(view, crop);
    await encoded;
    const selecting = dispatch(view, autoSelect);

    const button = view.refs.operationCancelButton;
    assert.equal(button.hidden, false);
    assert.equal(button.disabled, false);
    button.click();
    releaseEncode();
    await Promise.all([cropping, selecting]);
    await conditionPromise(() => !view.refs.loadingSpinner.classList.contains("visible"));

    assert.equal(button.hidden, true);
    assert.equal(image.src, originalSrc);
    assert.equal(image.naturalHeight, sourceHeight);
    assert.equal(view.selectionVisible, true);
    assert.deepEqual(view.selectionEndImg, { x: width, y: cropHeight });
    assert.equal(view.historyManager.length, 0);
    assert.equal(view.editor.getFileState(), originalFileState);
  });

  it("clears waiting operations after a crop has already committed", async (t) => {
    const view = await openSample();
    selectCrop(view);
    const displaying = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const displayImage = view.displayOperationImage.bind(view);
    t.mock.method(view, "displayOperationImage", async (...args) => {
      displaying.resolve();
      await resume.promise;
      return displayImage(...args);
    });
    const cropping = dispatch(view, crop);
    try {
      await displaying.promise;
      const selecting = dispatch(view, autoSelect);
      const button = view.refs.operationCancelButton;
      assert.equal(button.getAttribute("aria-label"), "Clear queued operations");
      assert.equal(view.refs.operationQueueBadge.textContent, "1");
      button.click();
      await selecting;
      assert.equal(button.hidden, true);
      assert.equal(view.editor.document.pixelHeight, cropHeight);
    } finally {
      resume.resolve();
      await cropping;
    }
    assert.equal(view.refs.image.naturalHeight, cropHeight);
    assert.equal(view.selectionVisible, false);
    assert.equal(view.historyManager.canUndo(), true);
  });

  it("saves the cropped pixels when Save is invoked during the crop", async () => {
    const { view, filePath } = await openFileSample();
    selectCrop(view);
    const encoded = holdCropEncode();
    const cropping = dispatch(view, crop);
    await encoded;

    const saving = view.editor.save();
    releaseEncode();
    const [, saved] = await Promise.all([cropping, saving]);
    assert.equal(saved, true);
    const written = await fs.promises.readFile(filePath);
    assert.equal(written.readUInt32BE(16), width);
    assert.equal(written.readUInt32BE(20), cropHeight);
  });

  it("saves the first pending crop through Save All before a later edit", async () => {
    const { view, filePath } = await openFileSample();
    const target = lumine.workspace.getElement();
    assert.equal(lumine.commands.canDispatch(target, saveAll), false);
    selectCrop(view);
    const encoded = holdCropEncode();
    const cropping = dispatch(view, crop);
    await encoded;
    assert.equal(view.editor.getFileState(), "unmodified");
    assert.equal(lumine.commands.canDispatch(target, saveAll), true);
    const saving = lumine.commands.dispatch(target, saveAll);
    const flipping = dispatch(view, "image-editor:flip-horizontal");

    releaseEncode();
    await Promise.all([cropping, saving, flipping]);

    const written = await fs.promises.readFile(filePath);
    const savedImage = document.createElement("img");
    savedImage.src = "data:image/png;base64," + written.toString("base64");
    await savedImage.decode();
    assert.equal(savedImage.naturalWidth, width);
    assert.equal(savedImage.naturalHeight, cropHeight);
    assert.deepEqual(samplePixel(savedImage, 25, 30), [0, 0, 0, 255]);
    assert.deepEqual(samplePixel(view.refs.image, 25, 30), [255, 255, 255, 255]);
    assert.equal(view.editor.getFileState(), "modified");
  });

  it("skips the queued Save All when the preceding crop publishes no change", async (t) => {
    const { view, filePath, original } = await openFileSample();
    const writeFile = t.mock.method(fs.promises, "writeFile");
    selectCrop(view);
    const encoded = holdCropEncode();
    const cropping = dispatch(view, crop);
    await encoded;
    const saving = lumine.commands.dispatch(lumine.workspace.getElement(), saveAll);
    assert.notEqual(saving, null);

    releaseEncode(null);
    await Promise.all([cropping, saving]);

    assert.equal(
      globalThis.callArgs(writeFile).some(([target]) => target === filePath),
      false,
    );
    assert.equal((await fs.promises.readFile(filePath)).equals(original), true);
    assert.equal(view.editor.getFileState(), "unmodified");
  });

  for (const [label, command] of [
    ["Save", "core:save"],
    ["Save All", saveAll],
  ]) {
    it(`honors the core conflict prompt when queued ${label} reaches a conflicted image`, async (t) => {
      const { view, filePath } = await openFileSample();
      const getConfig = lumine.config.get.bind(lumine.config);
      t.mock.method(lumine.config, "get", (...args) =>
        args[0] === "core.promptOnSaveConflictedFile" && args.length === 1
          ? true
          : getConfig(...args),
      );
      const window = lumine.workspace.getWindowForElement(view.element);
      const confirm = t.mock.method(window, "confirm", async () => 1);
      selectCrop(view);
      const encoded = holdCropEncode();
      const cropping = dispatch(view, crop);
      await encoded;
      const saving = lumine.commands.dispatch(view.element, command);
      assert.equal(confirm.mock.callCount(), 0);
      const externalImage = document.createElement("canvas");
      externalImage.width = externalImage.height = 1;
      const external = Buffer.from(externalImage.toDataURL().split(",")[1], "base64");
      await fs.promises.writeFile(filePath, external);

      releaseEncode();
      await Promise.all([cropping, saving]);

      assert.equal(confirm.mock.callCount(), 1);
      assert.deepEqual(Array.from(confirm.mock.calls.at(-1).arguments[0].buttons), [
        "Overwrite",
        "Cancel",
      ]);
      assert.equal((await fs.promises.readFile(filePath)).equals(external), true);
      assert.equal(view.editor.getFileState(), "conflicted");
    });
  }
});
