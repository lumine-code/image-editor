const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const path = require("node:path");

describe("displayed image readiness", () => {
  const selectAll = "image-editor:select-all";
  let pack, item, subscriptions, releaseDecode;

  let mocks;
  beforeEach(async (t) => {
    mocks = t.mock;

    window.attachToDOM(lumine.workspace.getElement());
    pack = await lumine.packages.activatePackage("image-editor");
    subscriptions = [];
    releaseDecode = null;
  });

  afterEach(async () => {
    const file = item?.file;
    for (const subscription of subscriptions) subscription.dispose();
    item?.destroy();
    item = null;
    releaseDecode?.();
    await file?.closed;
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  function holdDisplayDecode(view) {
    const image = view.refs.image;
    const nativeDecode = image.decode.bind(image);
    const decoded = Promise.withResolvers();
    const release = Promise.withResolvers();
    releaseDecode = release.resolve;
    let intercept = true;
    mocks.method(image, "decode", async () => {
      if (!intercept) return nativeDecode();
      intercept = false;
      await nativeDecode();
      decoded.resolve();
      await release.promise;
    });
    return decoded.promise;
  }

  function observeLoad(view) {
    const didLoad = mock.fn();
    subscriptions.push(view.onDidLoad(didLoad));
    return didLoad;
  }

  function holdLargeDecode() {
    // At 4 MP a flat PNG is still far below the compressed file size threshold.
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2000;
    canvas.getContext("2d").fillRect(0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL();
    canvas.width = 0;
    const nativeDecode = HTMLImageElement.prototype.decode;
    const release = Promise.withResolvers();
    releaseDecode = release.resolve;
    let held = false;
    mocks.method(HTMLImageElement.prototype, "decode", async function () {
      await nativeDecode.call(this);
      if (!held && !this.isConnected && this.naturalWidth === 2000) {
        held = true;
        await release.promise;
      }
    });
    return { url, wait: () => conditionPromise(() => held, "offscreen decode") };
  }

  async function openLargeFile() {
    const { url, wait } = holdLargeDecode();
    const file = path.join(globalThis.createTempDirectory("image-open-"), "large.png");
    const png = Buffer.from(url.split(",")[1], "base64");
    require("node:fs").writeFileSync(file, png);
    item = await lumine.workspace.open(file);
    assert.ok(png.length < item.view.largeImageThreshold);
    await wait();
    assert.equal(item.view.refs.image.hasAttribute("src"), false);
    return item.view;
  }

  async function openFile() {
    item = await lumine.workspace.open(path.join(pack.path, "spec/fixtures/sample.png"));
    const view = item.view;
    await conditionPromise(() => view.loaded && view.refs.image.complete && !view.pixelSyncPromise);
    return view;
  }

  it("applies the configured history limits to a new document in the same pane", async () => {
    const view = await openFile();
    const first = view.historyManager;
    const size = lumine.config.get("image-editor.maxHistorySize");
    const pixels = lumine.config.get("image-editor.largeImagePixelThreshold");
    try {
      lumine.config.set("image-editor.maxHistorySize", 17);
      lumine.config.set("image-editor.largeImagePixelThreshold", 3);
      const pathToImage = path.join(pack.path, "spec/fixtures/other.png");
      assert.equal(await view.loadImageFromNavigation(pathToImage), true);
      assert.ok(item.view === view, "kept the same view");
      assert.ok(view.historyManager !== first, "changed the backing document");
      assert.equal(view.historyManager.maxHistorySize, 17);
      assert.equal(view.historyManager.largeImagePixels, 3_000_000);
    } finally {
      lumine.config.set("image-editor.maxHistorySize", size);
      lumine.config.set("image-editor.largeImagePixelThreshold", pixels);
    }
  });

  it("uses the asynchronous file size on first presentation without statting again in the view", async (t) => {
    const fs = require("node:fs");
    const file = path.join(pack.path, "spec/fixtures/sample.png");
    const Editor = createRequire(path.join(pack.path, "package.json"))("./lib/editor");
    item = new Editor(file);
    await item.file.ready;
    const size = (await fs.promises.stat(file)).size;
    const stat = t.mock.method(fs, "statSync");
    const view = item.view;
    const syncReads = stat.mock.calls.filter(({ arguments: args }) => args[0] === file);
    stat.mock.restore();
    assert.equal(syncReads.length, 0);
    let presented;
    subscriptions.push(view.onDidLoad(() => (presented = view.imageSize)));
    await lumine.workspace.open(item);
    await conditionPromise(() => view.loaded);
    assert.equal(presented, size);
  });

  it("shows a copied manual viewport and selection before display decode settles", async () => {
    const source = await openFile();
    source.disableAutoZoom();
    source.zoom = 3;
    source.translateX = 53;
    source.translateY = -9;
    await source.selectAll();
    const copy = await item.copy();
    const view = copy.view;
    const decoded = holdDisplayDecode(view);
    try {
      await lumine.workspace.open(copy);
      await decoded;
      assert.equal(view.loaded, false);
      assert.deepEqual(view.renderedTransform, { zoom: 3, translateX: 53, translateY: -9 });
      assert.equal(view.selectionVisible, true);
      assert.equal(view.refs.selectionBox.style.left, "53px");
      assert.equal(view.refs.selectionBox.style.top, "-9px");
      releaseDecode();
      await conditionPromise(() => view.loaded);
      assert.deepEqual(view.renderedTransform, { zoom: 3, translateX: 53, translateY: -9 });
    } finally {
      releaseDecode();
      copy.destroy();
    }
  });

  it("waits for the displayed element before reporting readiness or processing commands on first open", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 7;
    canvas.height = 5;
    canvas.getContext("2d").fillRect(0, 0, 7, 5);
    const requireFromPackage = createRequire(path.join(pack.path, "package.json"));
    const ImageEditor = requireFromPackage("./lib/editor");
    item = ImageEditor.fromDataUrl(canvas.toDataURL(), "New image");
    const view = item.view;
    const decoded = holdDisplayDecode(view);
    const didLoad = observeLoad(view);
    await lumine.workspace.open(item);
    await decoded;

    const selecting = lumine.commands.dispatch(view.element, selectAll);
    await flushMicrotasks();
    assert.equal(view.loaded, false);
    assert.equal(didLoad.mock.callCount(), 0);
    assert.equal(view.selectionVisible, false);

    releaseDecode();
    await selecting;
    await conditionPromise(() => view.selectionVisible);
    assert.equal(view.loaded, true);
    assert.equal(didLoad.mock.callCount(), 1);
    assert.deepEqual(view.selectionEndImg, { x: 7, y: 5 });
  });

  it("keeps a large data URL and its frame hidden and queues selection during the first decode", async () => {
    const { url, wait } = holdLargeDecode();
    item = await pack.mainModule.openFromDataUrl(url, "Large image");
    const view = item.view;
    const didLoad = observeLoad(view);
    await wait();
    const selecting = lumine.commands.dispatch(view.element, selectAll);
    await flushMicrotasks();
    assert.equal(view.refs.image.hasAttribute("src"), false);
    assert.equal(view.refs.image.style.display, "none");
    assert.equal(view.refs.frameTop.style.transform, "");
    assert.equal(view.loaded, false);
    assert.equal(view.selectionVisible, false);

    releaseDecode();
    await selecting;
    await conditionPromise(() => view.selectionVisible, "selection after decode");
    assert.equal(didLoad.mock.callCount(), 1);
    assert.equal(view.refs.image.naturalWidth, 2000);
    assert.deepEqual(view.selectionEndImg, { x: 2000, y: 2000 });
  });

  it("waits for the first paint before accepting commands and still predecodes replacements", async () => {
    const firstPaint = require("../../lib/first-paint");
    // Exercise the initial path without allocating an 8K canvas in CI.
    mocks.method(firstPaint, "canWaitForPaint", () => true);
    const release = Promise.withResolvers();
    releaseDecode = release.resolve;
    const wait = mocks.method(firstPaint, "waitForPaint", () => release.promise);
    item = await lumine.workspace.open(path.join(pack.path, "spec/fixtures/sample.png"));
    const view = item.view;
    const didLoad = observeLoad(view);
    await conditionPromise(() => wait.mock.callCount() === 1, "waiting for first paint");
    assert.ok(wait.mock.calls[0].arguments[0] === view.refs.image, "waited for visible image");
    const selecting = view.selectAll();
    await flushMicrotasks();
    assert.equal(view.loaded, false);
    assert.equal(view.selectionVisible, false);
    releaseDecode();
    await selecting;
    assert.equal(view.loaded, true);
    assert.equal(view.selectionVisible, true);
    assert.equal(didLoad.mock.callCount(), 1);
    await view.updateImageURI({ force: true });
    assert.equal(wait.mock.callCount(), 1);
    assert.equal(didLoad.mock.callCount(), 2);
  });

  it("discards a late first decode of a highly compressed file after navigation", async () => {
    const view = await openLargeFile();
    const didLoad = observeLoad(view);
    const destination = path.join(pack.path, "spec/fixtures/other.png");
    assert.equal(await view.loadImageFromNavigation(destination), true);
    releaseDecode();
    await flushMicrotasks();
    assert.equal(item.getPath(), destination);
    assert.equal(view.refs.image.naturalWidth, 2);
    assert.equal(view.originalWidth, 2);
    assert.equal(didLoad.mock.callCount(), 1);
  });

  it("resumes the original first load if a pending tab cannot open its replacement", async () => {
    const view = await openLargeFile();
    const didLoad = observeLoad(view);
    const file = item.getPath();
    await assert.rejects(view.loadImageFromNavigation(file + ".missing", { pending: true }), {
      code: "ENOENT",
    });
    await conditionPromise(() => view.loaded, "original tab restored");
    releaseDecode();
    await flushMicrotasks();
    assert.equal(item.getPath(), file);
    assert.equal(view.refs.image.naturalWidth, 2000);
    assert.equal(didLoad.mock.callCount(), 1);
  });

  it("keeps a queued selection behind a newer first image supplied by a split", async () => {
    const view = await openLargeFile();
    const releaseFirst = releaseDecode;
    const displayed = holdDisplayDecode(view);
    const selecting = view.selectAll();
    const copy = await item.copy();
    try {
      await lumine.workspace.open(copy, { split: "right" });
      await displayed;
      assert.equal(view.loaded, false);
      assert.equal(view.selectionVisible, false);
      releaseDecode();
      await selecting;
      assert.equal(view.loaded, true);
      assert.equal(view.selectionVisible, true);
      assert.deepEqual(view.selectionEndImg, { x: 2000, y: 2000 });
    } finally {
      releaseFirst();
      copy.destroy();
    }
  });

  it("releases a command waiting for the initial decode when the tab closes", async () => {
    const { url, wait } = holdLargeDecode();
    item = await pack.mainModule.openFromDataUrl(url, "Closing image");
    const view = item.view;
    await wait();
    const selecting = view.selectAll();
    item.destroy();
    await selecting;
    releaseDecode();
    await flushMicrotasks();
    assert.equal(view.loaded, false);
    assert.equal(view.selectionVisible, false);
    assert.equal(view.pixelSyncPromise, null);
  });

  it("keeps navigation and pixel commands pending until the destination is displayed", async () => {
    const view = await openFile();
    const decoded = holdDisplayDecode(view);
    const didLoad = observeLoad(view);
    const destination = path.join(pack.path, "spec/fixtures/other.png");
    let finished = false;
    const navigating = view.loadImageFromNavigation(destination).then((result) => {
      finished = true;
      return result;
    });
    await decoded;

    const selecting = lumine.commands.dispatch(view.element, selectAll);
    await flushMicrotasks();
    assert.equal(finished, false);
    assert.equal(didLoad.mock.callCount(), 0);
    assert.equal(view.selectionVisible, false);

    releaseDecode();
    assert.equal(await navigating, true);
    await selecting;
    await conditionPromise(() => view.selectionVisible);
    assert.equal(item.getPath(), destination);
    assert.equal(didLoad.mock.callCount(), 1);
    assert.deepEqual(view.selectionEndImg, { x: 2, y: 2 });
  });

  it("fits a copied image to a resize before display decode settles", async () => {
    const source = await openFile();
    source.zoomMode = "fit-width";
    const copy = await item.copy();
    const view = copy.view;
    const decoded = holdDisplayDecode(view);
    try {
      view.element.style.cssText = "position:absolute;width:300px;height:300px;top:0;left:0";
      const container = view.refs.imageContainer;
      container.style.cssText = "flex:none;width:120px;height:100px";
      await lumine.workspace.open(copy);
      await decoded;
      container.style.width = "60px";
      await conditionPromise(() => view.renderedTransform.zoom === 30, "fit while decoding");
      assert.equal(view.loaded, false);
      assert.equal(view.renderedTransform.translateX, 0);
      releaseDecode();
      await conditionPromise(() => view.loaded);
      assert.equal(view.renderedTransform.zoom, 30);
    } finally {
      releaseDecode();
      copy.destroy();
    }
  });

  it("does not report readiness for a superseded presentation", async () => {
    const view = await openFile();
    const decoded = holdDisplayDecode(view);
    const didLoad = observeLoad(view);
    const initialPath = item.getPath();
    const first = view.loadImageFromNavigation(path.join(pack.path, "spec/fixtures/other.png"));
    await decoded;

    assert.equal(await view.loadImageFromNavigation(initialPath), true);
    assert.equal(didLoad.mock.callCount(), 1);

    releaseDecode();
    assert.equal(await first, false);
    assert.equal(didLoad.mock.callCount(), 1);
    assert.equal(item.getPath(), initialPath);
  });
});
