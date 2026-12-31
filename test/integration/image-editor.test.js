const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequire } = require("node:module");
let ImageEditor;

// A 1x1 transparent PNG.
const DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function pollUntil(condition, timeoutMs = 15000) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (condition()) {
        resolve();
      } else if (performance.now() - start > timeoutMs) {
        reject(new Error("Timed out waiting for condition"));
      } else {
        requestAnimationFrame(check);
      }
    };
    check();
  });
}

describe("image-editor", () => {
  let workspaceElement, mainModule;
  const samplePath = path.join(__dirname, "../../spec", "fixtures", "sample.png");
  const otherPath = path.join(__dirname, "../../spec", "fixtures", "other.png");

  beforeEach(async () => {
    workspaceElement = lumine.views.getView(lumine.workspace);
    window.attachToDOM(workspaceElement);
    await lumine.packages.activatePackage("tree-view");
    const pkg = await lumine.packages.activatePackage("image-editor");
    mainModule = pkg.mainModule;
    ImageEditor = createRequire(path.join(pkg.path, "package.json"))("./lib/editor");
  });

  describe("opener", () => {
    afterEach(() => {
      lumine.config.unset("image-editor.defaultExtensions");
    });

    it("opens .png URIs as an ImageEditor pane item", async () => {
      const item = await lumine.workspace.open(samplePath);
      assert.equal(item instanceof ImageEditor, true);
      assert.equal(item.getPath(), samplePath);
      assert.equal(item.getTitle(), "sample.png");
      assert.equal(item.getURI(), samplePath);
      const image = item.view.refs.image;
      await pollUntil(() => image.complete && image.naturalWidth > 0);
      assert.equal(image.src.split("?")[0], lumine.application.getMediaURL(samplePath));
      const context = document.createElement("canvas").getContext("2d");
      context.drawImage(image, 0, 0);
      assert.equal(context.getImageData(0, 0, 1, 1).data.length, 4);
    });

    it("does not intercept non-image URIs", async () => {
      const item = await lumine.workspace.open(__filename);
      assert.equal(item instanceof ImageEditor, false);
      assert.equal(lumine.workspace.isTextEditor(item), true);
    });

    it("offers SVG viewing while keeping Text Editor as the automatic default", () => {
      const uri = path.join(__dirname, "../../spec", "fixtures", "drawing.svg");
      const before = lumine.workspace.getPaneItems().slice();
      assert.deepEqual(lumine.workspace.getAvailablePathOpeners(uri), [
        {
          id: "text-editor",
          label: "Text Editor",
          isDefault: true,
          destinations: ["current", "new-window", "detached-window"],
        },
        {
          id: "image-editor",
          label: "Image Editor",
          isDefault: false,
          destinations: ["current", "new-window", "detached-window"],
        },
      ]);
      assert.deepEqual(lumine.workspace.getPaneItems(), before);
      assert.deepEqual(lumine.workspace.getAvailablePathOpeners(samplePath)[0], {
        id: "image-editor",
        label: "Image Editor",
        isDefault: true,
        destinations: ["current", "new-window", "detached-window"],
      });
    });

    it("applies default extension changes immediately, accepting dots and mixed case", () => {
      const svgPath = path.join(__dirname, "../../spec", "fixtures", "drawing.SVG");
      const defaultOpener = (uri) => lumine.workspace.getAvailablePathOpeners(uri)[0].id;

      lumine.config.set("image-editor.defaultExtensions", [" .SvG "]);
      assert.equal(defaultOpener(svgPath), "image-editor");
      assert.equal(defaultOpener(samplePath), "text-editor");

      lumine.config.set("image-editor.defaultExtensions", ["PNG"]);
      assert.equal(defaultOpener(svgPath), "text-editor");
      assert.equal(defaultOpener(samplePath), "image-editor");
    });

    it("allows explicit image opening with no defaults and ignores unsupported extensions", async () => {
      lumine.config.set("image-editor.defaultExtensions", []);
      assert.equal(lumine.workspace.getAvailablePathOpeners(samplePath)[0].id, "text-editor");
      const text = await lumine.workspace.open(samplePath);
      assert.equal(lumine.workspace.isTextEditor(text), true);
      const image = await lumine.workspace.open(samplePath, { opener: "image-editor" });
      assert.equal(image instanceof ImageEditor, true);

      lumine.config.set("image-editor.defaultExtensions", ["js"]);
      const sourcePath = __filename;
      assert.deepEqual(
        lumine.workspace.getAvailablePathOpeners(sourcePath).map(({ id }) => id),
        ["text-editor"],
      );
    });

    it("closes image items before the package is deactivated", async () => {
      const item = await lumine.workspace.open(samplePath);

      await lumine.packages.deactivatePackage("image-editor");

      assert.equal(lumine.workspace.paneForItem(item), undefined);
      assert.equal(item.destroyed, true);
    });
  });

  it("keeps the one-pixel theme frame aligned with the panned and zoomed image", async () => {
    const { view } = await lumine.workspace.open(samplePath);
    const { image, imageContainer } = view.refs;
    await pollUntil(() => view.loaded && image.complete && image.naturalWidth > 0);
    view.element.style.setProperty("--base-border-color", "rgb(10, 20, 30)");
    const frame = imageContainer.querySelector(".image-frame");
    const edges = Array.from(frame.children);
    assert.equal(edges.length, 4);
    for (const edge of edges) {
      const style = getComputedStyle(edge);
      assert.equal(style.backgroundColor, "rgb(10, 20, 30)");
      assert.equal(style.pointerEvents, "none");
    }

    for (const [zoom, x, y] of [
      [0.75, 15, 20],
      [2, 30, 45],
      [3.7, 18.3, 21.65],
      [12.5, -5.2, 9.1],
    ]) {
      view.zoom = zoom;
      view.translateX = x;
      view.translateY = y;
      view.updateTransform({ immediate: true });
      const imageBounds = image.getBoundingClientRect();
      const [top, bottom, left, right] = edges.map((edge) => edge.getBoundingClientRect());
      const ratio = window.devicePixelRatio;
      const stroke = Math.max(1, Math.floor(ratio)) / ratio;
      for (const size of [top.height, bottom.height, left.width, right.width])
        assert.ok(Math.abs(size - stroke) < 0.001, "constant physical stroke");
      for (const [actual, expected] of [
        [left.right, imageBounds.left],
        [right.left, imageBounds.right],
        [top.bottom, imageBounds.top],
        [bottom.top, imageBounds.bottom],
      ])
        assert.ok(
          Math.abs(actual - expected) * ratio <= 0.501,
          "frame follows the nearest device pixel",
        );
      for (const side of [left, right]) {
        assert.ok(Math.abs(side.top - top.bottom) < 0.001, "top corner meets the side");
        assert.ok(Math.abs(side.bottom - bottom.top) < 0.001, "bottom corner meets the side");
      }
      for (const edge of [top, bottom]) {
        assert.ok(Math.abs(edge.left - left.left) < 0.001, "left corner covered");
        assert.ok(Math.abs(edge.right - right.right) < 0.001, "right corner covered");
      }
    }
    view.element.style.setProperty("--base-border-color", "rgb(81, 92, 83)");
    for (const edge of edges)
      assert.equal(getComputedStyle(edge).backgroundColor, "rgb(81, 92, 83)");
  });

  describe("status bar", () => {
    it("hides the whole tile while a non-text center item is active", async () => {
      const image = await lumine.workspace.open(samplePath);
      const pack = lumine.packages.getActivePackage("image-editor");
      const ImageEditorStatusView = createRequire(path.join(pack.path, "package.json"))(
        "./lib/status",
      );
      const statusView = new ImageEditorStatusView({
        addLeftTile: () => ({ destroy() {} }),
      });
      statusView.attach();

      assert.equal(statusView.element.style.display, "");

      const pane = lumine.workspace.getCenter().getActivePane();
      const otherItem = document.createElement("div");
      otherItem.canCopy = () => false;
      pane.addItem(otherItem);
      pane.activateItem(otherItem);

      assert.equal(statusView.element.style.display, "none");

      pane.activateItem(image);
      assert.equal(statusView.element.style.display, "");

      statusView.destroy();
      await pane.destroyItem(otherItem);
    });
  });

  describe("serialization", () => {
    it("round-trips through serialize/deserialize", async () => {
      const item = await lumine.workspace.open(samplePath);
      const state = item.serialize();
      assert.equal(state.deserializer, "ImageEditor");
      assert.equal(state.filePath, samplePath);

      const restored = mainModule.deserialize(state);
      assert.equal(restored instanceof ImageEditor, true);
      assert.equal(restored.getPath(), samplePath);
      restored.destroy();
    });

    it("refuses to deserialize a missing file", () => {
      const restored = mainModule.deserialize({
        filePath: path.join(__dirname, "../../spec", "fixtures", "missing.png"),
      });
      assert.equal(restored, undefined);
    });

    it("serializes temporary views by shared document identity", () => {
      const editor = ImageEditor.fromDataUrl(DATA_URL, "Temp");
      assert.equal(editor.serialize().documentId, editor.document.id);
      editor.destroy();
    });
  });

  describe("saving", () => {
    let tempDir, tempPath;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "image-editor-"));
      tempPath = path.join(tempDir, "sample.png");
      fs.copyFileSync(samplePath, tempPath);
    });

    afterEach(async () => {
      const files = [];
      for (const item of lumine.workspace.getPaneItems()) {
        if (item instanceof ImageEditor) {
          if (item.file) files.push(item.file);
          item.destroy();
        }
      }
      await Promise.all(files.map((file) => file.closed));
      await lumine.packages.deactivatePackage("image-editor");
      await lumine.fileWatchClient.settlePendingTeardown();
      const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(tempDir));
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
        throw new Error("Unsafe image saving scratch directory");
      await fs.promises.rm(tempDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    });

    async function openZoomedView() {
      const item = await lumine.workspace.open(tempPath);
      await item.file.ready;
      const view = item.view;
      await pollUntil(() => view.loaded);
      // The spec workspace has no height, so zoom is set the way a manual zoom
      // leaves it rather than through updateSize, which needs a laid-out element.
      view.disableAutoZoom();
      view.zoom = 2;
      view.translateX = 40;
      view.translateY = -25;
      return { item, view };
    }

    function expectViewport(view) {
      assert.equal(view.zoom, 2);
      assert.equal(view.translateX, 40);
      assert.equal(view.translateY, -25);
    }

    it("publishes one exclusive file state through edits, conflicts, removal, and save", async () => {
      const { item, view } = await openZoomedView();
      const states = [];
      item.onDidChangeFileState((fileState) => states.push(fileState));

      assert.equal(item.getFileState(), "unmodified");
      view.invertColors();
      await pollUntil(() => item.getFileState() === "modified");

      item.noteExternalChange();
      await view.updateImageURI();
      assert.equal(item.getFileState(), "modified");

      item.noteExternalChange();
      item.confirmExternalChange();
      assert.equal(item.getFileState(), "conflicted");

      fs.rmSync(tempPath);
      item.reconcileFile();
      assert.equal(item.getFileState(), "removed");
      await view.undo();
      await pollUntil(
        () =>
          view.refs.image.complete &&
          view.refs.image.naturalWidth > 0 &&
          !view.refs.loadingSpinner.classList.contains("visible"),
      );
      assert.equal(item.getFileState(), "removed");

      assert.equal(await item.save(), true);
      assert.equal(item.getFileState(), "unmodified");
      assert.equal(fs.existsSync(tempPath), true);
      assert.deepEqual(states, ["modified", "conflicted", "removed", "unmodified"]);
    });

    it("prompts for every non-unmodified state unless dirty prompts are disabled", async () => {
      const { item, view } = await openZoomedView();
      assert.equal(item.shouldPromptToSave(), false);

      view.invertColors();
      await pollUntil(() => item.getFileState() === "modified");
      assert.equal(item.shouldPromptToSave(), true);

      item.noteExternalChange();
      item.confirmExternalChange();
      assert.equal(item.shouldPromptToSave(), true);
      item.setFileState("removed");
      assert.equal(item.shouldPromptToSave(), true);

      lumine.config.set("core.promptOnCloseDirtyBuffer", false);
      assert.equal(item.shouldPromptToSave(), false);
    });

    it("does not reload the file it just wrote", async () => {
      const { item, view } = await openZoomedView();
      const src = view.refs.image.src;

      await item.save();
      await pollUntil(() => view.lastSelfWrite != null);

      // Stands in for the watcher event the save raises.
      await view.updateImageURI();
      assert.equal(view.lastSelfWrite.path, tempPath);
      assert.equal(view.refs.image.src, src);
      expectViewport(view);
    });

    it("puts the file's revision in the image URL rather than the clock", async () => {
      const { view } = await openZoomedView();
      const stats = fs.statSync(tempPath);

      assert.ok(view.refs.image.src.includes(`?v=${stats.mtimeMs}-${stats.size}`));

      // Touching the file gives a new key, so the reload is not served the
      // decode the browser already has.
      const later = new Date(stats.mtimeMs + 5000);
      fs.utimesSync(tempPath, later, later);
      await view.updateImageURI();
      await pollUntil(() => !view.refs.image.src.includes(`${stats.mtimeMs}-`));
      assert.ok(view.refs.image.src.includes(`${fs.statSync(tempPath).mtimeMs}-`));
      await pollUntil(
        () =>
          view.refs.image.complete &&
          view.refs.image.naturalWidth > 0 &&
          !view.refs.loadingSpinner.classList.contains("visible"),
      );
    });

    it("does no work when asked to reload a file that has not changed", async () => {
      const { view } = await openZoomedView();
      let loads = 0;
      const subscription = view.onDidLoad(() => loads++);

      // Stands in for a watcher event that reports no actual change. Reloading
      // would decode the image again and reset the undo history on the way, so
      // the load must not be entered at all.
      await view.updateImageURI();

      assert.equal(loads, 0);
      assert.equal(view.loaded, true);
      assert.ok(view.refs.image.naturalWidth > 0);
      assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
      expectViewport(view);

      // A real change still gets through.
      const later = new Date(fs.statSync(tempPath).mtimeMs + 5000);
      fs.utimesSync(tempPath, later, later);
      await view.updateImageURI();
      assert.equal(loads, 1);

      subscription.dispose();
    });

    it("keeps the zoom and pan across a forced reload of the same image", async () => {
      const { view } = await openZoomedView();

      await view.updateImageURI({ force: true });
      expectViewport(view);
    });
  });

  describe("provided image-editor service", () => {
    it("opens temporary editors through the workspace", async (testContext) => {
      const service = mainModule.provideImageEditor();
      assert.equal(typeof service.openFromDataUrl, "function");
      const open = testContext.mock.method(lumine.workspace, "open");

      const editor = await service.openFromDataUrl(DATA_URL, "Test Image");
      assert.equal(editor instanceof ImageEditor, true);
      assert.equal(editor.isTemporary(), true);
      assert.equal(editor.getTitle(), "Test Image");
      assert.equal(editor.getDataUrl(), DATA_URL);
      assert.equal(editor.getFileState(), "modified");
      assert.equal(lumine.workspace.getActivePaneItem(), editor);
      globalThis.assertCalledWith(open, editor);
    });

    it("opens the PNG in the requested pane and keeps the accepted image alive", async () => {
      const workspace = lumine.workspace;
      const source = workspace.getActivePane();
      const pane = source.splitRight({ activate: false });
      const activation = workspace.capturePaneActivation(source);
      const { signal } = new AbortController();
      let editor;
      try {
        editor = await mainModule.provideImageEditor().openFromDataUrl(DATA_URL, "Scoped PNG", {
          pane,
          activation,
          signal,
        });
        assert.equal(workspace.paneForItem(editor), pane);
        assert.equal(editor.getDataUrl(), DATA_URL);
        assert.equal(editor.destroyed, false);
        assert.equal(editor.document.destroyed, false);
        assert.equal(signal.aborted, false);
      } finally {
        activation.dispose();
        editor?.destroy();
      }
    });

    it("releases the image and its document when the workspace open is cancelled", async (testContext) => {
      const workspace = lumine.workspace;
      const pane = workspace.getActivePane();
      const controller = new AbortController();
      const nativeOpen = workspace.open.bind(workspace);
      let created, destroy;
      testContext.mock.method(workspace, "open", (editor, options) => {
        created = editor;
        destroy = testContext.mock.method(editor, "destroy");
        assert.equal(options.pane, pane);
        assert.equal(options.signal, controller.signal);
        const opening = nativeOpen(editor, options);
        controller.abort();
        return opening;
      });

      assert.equal(
        await mainModule.provideImageEditor().openFromDataUrl(DATA_URL, "Cancelled PNG", {
          pane,
          signal: controller.signal,
        }),
        undefined,
      );
      assert.equal(workspace.paneForItem(created), undefined);
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(created.document.destroyed, true);
    });

    it("opens explicitly selected files through the workspace", async (testContext) => {
      const open = testContext.mock.method(lumine.workspace, "open");

      const editor = await lumine.workspace.open(samplePath, { opener: "image-editor" });

      assert.equal(editor instanceof ImageEditor, true);
      assert.equal(editor.getPath(), samplePath);
      globalThis.assertCalledWith(open, samplePath, { opener: "image-editor" });
    });
  });

  describe("provided navigation.adapter service", () => {
    it("handles only ImageEditor items and lists folder images", async () => {
      const adapter = mainModule.provideNavigationAdapter();
      assert.equal(typeof adapter.handlesItem, "function");
      assert.equal(typeof adapter.observeHeaders, "function");
      assert.equal(typeof adapter.navigateTo, "function");

      const item = await lumine.workspace.open(samplePath);
      assert.equal(adapter.handlesItem(item), true);
      assert.equal(adapter.handlesItem({}), false);

      let headers = null;
      const disposable = adapter.observeHeaders(item, (list) => {
        headers = list;
      });
      await pollUntil(() => headers != null && headers.length > 0);

      const names = headers.map((header) => header.text);
      assert.ok(names.includes("sample.png"));
      assert.ok(names.includes("other.png"));
      const current = headers.find((header) => header.currentCount === 1);
      assert.equal(current.text, "sample.png");

      disposable.dispose();
    });

    it("activates the image item through the workspace before navigating it", async (testContext) => {
      const adapter = mainModule.provideNavigationAdapter();
      const item = await lumine.workspace.open(samplePath);
      const open = testContext.mock.method(lumine.workspace, "open");
      const navigate = testContext.mock.method(item.view, "loadImageFromNavigation", () =>
        Promise.resolve(),
      );
      const element = lumine.views.getView(item);
      const focus = testContext.mock.method(element, "focus", () => {});

      await adapter.navigateTo(item, { filePath: otherPath });

      globalThis.assertCalledWith(open, item, { searchAllPanes: true });
      globalThis.assertCalledWith(navigate, otherPath);
      assert.ok(focus.mock.callCount() > 0);
    });
  });

  describe("undo history", () => {
    let item, view;

    beforeEach(async () => {
      item = await lumine.workspace.open(samplePath);
      view = item.view;
      await pollUntil(() => view.loaded);
      view.disableAutoZoom();
    });

    afterEach(() => {
      for (const paneItem of lumine.workspace.getPaneItems()) {
        if (paneItem instanceof ImageEditor) paneItem.destroy();
      }
    });

    /**
     * The image's pixels, so an undo can be checked rather than assumed.
     * Null while a replacement is still decoding, which is the window the
     * polling below is waiting out.
     */
    function currentPixels() {
      const image = view.refs.image;
      if (!image.complete || image.naturalWidth === 0) return null;
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(image, 0, 0);
      return Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data).join();
    }

    it("keeps frames as blobs and puts the pixels back on undo", async () => {
      const before = currentPixels();
      assert.notEqual(before, null);

      view.invertColors();
      await pollUntil(() => view.historyManager.length === 2);
      await pollUntil(() => view.historyManager.history.every((entry) => entry.settled));
      await pollUntil(() => currentPixels() !== null && currentPixels() !== before);

      const entry = view.historyManager.getCurrentState();
      assert.equal(entry.blob instanceof Blob, true);
      assert.equal(entry.imageData, undefined);
      assert.equal(view.refs.image.src.startsWith("blob:"), true);

      await view.undo();
      await pollUntil(() => currentPixels() === before);
      assert.equal(currentPixels(), before);
    });

    it("gives the pooled canvas back only once the encoder has read it", async () => {
      // Returning it any sooner lets the pool resize and clear the canvas out
      // from under the encode, which records a blank frame.
      view.invertColors();
      await pollUntil(() => view.historyManager.length === 2);

      const entry = view.historyManager.getCurrentState();
      await entry.ready;

      assert.notEqual(entry.blob, null);
      assert.ok(entry.blob.size > 0);
    });

    it("encodes an edit once, and shares that one blob with the history", async () => {
      // The displayed pixels used to be encoded for the screen and then again,
      // synchronously and off a second full-size canvas, for the history.
      const real = HTMLCanvasElement.prototype.toBlob;
      let encodes = 0;
      HTMLCanvasElement.prototype.toBlob = function (...args) {
        encodes++;
        return real.apply(this, args);
      };

      try {
        view.historyManager.needsInitialSave = false; // isolate the edit itself
        view.invertColors();
        await pollUntil(() => view.historyManager.length === 1);
        const entry = view.historyManager.getCurrentState();
        await entry.ready;

        assert.equal(encodes, 1);
        assert.equal(entry.compact, false);
        assert.notEqual(entry.blob, null);
      } finally {
        HTMLCanvasElement.prototype.toBlob = real;
      }
    });

    it("keeps a single lossless encoding even with a reduced history depth", async () => {
      const real = HTMLCanvasElement.prototype.toBlob;
      let encodes = 0;
      HTMLCanvasElement.prototype.toBlob = function (...args) {
        encodes++;
        return real.apply(this, args);
      };

      try {
        view.historyManager.needsInitialSave = false;
        view.historyManager.largeImagePixels = 1; // anything counts as large
        view.invertColors();
        await pollUntil(() => view.historyManager.length === 1);
        const entry = view.historyManager.getCurrentState();
        await entry.ready;

        assert.equal(entry.compact, true);
        assert.equal(encodes, 1);
        assert.equal(entry.blob.type, "image/png");
        assert.ok(entry.blob === view.editor.document.pixelBlob, "shares the displayed pixels");
      } finally {
        HTMLCanvasElement.prototype.toBlob = real;
      }
    });

    it("records exactly one state per edit, whichever edit it is", async () => {
      const edits = [
        ["invertColors", () => view.invertColors()],
        ["applySepia", () => view.applySepia()],
        ["rotate", () => view.rotate(90)],
        ["flipHorizontal", () => view.flipHorizontal()],
        ["flipVertical", () => view.flipVertical()],
        ["resizeImage", () => view.resizeImage(4, 4)],
      ];

      for (const [name, run] of edits) {
        view.historyManager.reset();
        view.historyManager.needsInitialSave = false;

        run();
        await pollUntil(() => view.historyManager.length === 1, 10000);
        const entry = view.historyManager.getCurrentState();
        await entry.ready;
        await pollUntil(() => view.refs.image.complete && view.refs.image.naturalWidth > 0);

        assert.equal(view.historyManager.length, 1, name);
        assert.equal(entry.blob instanceof Blob, true, name);
        assert.equal(entry.imageWidth, view.refs.image.naturalWidth, name);
        assert.equal(entry.imageHeight, view.refs.image.naturalHeight, name);
      }
    });

    it("resizes the canvas to an out-of-bounds selection with transparent padding", async () => {
      const before = currentPixels().split(",").map(Number);
      const oldTranslateX = view.translateX;
      const oldTranslateY = view.translateY;

      view.historyManager.reset();
      view.historyManager.needsInitialSave = false;
      view.setSelectionVisibility(true);
      view.selectionStartImg = { x: -1, y: -1 };
      view.selectionEndImg = { x: 3, y: 3 };
      view.resizeCanvasToSelection();

      await pollUntil(
        () =>
          view.refs.image.complete &&
          view.refs.image.naturalWidth === 4 &&
          view.refs.image.naturalHeight === 4,
      );
      await pollUntil(() => view.refs.selectionBox.style.display === "none");

      const canvas = document.createElement("canvas");
      canvas.width = 4;
      canvas.height = 4;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(view.refs.image, 0, 0);
      const after = Array.from(ctx.getImageData(0, 0, 4, 4).data);

      assert.deepEqual(after.slice(0, 4), [0, 0, 0, 0]);
      assert.deepEqual(after.slice(20, 24), before.slice(0, 4));
      assert.deepEqual(after.slice(60, 64), [0, 0, 0, 0]);
      assert.ok(Math.abs(view.translateX - (oldTranslateX - view.zoom)) < 0.5 * 10 ** -8);
      assert.ok(Math.abs(view.translateY - (oldTranslateY - view.zoom)) < 0.5 * 10 ** -8);
      assert.equal(view.historyManager.length, 1);
    });

    it("keeps the pool stocked instead of dropping what it borrows", async () => {
      // Six of the edit paths never gave their canvases back, so the pool was
      // always empty and every operation allocated afresh.
      view.historyManager.needsInitialSave = false;
      await view.flipHorizontal();

      assert.equal(view.historyManager.length, 1);
      assert.equal(view.historyManager.getCurrentState().settled, true);
      assert.ok(view.canvasPool.pool.length > 0);
    });

    it("shows a free-rotate preview without recording it", async () => {
      view.historyManager.needsInitialSave = false;
      const before = view.historyManager.length;

      view.applyRotatePreview(view.refs.image.src, 2, 2, 30, true);
      await pollUntil(() => view.refs.image.naturalWidth !== 2);

      assert.equal(view.historyManager.length, before);
    });

    it("keeps showing the frame it is on when the history is thrown away", async () => {
      // A save resets the history while the image element is still pointed at
      // whatever undo left on screen. When the history owned that URL, the
      // reset revoked it out from under the view.
      view.invertColors();
      await pollUntil(() => view.historyManager.length === 2);
      await pollUntil(() => view.historyManager.history.every((entry) => entry.settled));

      await view.undo();
      await pollUntil(() => view.refs.image.complete && view.refs.image.naturalWidth > 0);
      const shown = view.refs.image.src;
      assert.equal(shown.startsWith("blob:"), true);

      view.historyManager.reset();

      // Still decodable: a fresh element loading the same URL must succeed.
      const probe = new Image();
      const loaded = await new Promise((resolve) => {
        probe.onload = () => resolve(true);
        probe.onerror = () => resolve(false);
        probe.src = shown;
      });
      assert.equal(loaded, true);
    });

    it("releases every frame when the editor goes away", async () => {
      view.invertColors();
      await pollUntil(() => view.historyManager.length === 2);
      await pollUntil(() => view.historyManager.history.every((entry) => entry.settled));

      const entries = view.historyManager.history.slice();
      const blobs = await Promise.all(entries.map((e) => view.historyManager.blobFor(e)));
      assert.equal(
        blobs.every((blob) => blob instanceof Blob),
        true,
      );

      item.destroy();

      assert.equal(
        entries.every((entry) => entry.released && entry.blob === null),
        true,
      );
    });
  });

  describe("running a filter", () => {
    let item, view;

    beforeEach(async () => {
      item = await lumine.workspace.open(samplePath);
      view = item.view;
      await pollUntil(() => view.loaded);
      view.historyManager.needsInitialSave = false;
    });

    afterEach(() => {
      for (const paneItem of lumine.workspace.getPaneItems()) {
        if (paneItem instanceof ImageEditor) paneItem.destroy();
      }
    });

    it("completes an operation that waits for the spinner to paint", async () => {
      view.blurImage(1);
      await pollUntil(() => view.historyManager.length === 1, 10000);
      await view.historyManager.getCurrentState().ready;

      assert.equal(view.historyManager.getCurrentState().blob instanceof Blob, true);
      assert.equal(view.filterInProgress, false);
    });

    it("refuses a read-only image before doing the work, not after", async () => {
      const encoded = [];
      const real = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (...args) {
        encoded.push(1);
        return real.apply(this, args);
      };
      view.readOnly = true;

      try {
        view.applySepia();
        assert.equal(encoded.length, 0);
        assert.equal(view.historyManager.length, 0);
      } finally {
        HTMLCanvasElement.prototype.toBlob = real;
        view.readOnly = false;
      }
    });

    it("still transforms a read-only image, without recording an undo state", async () => {
      // The SVG paths have always rasterised and rotated on screen; Save As is
      // how that gets kept. Only the undo state was ever refused.
      view.readOnly = true;
      const before = view.refs.image.src;

      let published = false;
      const subscription = view.onDidUpdate(() => (published = true));

      try {
        view.rotate(90);
        // The fixture is square, so the dimensions cannot show the rotation
        // happened; the new source can. Waiting on did-update rather than on
        // the element, so the load handler has finished before we look.
        await pollUntil(() => view.refs.image.src !== before);
        await pollUntil(() => published);

        assert.equal(view.refs.image.src.startsWith("blob:"), true);
        assert.equal(view.historyManager.length, 0);
        assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
      } finally {
        subscription.dispose();
        view.readOnly = false;
      }
    });

    it("clears the spinner when a filter refuses a read-only image", () => {
      assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
      view.readOnly = true;

      try {
        view.applySepia();
        assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
      } finally {
        view.readOnly = false;
      }
    });

    it("falls back to the whole image when a selection has been dragged flat", async () => {
      // A visible selection with no area used to refuse everywhere except
      // auto-adjust, which quietly dropped it and treated the whole image as
      // the target. All ten do that now.
      view.setSelectionVisibility(true);
      view.selectionStartImg = { x: 1, y: 1 };
      view.selectionEndImg = { x: 1, y: 2 };
      assert.equal(view.getSelectionArea(), null);

      view.invertColors();
      await pollUntil(() => view.historyManager.length === 1);

      assert.equal(view.historyManager.getCurrentState().imageWidth, 2);
    });

    it("checks the image is loaded on every filter, not four of ten", () => {
      view.loaded = false;
      const before = view.historyManager.length;

      // These four went straight to naturalWidth without checking.
      view.applyBrightnessContrast(10, 10);
      view.applySaturation(10);
      view.applyHueShift(90);
      view.applyPosterize(4);

      assert.equal(view.historyManager.length, before);
      view.loaded = true;
    });
  });

  describe("moving off unsaved edits", () => {
    let item, view, asked, answer, realConfirm;

    beforeEach(async () => {
      item = await lumine.workspace.open(samplePath);
      view = item.view;
      // Loading an image and publishing its folder order are independent.
      // Exercise the guard once the user can actually step to the next file.
      await conditionPromise(
        () => view.loaded && view.canNavigateImage("nextImage"),
        "image and folder order ready",
      );
      // The initial frame is wanted here: modified means there is a state to
      // go back to, which takes two.
      asked = [];
      answer = 1;
      realConfirm = lumine.window.confirm;
      lumine.window.confirm = (options) => {
        asked.push(options);
        return Promise.resolve(answer);
      };
    });

    afterEach(() => {
      lumine.window.confirm = realConfirm;
      for (const paneItem of lumine.workspace.getPaneItems()) {
        if (paneItem instanceof ImageEditor) paneItem.destroy();
      }
    });

    async function makeDirty() {
      view.invertColors();
      await pollUntil(() => view.historyManager.length === 2);
      await pollUntil(() => view.isModified());
    }

    it("says nothing when there is nothing to lose", async () => {
      const before = view.editor.getPath();
      assert.equal(await view.nextImage(), true);
      assert.notEqual(view.editor.getPath(), before);

      assert.equal(asked.length, 0);
    });

    it("asks before an arrow key would throw the edits away", async () => {
      // Reloading has always refused to overwrite unsaved work; stepping to
      // the next image went straight past that and reset the history on
      // arrival, so the edits went without a word.
      await makeDirty();
      const before = view.editor.getPath();

      answer = 1; // Cancel
      await view.nextImage();

      assert.equal(asked.length, 1);
      assert.deepEqual(asked[0].buttons, ["Save", "Cancel", "Don't Save"]);
      assert.equal(view.editor.getPath(), before);
      assert.equal(view.isModified(), true);
    });

    it("goes anyway when told to", async () => {
      await makeDirty();
      const before = view.editor.getPath();

      answer = 2; // Don't Save
      assert.equal(await view.nextImage(), true);
      assert.notEqual(view.editor.getPath(), before);
    });

    it("guards every way out, not just the arrow keys", async () => {
      await makeDirty();
      answer = 1;

      // Two entry points that would both move: the guard sits in the load
      // itself, so it does not matter which command got there.
      await view.firstImage();
      await view.previousImage();

      assert.equal(asked.length, 2);
    });
  });

  describe("the legacy compressed undo format", () => {
    /** Round-trip a half-transparent canvas and report the alpha that survived. */
    async function alphaAfter(type, quality) {
      const canvas = document.createElement("canvas");
      canvas.width = 2;
      canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.fillStyle = "rgba(255, 0, 0, 1)";
      ctx.fillRect(0, 0, 1, 1); // opaque red beside a transparent pixel

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
      if (!blob) return null;

      const url = URL.createObjectURL(blob);
      try {
        const image = new Image();
        await new Promise((resolve, reject) => {
          image.onload = resolve;
          image.onerror = reject;
          image.src = url;
        });
        const out = document.createElement("canvas");
        out.width = 2;
        out.height = 1;
        const outCtx = out.getContext("2d", { willReadFrequently: true });
        outCtx.drawImage(image, 0, 0);
        return Array.from(outCtx.getImageData(0, 0, 2, 1).data);
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    it("keeps transparency, which is what the old format destroyed", async () => {
      const webp = await alphaAfter("image/webp", 0.92);
      assert.notEqual(webp, null);
      assert.equal(webp[7], 0, "the transparent pixel stays transparent");
      assert.equal(webp[3], 255, "the opaque one stays opaque");

      // The reason for the change, stated as a fact about the format rather
      // than a claim: JPEG carries no alpha channel at all, so the pixel comes
      // back fully opaque over whatever it was flattened onto.
      const jpeg = await alphaAfter("image/jpeg", 0.95);
      assert.equal(jpeg[7], 255, "JPEG loses the transparency");
    });
  });

  describe("blob URL ownership", () => {
    let view, minted, revoked, createObjectURL, revokeObjectURL;

    beforeEach(async () => {
      const item = await lumine.workspace.open(samplePath);
      view = item.view;
      await pollUntil(() => view.loaded);

      minted = [];
      revoked = [];
      createObjectURL = URL.createObjectURL;
      revokeObjectURL = URL.revokeObjectURL;
      URL.createObjectURL = (...args) => {
        const url = createObjectURL(...args);
        minted.push(url);
        return url;
      };
      URL.revokeObjectURL = (url) => {
        revoked.push(url);
        return revokeObjectURL(url);
      };
    });

    afterEach(() => {
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;
      for (const item of lumine.workspace.getPaneItems()) {
        if (item instanceof ImageEditor) item.destroy();
      }
    });

    /** A blob of the current image, standing in for one an edit produces. */
    async function freshBlob() {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 2;
      canvas.getContext("2d").drawImage(view.refs.image, 0, 0);
      return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    }

    async function showAFreshBlob() {
      const url = view.setImageSource(URL.createObjectURL(await freshBlob()));
      await pollUntil(() => view.refs.image.src === url && view.refs.image.complete);
      return url;
    }

    it("holds on to a blob URL until its replacement has loaded", async () => {
      const first = await showAFreshBlob();
      assert.ok(!revoked.includes(first));

      const blob = await freshBlob();
      const second = view.setImageSource(URL.createObjectURL(blob));
      // Still on screen: the replacement has not decoded yet, and releasing
      // here would leave nothing to fall back to if it never does.
      assert.ok(!revoked.includes(first));

      await pollUntil(() => revoked.includes(first));
      assert.ok(!revoked.includes(second));
      assert.equal(view.refs.image.src, second);
    });

    it("keeps a pinned source alive across swaps, and lets it go afterwards", async () => {
      const pinned = await showAFreshBlob();
      view.pinImageUrl(pinned);

      await showAFreshBlob();
      await showAFreshBlob();
      assert.ok(!revoked.includes(pinned));

      // Put it back the way a free-rotate cancel does; it is on screen again,
      // so unpinning must not release it.
      view.setImageSource(pinned);
      await pollUntil(() => view.refs.image.src === pinned);
      view.unpinImageUrl(pinned);
      assert.ok(!revoked.includes(pinned));
    });

    it("releases a pinned URL it is no longer showing", async () => {
      const pinned = await showAFreshBlob();
      view.pinImageUrl(pinned);
      await showAFreshBlob();

      view.unpinImageUrl(pinned);
      assert.ok(revoked.includes(pinned));
    });

    it("hands back every blob URL it still owns when the view goes away", async () => {
      const shown = await showAFreshBlob();
      const held = URL.createObjectURL(new Blob(["x"]));
      const load = view.loadingAbortController;
      view.pinImageUrl(held);

      view.editor.destroy();

      assert.equal(load.cancelled, true);
      assert.equal(view.refs.image.hasAttribute("src"), false);
      assert.ok(revoked.includes(shown));
      assert.ok(revoked.includes(held));
      assert.equal(
        minted.every((url) => revoked.includes(url)),
        true,
      );
    });
  });

  describe("the directory listing", () => {
    let item, view, reads, directoryService, now;

    beforeEach(async (t) => {
      now = Date.now();
      t.mock.method(Date, "now", () => now);
      await lumine.packages.deactivatePackage("tree-view");
      reads = 0;
      directoryService = lumine.packages.serviceHub.provide("tree-view.directory", "1.0.0", {
        async listFiles() {
          reads++;
          return [otherPath, samplePath];
        },
        watchDirectory() {
          return { ready: Promise.resolve(), dispose() {} };
        },
        onDidChange() {
          return { dispose() {} };
        },
      });
      item = await lumine.workspace.open(samplePath);
      view = item.view;
      await pollUntil(() => view.loaded);
    });

    afterEach(() => {
      directoryService.dispose();
      for (const paneItem of lumine.workspace.getPaneItems()) {
        if (paneItem instanceof ImageEditor) paneItem.destroy();
      }
    });

    it("is read once across a round trip through the next and previous image", async () => {
      await view.nextImage();
      await pollUntil(() => view.editor.getPath() !== samplePath);
      now += 50; // The next input is outside the navigation throttle.
      await view.previousImage();
      await pollUntil(() => view.editor.getPath() === samplePath);

      assert.equal(reads, 1);
    });

    it("is consulted once per step, for the boundary and the step together", async (testContext) => {
      // Taken separately, the boundary check and the step were two awaits with
      // a window between them: a file event can invalidate the cache in that
      // window, and the overlay would then describe a boundary the step no
      // longer sees.
      const real = view.navigator.getFileList.bind(view.navigator);
      let calls = 0;
      view.navigator.getFileList = (...args) => {
        calls++;
        return real(...args);
      };
      const loadImage = view.loadImageFromNavigation.bind(view);
      testContext.mock.method(view, "loadImageFromNavigation", (target) => {
        // Counter refreshes after relocation are independent consumers. The
        // boundary and target must already agree before relocation starts.
        assert.equal(calls, 1);
        return loadImage(target);
      });

      try {
        await view.nextImage();
        await pollUntil(() => view.editor.getPath() !== samplePath);
        assert.equal(view.loadImageFromNavigation.mock.callCount(), 1);
        assert.equal(reads, 1);
      } finally {
        delete view.navigator.getFileList;
      }
    });

    it("is read again when the user explicitly asks for a reload", async () => {
      // A plain load says nothing about the folder. Asking for a reload does:
      // it means read it all again, and the folder is part of that.
      await view.nextImage();
      await pollUntil(() => view.editor.getPath() !== samplePath);
      assert.equal(reads, 1);

      await view.updateImageURI({ force: true });
      await pollUntil(() => view.loaded);
      now += 50; // The next input is outside the navigation throttle.
      await view.previousImage();
      await pollUntil(() => view.editor.getPath() === samplePath);

      assert.equal(reads, 2);
    });

    it("outlives an ordinary reload of the image itself", async () => {
      // A load the watcher asks for says nothing about what is in the folder,
      // but it used to throw the listing away on its way out, so the next step
      // paid for a full re-read. Only an explicit reload does that now.
      await view.nextImage();
      await pollUntil(() => view.editor.getPath() !== samplePath);
      assert.equal(reads, 1);

      // Touched, so the load is not waved through as already showing.
      const current = view.editor.getPath();
      const later = new Date(fs.statSync(current).mtimeMs + 5000);
      fs.utimesSync(current, later, later);
      await view.updateImageURI();
      await pollUntil(() => view.loaded);

      now += 50; // The next input is outside the navigation throttle.
      await view.previousImage();
      await pollUntil(() => view.editor.getPath() === samplePath);
      assert.equal(reads, 1);
    });

    it("hands external callers a copy they cannot corrupt", async () => {
      const list = await view.getFileList();
      const before = view.navigator.fileListCache.files.slice();

      list.files.reverse();

      assert.deepEqual(view.navigator.fileListCache.files, before);
    });

    it("is invalidated by its provider without reaching through the view getter", async () => {
      // The getter builds a view when there is none, running statSync and
      // starting a load, so a policy change would have
      // materialized one for every image tab that had so far avoided it.
      await view.getFileList();
      let getterCalls = 0;
      const inherited = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(item), "view");
      Object.defineProperty(item, "view", {
        configurable: true,
        get() {
          getterCalls++;
          return inherited.get.call(this);
        },
      });

      try {
        mainModule.invalidateNavigationCaches();

        assert.equal(getterCalls, 0);
        assert.equal(view.navigator.fileListCache.directoryKey, null);
        assert.equal(view.navigator.fileListCache.files.length, 0);
      } finally {
        delete item.view;
      }
    });
  });
});
