const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Disposable } = require("lumine");

describe("image-editor tree directory navigation", () => {
  let main, directory, temporary, image, view, leases, providers;
  let original, copy, last, hidden, text;

  beforeEach(async () => {
    leases = [];
    providers = [];
    temporary = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporary, "image-tree-navigation-")),
    );
    original = path.join(directory, "IMG_3939.png");
    copy = path.join(directory, "IMG_3939 - Copy.png");
    last = path.join(directory, "IMG_3940.png");
    hidden = path.join(directory, "hidden.png");
    text = path.join(directory, "notes.txt");
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.deactivatePackage("tree-view");
    const pack = await lumine.packages.activatePackage("image-editor");
    main = pack.mainModule;
    for (const file of [original, copy, last, hidden])
      fs.copyFileSync(path.join(pack.path, "spec/fixtures/sample.png"), file);
    fs.writeFileSync(text, "Not an image.");
    image = await lumine.workspace.open(original);
    view = image.view;
    await conditionPromise(() => view.loaded && view.refs.image.complete);
  });

  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    const files = [];
    const picker = view?.fileListView?.selectListHost;
    for (const item of lumine.workspace.getPaneItems()) {
      if (item.file) files.push(item.file);
      item.destroy?.();
    }
    await picker?.destroy();
    await Promise.all(files.map((file) => file.closed));
    if (lumine.packages.isPackageLoaded("image-editor"))
      await lumine.packages.unloadPackage("image-editor");
    for (const provider of providers) {
      assert.equal(provider.listeners.size, 0);
      assert.equal(provider.watchers.size, 0);
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(fs.realpathSync.native(directory)) !== temporary ||
      !path.basename(directory).startsWith("image-tree-navigation-")
    )
      throw Error("Unsafe image tree navigation cleanup");
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });

  function provider(files) {
    const service = {
      files,
      listeners: new Set(),
      watchers: new Set(),
      retiredListeners: 0,
      retiredWatches: 0,
      listFiles: mock.fn(async () => service.files.slice()),
      watchDirectory: mock.fn((directory, callback) => {
        const watcher = { directory, callback };
        service.watchers.add(watcher);
        return Object.assign(
          new Disposable(() => {
            service.watchers.delete(watcher);
            service.retiredWatches++;
          }),
          { ready: service.ready ?? Promise.resolve() },
        );
      }),
      onDidChange(callback) {
        service.listeners.add(callback);
        return new Disposable(() => {
          service.listeners.delete(callback);
          service.retiredListeners++;
        });
      },
      change(files) {
        service.files = files;
        for (const callback of service.listeners) callback();
      },
    };
    providers.push(service);
    return service;
  }

  function provide(service) {
    const lease = lumine.packages.serviceHub.provide("tree-view.directory", "1.0.0", service);
    leases.push(lease);
    return lease;
  }

  async function navigate(command, expected) {
    view.lastNavigationTime = 0;
    lumine.commands.dispatch(image.element, command);
    await conditionPromise(
      () => image.getPath() === expected && view.loaded && view.refs.image.complete,
    );
  }

  describe("opening a folder", () => {
    const opener = "image-editor:folder";

    it("offers the folder choice only while a directory provider is available", async () => {
      const choices = () => lumine.workspace.getAvailablePathOpeners(directory).map(({ id }) => id);
      assert.ok(!choices().includes(opener));
      const service = provider([original]);
      const lease = provide(service);
      await view.getFileList();
      service.listFiles.mock.resetCalls();

      assert.ok(choices().includes(opener));
      assert.equal(service.listFiles.mock.callCount(), 0);
      lease.dispose();
      assert.ok(!choices().includes(opener));
    });

    it("reuses the preview in provider order and publishes only the actual file URI", async () => {
      provide(provider([text, last, original, copy]));
      const pane = lumine.workspace.paneForItem(image);
      pane.setPendingItem(image);
      const opened = [];
      leases.push(lumine.workspace.onDidOpen(({ uri }) => opened.push(uri)));

      assert.equal(await lumine.workspace.open(directory, { opener, pane, pending: true }), image);

      assert.equal(pane.getPendingItem(), image);
      assert.equal(image.getURI(), last);
      assert.deepEqual(opened, [last]);
      await lumine.workspace.open(directory, { opener, pane });
      assert.deepEqual(pane.getItems(), [image]);
      assert.equal(pane.getActiveItem(), image);
      assert.equal(lumine.workspace.getPaneItemForURI(last), image);
    });

    it("drops a cancelled listing before opening a file or notifying the user", async (testContext) => {
      const service = provider([original]);
      provide(service);
      await view.getFileList();
      const listing = Promise.withResolvers();
      service.listFiles.mock.resetCalls();
      service.listFiles.mock.mockImplementation(() => listing.promise);
      const controller = new AbortController();
      const info = testContext.mock.method(lumine.notifications, "addInfo", () => {});
      const open = testContext.mock.method(lumine.workspace, "open");
      const opening = lumine.workspace.open(directory, { opener, signal: controller.signal });
      await conditionPromise(() => service.listFiles.mock.callCount() > 0);
      controller.abort();
      listing.resolve([last]);
      await opening;
      await flushMicrotasks();

      assert.equal(open.mock.callCount(), 1);
      assert.equal(info.mock.callCount(), 0);
      assert.equal(image.getPath(), original);
    });
  });

  it("uses the provider's visible image order for arrows and first/last commands", async () => {
    const service = provider([last, text, original, copy]);
    provide(service);

    assert.deepEqual(await view.getFileList(), {
      directory,
      files: [last, original, copy],
      currentIndex: 1,
    });
    globalThis.assertCalledWith(service.listFiles, directory);
    assert.equal(service.watchDirectory.mock.calls.at(-1).arguments[0], directory);
    assert.equal(typeof service.watchDirectory.mock.calls.at(-1).arguments[1], "function");

    await navigate("image-editor:next-image", copy);
    await navigate("image-editor:previous-image", original);
    await navigate("image-editor:first-image", last);
    await navigate("image-editor:last-image", copy);

    assert.equal(service.listFiles.mock.callCount(), 1);
    assert.ok(!(await view.getFileList()).files.includes(hidden));
  });

  describe("wheel navigation during decoding", () => {
    let release, waitForDecode, next, previous, scrollMode, service;

    function afterPaint() {
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }

    beforeEach(async (testContext) => {
      scrollMode = lumine.config.get("image-editor.switchZoomAndNavigation");
      lumine.config.set("image-editor.switchZoomAndNavigation", true);
      // A large, highly compressible image is below the byte threshold for initial opens.
      const canvas = document.createElement("canvas");
      canvas.width = 800;
      canvas.height = 1600;
      fs.writeFileSync(copy, Buffer.from(canvas.toDataURL().split(",")[1], "base64"));
      service = provider([original, copy, last]);
      provide(service);
      view.element.style.cssText = "position:absolute;width:320px;height:240px;top:0;left:0";
      await afterPaint();
      next = testContext.mock.method(view, "nextImage");
      previous = testContext.mock.method(view, "previousImage");

      const gate = Promise.withResolvers();
      release = gate.resolve;
      const prototype = view.window.HTMLImageElement.prototype;
      const decode = prototype.decode;
      const copyURL = lumine.application.getMediaURL(copy);
      let held;
      waitForDecode = async () => {
        await conditionPromise(() => held != null, "decoding the next image");
        return held;
      };
      testContext.mock.method(prototype, "decode", async function () {
        if (!held && this.src.split("?")[0] === copyURL) {
          held = this;
          await gate.promise;
        }
        return decode.call(this);
      });
    });

    afterEach(() => {
      release?.();
      lumine.config.set("image-editor.switchZoomAndNavigation", scrollMode);
    });

    function scroll(direction) {
      view.lastWheelTime = view.lastNavigationTime = 0;
      const event = new WheelEvent("wheel", { deltaY: direction * 120, bubbles: true });
      view.refs.imageContainer.dispatchEvent(event);
      return (direction > 0 ? next : previous).mock.calls.at(-1).result;
    }

    it("holds the old pixels and transform until the next image can be shown fitted", async () => {
      const displayed = view.refs.image;
      const { src } = displayed;
      const transform = displayed.style.transform;
      const loading = scroll(1);
      assert.notEqual(await waitForDecode(), displayed);
      await afterPaint();
      assert.equal(image.getPath(), original);
      assert.equal(displayed.src, src);
      assert.equal(displayed.style.transform, transform);

      release();
      assert.equal(await loading, true);
      assert.equal(image.getPath(), copy);
      const bounds = displayed.getBoundingClientRect();
      const container = view.refs.imageContainer.getBoundingClientRect();
      assert.ok(Math.abs(bounds.height - container.height) < 0.5 * 10 ** -2);
      assert.ok(Math.abs(bounds.width - container.height / 2) < 0.5 * 10 ** -2);
      assert.ok(
        Math.abs(bounds.left + bounds.right - (container.left + container.right)) < 0.5 * 10 ** -2,
      );
      assert.ok(Math.abs(bounds.top - container.top) < 0.5 * 10 ** -2);
    });

    it("advances past a slow image without publishing it, even when its decode finishes later", async () => {
      const changes = [];
      leases.push(image.onDidChangePath((file) => changes.push(file)));
      const slow = scroll(1);
      await waitForDecode();
      assert.equal(await scroll(1), true);
      release();
      assert.equal(await slow, false);
      await afterPaint();
      assert.deepEqual(changes, [last]);
      assert.equal(image.getPath(), last);
      assert.equal(view.refs.imagePositionInput.value, "3");
    });

    it("follows a reordered listing and leaves the pending last image loading at the boundary", async () => {
      const cycle = lumine.config.get("image-editor.scrollCycle");
      lumine.config.set("image-editor.scrollCycle", false);
      try {
        const slow = scroll(1);
        await waitForDecode();
        service.change([original, last, copy]);
        await scroll(1);
        assert.equal(image.getPath(), original);
        release();
        assert.equal(await slow, true);
        assert.equal(image.getPath(), copy);
      } finally {
        lumine.config.set("image-editor.scrollCycle", cycle);
      }
    });

    it("cancels a reversed step without reloading the displayed file or losing its zoom", async (testContext) => {
      view.disableAutoZoom();
      view.zoom = 2;
      view.updateTransform({ immediate: true });
      const originalFile = image.file;
      const source = testContext.mock.method(view, "setImageSource");
      const slow = scroll(1);
      await waitForDecode();
      await scroll(-1);
      release();
      assert.equal(await slow, false);
      assert.equal(source.mock.callCount(), 0);
      assert.equal(image.file, originalFile);
      assert.equal(view.zoom, 2);
      assert.equal(view.refs.loadingSpinner.classList.contains("visible"), false);
    });
  });

  describe("navigation in visible panes", () => {
    const next = "image-editor:next-images-in-visible-panes";
    const previous = "image-editor:previous-images-in-visible-panes";
    const goToFirst = "image-editor:first-images-in-visible-panes";
    const goToLast = "image-editor:last-images-in-visible-panes";

    async function openInPane(file, pane) {
      const item = await lumine.workspace.open(file, { pane, activatePane: false });
      await conditionPromise(() => item.view?.loaded && item.view.refs.image.complete);
      return item;
    }

    it("steps each visible image in folder order while leaving background tabs alone", async () => {
      provide(provider([last, original, copy, hidden]));
      const left = lumine.workspace.paneForItem(image);
      const background = await openInPane(hidden, left);
      left.activateItem(image);
      const right = left.splitRight({ activate: false });
      const other = await openInPane(last, right);
      const target = lumine.workspace.getElement();
      await conditionPromise(() => lumine.commands.canDispatch(target, next));

      await lumine.commands.dispatch(target, next);

      assert.equal(image.getPath(), copy);
      assert.equal(other.getPath(), original);
      assert.equal(background.getPath(), hidden);
      assert.equal(left.getActiveItem(), image);
      assert.equal(right.getActiveItem(), other);

      view.lastNavigationTime = 0;
      other.view.lastNavigationTime = 0;
      await conditionPromise(() => lumine.commands.canDispatch(target, previous));
      await lumine.commands.dispatch(target, previous);

      assert.equal(image.getPath(), original);
      assert.equal(other.getPath(), last);
      assert.equal(background.getPath(), hidden);
    });

    it("jumps to the endpoints of each visible image's own folder", async () => {
      const otherDirectory = path.join(directory, "other-folder");
      fs.mkdirSync(otherDirectory);
      const otherFirst = path.join(otherDirectory, "first.png");
      const otherMiddle = path.join(otherDirectory, "middle.png");
      const otherLast = path.join(otherDirectory, "last.png");
      for (const file of [otherFirst, otherMiddle, otherLast]) fs.copyFileSync(original, file);
      const orders = new Map([
        [directory, [last, text, original, copy]],
        [otherDirectory, [otherFirst, otherMiddle, otherLast]],
      ]);
      const service = provider([]);
      service.listFiles.mock.mockImplementation(async (folder) => orders.get(folder) ?? []);
      provide(service);

      const left = lumine.workspace.paneForItem(image);
      const background = await openInPane(hidden, left);
      left.activateItem(image);
      const other = await openInPane(otherMiddle, left.splitRight({ activate: false }));
      const target = lumine.workspace.getElement();
      await conditionPromise(
        () => !view.refs.firstImageButton.disabled && !other.view.refs.firstImageButton.disabled,
      );

      assert.equal(lumine.commands.canDispatch(target, goToFirst), true);
      await lumine.commands.dispatch(target, goToFirst);
      assert.equal(image.getPath(), last);
      assert.equal(other.getPath(), otherFirst);
      assert.equal(background.getPath(), hidden);
      await conditionPromise(
        () => !view.refs.lastImageButton.disabled && !other.view.refs.lastImageButton.disabled,
      );
      assert.equal(lumine.commands.canDispatch(target, goToFirst), false);

      assert.equal(lumine.commands.canDispatch(target, goToLast), true);
      await lumine.commands.dispatch(target, goToLast);
      assert.equal(image.getPath(), copy);
      assert.equal(other.getPath(), otherLast);
      assert.equal(background.getPath(), hidden);
      await conditionPromise(
        () => !view.refs.firstImageButton.disabled && !other.view.refs.firstImageButton.disabled,
      );
      assert.equal(lumine.commands.canDispatch(target, goToLast), false);
    });

    it("runs the shifted navigation shortcuts only from the image surface", async (testContext) => {
      provide(provider([last, original, copy]));
      const textPane = lumine.workspace.paneForItem(image).splitRight({ activate: false });
      const textEditor = await lumine.workspace.open(text, { pane: textPane });
      const navigateVisibleImages = testContext.mock.method(main, "navigateVisibleImages");
      const press = (key, target) => {
        const event = lumine.keymaps.constructor.buildKeydownEvent(key, { target, shift: true });
        lumine.keymaps.handleKeyboardEvent(event);
        return event;
      };
      await conditionPromise(() => lumine.commands.canDispatch(view.element, next));

      assert.equal(lumine.commands.canDispatch(textEditor.getElement(), goToFirst), true);
      assert.equal(lumine.commands.canDispatch(textEditor.getElement(), goToLast), true);
      for (const key of ["PageUp", "PageDown", "Home", "End"]) {
        assert.equal(press(key, view.refs.imagePositionInput).defaultPrevented, false);
        assert.equal(press(key, textEditor.getElement()).defaultPrevented, true);
      }
      assert.equal(navigateVisibleImages.mock.callCount(), 0);

      assert.equal(press("PageDown", view.element).defaultPrevented, true);
      await conditionPromise(
        () => image.getPath() === copy && lumine.commands.canDispatch(view.element, previous),
      );
      view.lastNavigationTime = 0;
      assert.equal(press("PageUp", view.element).defaultPrevented, true);
      await conditionPromise(
        () => image.getPath() === original && lumine.commands.canDispatch(view.element, goToFirst),
      );
      assert.equal(press("Home", view.element).defaultPrevented, true);
      await conditionPromise(
        () => image.getPath() === last && lumine.commands.canDispatch(view.element, goToLast),
      );
      assert.equal(press("End", view.element).defaultPrevented, true);
      await conditionPromise(() => image.getPath() === copy);
      assert.equal(navigateVisibleImages.mock.callCount(), 4);
    });

    it("checks availability and steps only the pane shown in a temporary presentation", async () => {
      const cycle = lumine.config.get("image-editor.scrollCycle");
      lumine.config.set("image-editor.scrollCycle", false);
      provide(provider([original, copy, last]));
      const left = lumine.workspace.paneForItem(image);
      const right = left.splitRight({ activate: false });
      const other = await openInPane(copy, right);
      const target = lumine.workspace.getElement();
      await conditionPromise(() => lumine.commands.canDispatch(target, previous));
      const presentation = left.getContainer().presentPane(left);

      try {
        assert.equal(lumine.commands.canDispatch(target, previous), false);
        assert.equal(lumine.commands.canDispatch(target, next), true);
        await lumine.commands.dispatch(target, next);

        assert.equal(image.getPath(), copy);
        assert.equal(other.getPath(), copy);
      } finally {
        presentation.dispose();
        lumine.config.set("image-editor.scrollCycle", cycle);
      }
    });

    it("waits for the save prompt and skips a pane hidden during that prompt", async (testContext) => {
      provide(provider([original, copy, last]));
      const left = lumine.workspace.paneForItem(image);
      const other = await openInPane(copy, left.splitRight({ activate: false }));
      const target = view.element;
      let answer;
      const reply = new Promise((resolve) => (answer = resolve));
      const confirm = testContext.mock.method(
        lumine.workspace.getWindowForElement(target),
        "confirm",
        () => reply,
      );
      view.invertColors();
      await conditionPromise(() => image.getFileState() === "modified");
      await conditionPromise(() => lumine.commands.canDispatch(target, next));
      const navigation = lumine.commands.dispatch(target, next);
      let presentation;

      try {
        await conditionPromise(() => confirm.mock.callCount() > 0);
        assert.equal(other.getPath(), copy);
        presentation = left.getContainer().presentPane(left);
        answer(2);
        await navigation;

        assert.equal(confirm.mock.callCount(), 1);
        assert.equal(image.getPath(), copy);
        assert.equal(other.getPath(), copy);
      } finally {
        answer(1);
        presentation?.dispose();
        await navigation;
      }
    });
  });

  it("shows the same sequence in the picker, navigation headers and toolbar position", async () => {
    provide(provider([last, original, text, copy]));

    await view.showFileList();
    const list = view.fileListView.selectList;
    assert.deepEqual(
      list.getItems().map((row) => row.filePath),
      [last, original, copy],
    );
    assert.equal(list.getSelectedItem().filePath, original);
    view.fileListView.selectListHost.cancel("test");

    let headers;
    leases.push(
      main.provideNavigationAdapter().observeHeaders(image, (value) => (headers = value)),
    );
    await conditionPromise(() => headers != null);
    assert.deepEqual(
      headers.map((header) => header.filePath),
      [last, original, copy],
    );
    assert.deepEqual(
      headers.map((header) => header.currentCount),
      [0, 1, 0],
    );

    await view.refreshImagePosition();
    assert.equal(view.refs.imagePositionInput.value, "2");
    assert.equal(view.refs.imagePositionCount.textContent, "/ 3");
  });

  it("invalidates an existing view when the provider changes order or visibility", async () => {
    const service = provider([original, copy, last]);
    provide(service);
    assert.deepEqual((await view.getFileList()).files, [original, copy, last]);

    service.change([last, original]);

    assert.deepEqual((await view.getFileList()).files, [last, original]);
    assert.equal(await view.navigator.getPositionInfo(original), "2 / 2");
    await navigate("image-editor:previous-image", last);
    assert.equal(service.listFiles.mock.callCount(), 2);
  });

  it("reads ahead in the last successful direction and cancels on listing changes", async (t) => {
    const service = provider([original, copy, last]);
    provide(service);
    await view.getFileList();
    const prefetch = t.mock.method(view.sources, "prefetch");
    const cancel = t.mock.method(view.sources, "cancelPrefetch");
    assert.equal(await view.nextImage(), true);
    assert.equal(image.getPath(), copy);
    assert.equal(prefetch.mock.callCount(), 1);
    assert.equal(prefetch.mock.calls[0].arguments[0], last);
    service.change([last, copy, original]);
    assert.ok(cancel.mock.callCount() > 0);
    await view.getFileList();
    view.lastNavigationTime = 0;
    assert.equal(await view.previousImage(), true);
    assert.equal(image.getPath(), last);
    assert.equal(prefetch.mock.callCount(), 1, "no speculative wrap at the boundary");
  });

  it("keeps the toolbar counter in sync with the shared ordered listing and disables unavailable positions", async () => {
    const service = provider([last, text, original, copy]);
    const edge = provide(service);
    const input = view.refs.imagePositionInput;
    const count = view.refs.imagePositionCount;
    await conditionPromise(
      () => !input.disabled && input.value === "2" && count.textContent === "/ 3",
    );
    await view.getFileList();
    assert.equal(service.listFiles.mock.callCount(), 1);
    await navigate("image-editor:next-image", copy);
    await conditionPromise(() => input.value === "3");
    service.change([copy, original]);
    await conditionPromise(() => input.value === "1" && count.textContent === "/ 2");
    service.change([original]);
    await conditionPromise(() => input.disabled);
    assert.equal(input.value, "");
    assert.equal(count.textContent, "/ –");
    edge.dispose();
    assert.equal(input.disabled, true);
  });

  it("ignores navigation commands whose directory read was superseded", async (t) => {
    const service = provider([last, original, copy]);
    provide(service);
    await view.refreshImagePosition();
    const [watcher] = service.watchers;
    const retired = Promise.withResolvers();
    const started = Promise.withResolvers();
    service.listFiles.mock.mockImplementation(() => {
      started.resolve();
      return retired.promise;
    });
    const load = t.mock.method(view, "loadImageFromNavigation", async () => true);
    watcher.callback();
    await started.promise;
    const commands = ["firstImage", "previousImage", "nextImage", "lastImage"].map((command) => {
      view.lastNavigationTime = 0;
      return view[command]();
    });
    service.listFiles.mock.mockImplementation(async () => [original, last]);
    watcher.callback();
    await view.refreshImagePosition();
    retired.resolve([last, original, copy]);
    await Promise.all(commands);
    assert.equal(load.mock.callCount(), 0);
    assert.equal(view.refs.imagePositionInput.value, "1");
    assert.equal(view.refs.imagePositionCount.textContent, "/ 2");
  });

  it("keeps the focused folder counter stable through a slow refresh and path change", async (t) => {
    const files = Array.from({ length: 120 }, (_, i) => path.join(directory, `file-${i}.png`));
    files[100] = original;
    const service = provider(files);
    provide(service);
    const input = view.refs.imagePositionInput;
    const count = view.refs.imagePositionCount;
    await conditionPromise(() => input.value === "101", "initial folder position");
    const width = input.getBoundingClientRect().width;
    const countText = count.firstChild;
    const refresh = t.mock.method(view, "refreshImagePosition");
    const [watcher] = service.watchers;
    const holdListing = () => {
      const read = Promise.withResolvers();
      service.listFiles.mock.mockImplementation(() => read.promise);
      watcher.callback();
      return read;
    };
    const checkCounter = () => {
      assert.ok(document.activeElement === input, "Keep focus on the image number");
      assert.equal(input.disabled, false);
      assert.equal(input.value, "83");
      assert.equal(input.getBoundingClientRect().width, width);
      assert.equal(count.textContent, "/ 120");
      assert.ok(count.firstChild === countText, "Keep the existing total");
    };
    input.focus();
    input.value = "83";
    const first = holdListing();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    checkCounter();
    assert.equal(input.readOnly, false);
    first.resolve(files);
    await refresh.mock.calls.at(-1).result;
    checkCounter();

    const second = holdListing();
    image.setPath(copy);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    checkCounter();
    assert.equal(input.readOnly, true);
    assert.equal(view.canNavigateImage("nextImage"), false);
    assert.equal(view.refs.firstImageButton.disabled, true);
    second.resolve([last, copy]);
    await refresh.mock.calls.at(-1).result;
    assert.ok(document.activeElement === input, "Keep focus on the new image number");
    assert.equal(input.readOnly, false);
    assert.equal(input.value, "2");
    assert.equal(count.textContent, "/ 2");
    assert.equal(view.refs.firstImageButton.disabled, false);
  });

  it("places an editable image number immediately before zoom and navigates with Enter or cancels with Escape", async (testContext) => {
    provide(provider([last, original, copy]));
    const input = view.refs.imagePositionInput;
    const field = view.refs.imagePosition;
    await conditionPromise(() => !input.disabled);
    assert.equal(field.nextElementSibling, view.refs.zoomToFitButton);
    assert.equal(field.previousElementSibling, view.refs.zoomOutButton);
    input.focus();
    const resetZoom = testContext.mock.method(view, "resetZoom", () => {});
    const keyEvent = lumine.keymaps.constructor.buildKeydownEvent("7", { target: input });
    lumine.keymaps.handleKeyboardEvent(keyEvent);
    assert.equal(keyEvent.defaultPrevented, false);
    assert.equal(resetZoom.mock.callCount(), 0);
    input.value = "3";
    input.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
    );
    await conditionPromise(() => image.getPath() === copy && view.loaded && input.value === "3");
    await view.imagePositionCommit;
    assert.equal(document.activeElement, view.element);
    input.focus();
    input.value = "1";
    input.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
    );
    assert.equal(input.value, "3");
    assert.equal(image.getPath(), copy);
    assert.equal(document.activeElement, view.element);
    input.focus();
    input.value = "999";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await view.imagePositionCommit;
    assert.equal(input.value, "3");
    assert.equal(image.getPath(), copy);
  });

  it("keeps first/last bounded and updates previous/next cycling from the cached listing", async (testContext) => {
    const buttons = [
      view.refs.firstImageButton,
      view.refs.prevImageButton,
      view.refs.nextImageButton,
      view.refs.lastImageButton,
    ];
    const disabled = () => buttons.map((button) => button.disabled);
    const cycle = lumine.config.get("image-editor.scrollCycle");
    lumine.config.set("image-editor.scrollCycle", false);
    try {
      assert.deepEqual(disabled(), [true, true, true, true]);
      const service = provider([last, original, copy]);
      const edge = provide(service);
      await conditionPromise(() => view.refs.imagePositionInput.value === "2");
      assert.deepEqual(disabled(), [false, false, false, false]);

      await navigate("image-editor:last-image", copy);
      await conditionPromise(() => view.refs.imagePositionInput.value === "3");
      assert.deepEqual(disabled(), [false, false, true, true]);
      assert.equal(getComputedStyle(buttons[2]).cursor, "default");
      const nextImage = testContext.mock.method(view, "nextImage");
      const lastImage = testContext.mock.method(view, "lastImage");
      buttons[2].click();
      buttons[3].click();
      assert.equal(nextImage.mock.callCount(), 0);
      assert.equal(lastImage.mock.callCount(), 0);

      const scans = service.listFiles.mock.callCount();
      lumine.config.set("image-editor.scrollCycle", true);
      assert.deepEqual(disabled(), [false, false, false, true]);
      assert.equal(service.listFiles.mock.callCount(), scans);
      view.lastNavigationTime = 0;
      buttons[2].click();
      await conditionPromise(
        () => image.getPath() === last && view.loaded && view.refs.imagePositionInput.value === "1",
      );
      assert.equal(nextImage.mock.callCount(), 1);
      assert.deepEqual(disabled(), [true, false, false, false]);
      assert.equal(getComputedStyle(buttons[0]).cursor, "default");
      const firstImage = testContext.mock.method(view, "firstImage");
      const previousImage = testContext.mock.method(view, "previousImage");
      buttons[0].click();
      assert.equal(firstImage.mock.callCount(), 0);

      lumine.config.set("image-editor.scrollCycle", false);
      assert.deepEqual(disabled(), [true, true, false, false]);
      buttons[1].click();
      assert.equal(previousImage.mock.callCount(), 0);
      assert.equal(service.listFiles.mock.callCount(), scans);
      lumine.config.set("image-editor.scrollCycle", true);
      assert.deepEqual(disabled(), [true, false, false, false]);
      view.lastNavigationTime = 0;
      buttons[1].click();
      await conditionPromise(
        () => image.getPath() === copy && view.loaded && view.refs.imagePositionInput.value === "3",
      );
      assert.equal(previousImage.mock.callCount(), 1);

      service.change([copy]);
      await conditionPromise(() => view.refs.imagePositionCount.textContent === "/ 1");
      assert.deepEqual(disabled(), [true, true, true, true]);
      lumine.config.set("image-editor.scrollCycle", false);
      assert.deepEqual(disabled(), [true, true, true, true]);
      service.change([original]);
      await conditionPromise(() => view.refs.imagePositionInput.disabled);
      assert.deepEqual(disabled(), [true, true, true, true]);
      lumine.config.set("image-editor.scrollCycle", true);
      assert.deepEqual(disabled(), [true, true, true, true]);
      edge.dispose();
      assert.deepEqual(disabled(), [true, true, true, true]);
    } finally {
      lumine.config.set("image-editor.scrollCycle", cycle);
    }
  });

  it("navigates images with the wheel over the counter input and total, respecting boundaries and cycling", async (testContext) => {
    provide(provider([last, original, copy]));
    const input = view.refs.imagePositionInput;
    const count = view.refs.imagePositionCount;
    const cycle = lumine.config.get("image-editor.scrollCycle");
    const scrollMode = lumine.config.get("image-editor.switchZoomAndNavigation");
    const next = testContext.mock.method(view, "nextImage");
    const previous = testContext.mock.method(view, "previousImage");
    const zoom = testContext.mock.method(view, "zoomToCenterPoint", () => {});
    const bubble = testContext.mock.fn();
    view.element.addEventListener("wheel", bubble);
    await conditionPromise(() => input.value === "2");
    async function step(target, deltaY, expected, options = {}) {
      view.lastNavigationTime = 0;
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY,
        ...options,
      });
      target.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      await (deltaY > 0 ? next : previous).mock.calls.at(-1).result;
      await conditionPromise(
        () =>
          image.getPath() === expected &&
          view.loaded &&
          input.value === String([last, original, copy].indexOf(expected) + 1),
      );
    }
    try {
      lumine.config.set("image-editor.scrollCycle", false);
      lumine.config.set("image-editor.switchZoomAndNavigation", true);
      view.element.focus();
      await step(input, -0.25, last);
      assert.equal(document.activeElement, view.element);
      input.focus();
      input.value = "99";
      await step(input, -1, last);
      assert.equal(input.value, "1");
      assert.equal(document.activeElement, input);
      view.element.focus();
      await step(count, 80, original, { ctrlKey: true });
      lumine.config.set("image-editor.switchZoomAndNavigation", false);
      await step(input, 1, copy, { altKey: true });
      await step(count, 1, copy);
      lumine.config.set("image-editor.scrollCycle", true);
      await step(count, 1, last);
      await step(input, -1, copy, { metaKey: true });
      assert.equal(document.activeElement, view.element);
      assert.equal(zoom.mock.callCount(), 0);
      assert.equal(bubble.mock.callCount(), 0);
    } finally {
      lumine.config.set("image-editor.scrollCycle", cycle);
      lumine.config.set("image-editor.switchZoomAndNavigation", scrollMode);
      view.element.removeEventListener("wheel", bubble);
    }
  });

  describe("navigation away from unsaved edits", () => {
    let confirm, replies, load, scrollMode;

    beforeEach(async (testContext) => {
      provide(provider([last, original, copy]));
      scrollMode = lumine.config.get("image-editor.switchZoomAndNavigation");
      lumine.config.set("image-editor.switchZoomAndNavigation", true);
      replies = [];
      confirm = testContext.mock.method(
        lumine.workspace.getWindowForElement(view.element),
        "confirm",
        () => new Promise((resolve, reject) => replies.push({ resolve, reject })),
      );
      load = testContext.mock.method(view, "loadImageFromNavigation");
      view.invertColors();
      await conditionPromise(
        () =>
          image.getFileState() === "modified" &&
          view.historyManager.getCurrentState()?.settled &&
          view.refs.image.complete,
      );
      await view.editor.document.operationQueue.whenIdle();
      await view.refreshImagePosition();
    });

    afterEach(() => {
      lumine.config.set("image-editor.switchZoomAndNavigation", scrollMode);
    });

    async function startWheel(target, deltaY) {
      const count = load.mock.callCount();
      // Each event represents a fresh gesture after both debounce delays.
      view.lastWheelTime = 0;
      view.lastNavigationTime = 0;
      target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY }));
      await conditionPromise(() => load.mock.callCount() === count + 1);
      return { result: load.mock.calls.at(-1).result };
    }

    it("keeps one prompt across wheel gestures and commands, and permits another after Cancel", async () => {
      const first = await startWheel(view.refs.imageContainer, 120);
      await conditionPromise(() => confirm.mock.callCount() === 1);
      const currentLoad = view.loadingAbortController;

      const repeated = await startWheel(view.refs.imageContainer, 120);
      const counter = await startWheel(view.refs.imagePositionInput, -120);
      const total = await startWheel(view.refs.imagePositionCount, 120);
      await view.firstImage();
      await view.lastImage();
      await view.loadImageFromNavigation(last);

      assert.equal(confirm.mock.callCount(), 1);
      assert.equal(view.loadingAbortController, currentLoad);
      assert.equal(image.getPath(), original);
      replies[0].resolve(1);
      await Promise.all([first.result, repeated.result, counter.result, total.result]);
      assert.equal(image.getPath(), original);
      assert.equal(image.getFileState(), "modified");

      const retry = await startWheel(view.refs.imagePositionCount, 120);
      await conditionPromise(() => confirm.mock.callCount() === 2);
      replies[1].resolve(1);
      await retry.result;
      assert.equal(image.getPath(), original);
      assert.equal(image.getFileState(), "modified");
    });

    it("finishes the original requested image after Don't Save despite later wheel gestures", async () => {
      const first = await startWheel(view.refs.imageContainer, 120);
      await conditionPromise(() => confirm.mock.callCount() === 1);
      assert.equal(load.mock.calls.at(0).arguments[0], copy);
      const later = await startWheel(view.refs.imagePositionInput, -120);
      await view.firstImage();

      assert.equal(confirm.mock.callCount(), 1);
      replies[0].resolve(2);
      const results = await Promise.all([first.result, later.result]);
      assert.equal(results[0], true);
      assert.equal(image.getPath(), copy);
      assert.equal(image.getFileState(), "unmodified");
    });

    it("allows another attempt after a rejected prompt or a failed save", async (testContext) => {
      const first = view.loadImageFromNavigation(copy);
      replies[0].reject(new Error("Confirmation failed"));
      assert.equal(await first, false);

      let finishSave;
      const pendingResponse = new Promise((resolve) => (finishSave = resolve));
      const save = testContext.mock.method(view, "save", () => pendingResponse);
      const second = view.loadImageFromNavigation(copy);
      replies[1].resolve(0);
      await conditionPromise(() => save.mock.callCount() === 1);
      await view.loadImageFromNavigation(last);
      assert.equal(confirm.mock.callCount(), 2);
      finishSave(false);
      assert.equal(await second, false);
      assert.equal(image.getPath(), original);
      assert.equal(image.getFileState(), "modified");

      const third = view.loadImageFromNavigation(copy);
      assert.equal(confirm.mock.callCount(), 3);
      replies[2].resolve(1);
      assert.equal(await third, false);
    });

    it("keeps edits added while the discard question was open", async () => {
      const navigating = view.loadImageFromNavigation(copy);
      assert.equal(confirm.mock.callCount(), 1);
      const source = image.document;
      await view.invertColors();
      await source.operationQueue.whenIdle();
      const latest = source.pixelBlob;
      replies[0].resolve(2);
      assert.equal(await navigating, false);
      assert.equal(image.document, source);
      assert.equal(source.pixelBlob, latest);
      assert.equal(image.getFileState(), "modified");
      assert.equal(image.getPath(), original);
    });

    it("does not apply an old save decision to a relocated document", async (testContext) => {
      const save = testContext.mock.method(view, "save", async () => true);
      const navigating = view.loadImageFromNavigation(copy);
      image.setPath(last);
      image.setPath(original);
      replies[0].resolve(0);
      assert.equal(await navigating, false);
      assert.equal(save.mock.callCount(), 0);
      assert.equal(image.getFileState(), "modified");
      assert.equal(image.getPath(), original);
    });
  });

  it("refreshes visible navigation headers when the directory policy changes", async () => {
    const service = provider([last, original, copy]);
    provide(service);
    const updates = [];
    const headers = main
      .provideNavigationAdapter()
      .observeHeaders(image, (value) => updates.push(value));
    leases.push(headers);
    await conditionPromise(() => updates.length === 1);
    assert.deepEqual(
      updates[0].map((header) => header.filePath),
      [last, original, copy],
    );

    service.change([copy, original]);

    await conditionPromise(() => updates.length === 2);
    assert.deepEqual(
      updates[1].map((header) => header.filePath),
      [copy, original],
    );
    assert.deepEqual(
      updates[1].map((header) => header.currentCount),
      [0, 1],
    );
    headers.dispose();
    service.change([last, original]);
    await Promise.resolve();
    assert.equal(updates.length, 2);
  });

  it("refreshes cached siblings through its directory watch outside project roots", async (testContext) => {
    testContext.mock.method(lumine.project, "getPaths", () => []);
    const service = provider([original, copy]);
    provide(service);
    assert.deepEqual((await view.getFileList()).files, [original, copy]);
    assert.equal(service.watchers.size, 1);

    service.files = [original, copy, last];
    for (const watcher of [...service.watchers]) watcher.callback();

    assert.deepEqual((await view.getFileList()).files, [original, copy, last]);
    assert.equal(service.listFiles.mock.callCount(), 2);
    assert.equal(service.watchers.size, 1);
  });

  it("keeps listing through the service when directory watching is unavailable", async (testContext) => {
    testContext.mock.method(console, "error", () => {});
    const service = provider([original, copy]);
    service.ready = Promise.reject(new Error("Directory watch unavailable"));
    provide(service);

    assert.deepEqual((await view.getFileList()).files, [original, copy]);
    service.files = [original, last];
    assert.deepEqual((await view.getFileList()).files, [original, last]);
    assert.equal(service.listFiles.mock.callCount(), 2);
  });

  it("waits for the shared directory service instead of scanning independently", async (testContext) => {
    const readdir = testContext.mock.method(fs.promises, "readdir");
    assert.deepEqual((await view.getFileList()).files, []);
    assert.equal(readdir.mock.callCount(), 0);
    const service = provider([original, last]);
    const lease = provide(service);

    assert.deepEqual((await view.getFileList()).files, [original, last]);

    lease.dispose();

    assert.deepEqual((await view.getFileList()).files, []);
    assert.equal(readdir.mock.callCount(), 0);
    assert.equal(service.listeners.size, 0);
    assert.equal(service.retiredListeners, 1);
    assert.equal(service.watchers.size, 0);
    assert.equal(service.retiredWatches, 1);
  });

  it("preserves the newest provider when an older overlapping edge retires", async () => {
    const first = provider([original, copy]);
    const second = provider([last, original]);
    const firstLease = provide(first);
    const secondLease = provide(second);
    assert.deepEqual((await view.getFileList()).files, [last, original]);

    firstLease.dispose();

    assert.deepEqual((await view.getFileList()).files, [last, original]);
    assert.equal(first.listeners.size, 0);
    assert.equal(second.listeners.size, 1);
    secondLease.dispose();
    assert.deepEqual((await view.getFileList()).files, []);
    assert.equal(first.retiredListeners, 1);
    assert.equal(second.retiredListeners, 1);
  });

  it("restores the older provider after the newest overlapping edge retires", async () => {
    const first = provider([original, copy]);
    const second = provider([last, original]);
    provide(first);
    const secondLease = provide(second);
    assert.deepEqual((await view.getFileList()).files, [last, original]);

    secondLease.dispose();

    assert.deepEqual((await view.getFileList()).files, [original, copy]);
    assert.equal(first.listeners.size, 1);
    assert.equal(second.listeners.size, 0);
  });

  it("retires each subscription exactly once for repeated edges to one service", async () => {
    const service = provider([original, last]);
    const first = provide(service);
    const second = provide(service);
    assert.equal(service.listeners.size, 2);
    first.dispose();

    assert.deepEqual((await view.getFileList()).files, [original, last]);
    assert.equal(service.listeners.size, 1);
    assert.equal(service.retiredListeners, 1);

    second.dispose();
    first.dispose();
    second.dispose();
    assert.deepEqual((await view.getFileList()).files, []);
    assert.equal(service.listeners.size, 0);
    assert.equal(service.retiredListeners, 2);
  });

  it("ignores a retired provider's pending result and uses its replacement", async () => {
    let release;
    const retired = provider([original, copy]);
    const pendingResponse = new Promise((resolve) => (release = resolve));
    retired.listFiles.mock.mockImplementation(() => pendingResponse);
    const edge = provide(retired);
    const listing = view.getFileList();
    await conditionPromise(() => retired.listFiles.mock.callCount() === 1);
    edge.dispose();
    const replacement = provider([last, original]);
    provide(replacement);
    release([original, copy]);

    assert.deepEqual((await listing).files, [last, original]);
    assert.deepEqual((await view.getFileList()).files, [last, original]);
    assert.equal(retired.listeners.size, 0);
  });

  it("releases and reacquires service subscriptions across package generations", async () => {
    const service = provider([last, original]);
    provide(service);
    assert.deepEqual((await view.getFileList()).files, [last, original]);

    await lumine.packages.unloadPackage("image-editor");

    assert.equal(service.listeners.size, 0);
    assert.equal(service.retiredListeners, 1);
    assert.equal(service.watchers.size, 0);
    const pack = await lumine.packages.activatePackage("image-editor");
    main = pack.mainModule;
    image = await lumine.workspace.open(original);
    view = image.view;
    await conditionPromise(() => view.loaded && view.refs.image.complete);
    assert.equal(service.listeners.size, 1);
    assert.deepEqual((await view.getFileList()).files, [last, original]);
    assert.equal(service.watchers.size, 1);
    service.change([original, copy]);
    assert.deepEqual((await view.getFileList()).files, [original, copy]);
  });
});
