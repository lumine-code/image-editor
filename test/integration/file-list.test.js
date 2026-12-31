const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Disposable } = require("lumine");

const samplePath = path.join(__dirname, "../../spec", "fixtures", "sample.png");
const otherPath = path.join(__dirname, "../../spec", "fixtures", "other.png");

function pollUntil(condition, timeoutMs = 15000) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (condition()) resolve();
      else if (performance.now() - start > timeoutMs) reject(new Error("Timed out waiting"));
      else requestAnimationFrame(check);
    };
    check();
  });
}

describe("image-editor folder list", () => {
  let item, view, ImageEditor;

  async function showList() {
    await view.showFileList();
    return view.fileListView.selectList;
  }

  beforeEach(async () => {
    window.attachToDOM(lumine.views.getView(lumine.workspace));
    await lumine.packages.activatePackage("tree-view");
    await lumine.packages.activatePackage("image-editor");
    ImageEditor = require("../../lib/editor");
    item = await lumine.workspace.open(samplePath);
    view = item.view;
    await pollUntil(() => view.loaded && view.refs.image.complete);
  });

  afterEach(async () => {
    const files = [];
    const host = view.fileListView?.selectListHost;
    for (const paneItem of lumine.workspace.getPaneItems()) {
      if (paneItem instanceof ImageEditor) {
        if (paneItem.file) files.push(paneItem.file);
        paneItem.destroy();
      }
    }
    await host?.destroy();
    await Promise.all(files.map((file) => file.closed));
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  it("shows folder filenames in navigation order and selects the current image", async () => {
    const list = await showList();

    assert.deepEqual(
      list.getItems().map((row) => row.name),
      ["other.png", "sample.png"],
    );
    assert.deepEqual(
      list.getItems().map((row) => row.filePath),
      [otherPath, samplePath],
    );
    assert.equal(list.getSelectedItem().filePath, samplePath);
    assert.equal(list.getElement().querySelector("li").textContent, "other.png");
    assert.ok(!list.getElement().querySelector("li").textContent.includes(path.dirname(otherPath)));
  });

  it("releases the published folder headers when their last observer retires", async () => {
    const main = lumine.packages.getActivePackage("image-editor").mainModule;
    const adapter = main.provideNavigationAdapter();
    const first = adapter.observeHeaders(item, () => {});
    await pollUntil(() => item._navigationHeaders?.length === 2);
    const second = adapter.observeHeaders(item, () => {});
    await pollUntil(() => item._navigationHeaders?.length === 2);
    first.dispose();
    assert.equal(item._navigationHeaders?.length, 2);
    second.dispose();
    assert.equal(item._navigationHeaders, null);
  });

  it("confirms the current filename without discarding or reloading its edits", async (t) => {
    await view.invertColors();
    assert.equal(item.getFileState(), "modified");
    const load = t.mock.method(view, "loadImageFromNavigation", () => {});
    const confirm = t.mock.method(lumine.window, "confirm", () => {});
    const list = await showList();

    await list.confirmSelection();

    assert.equal(load.mock.callCount(), 0);
    assert.equal(confirm.mock.callCount(), 0);
    assert.equal(item.getPath(), samplePath);
    assert.equal(item.getFileState(), "modified");
    assert.equal(view.fileListView.selectListHost.isVisible(), false);
  });

  it("filters without preview and opens the registered default in the captured source pane", async (t) => {
    const load = t.mock.method(view, "loadImageFromNavigation");
    const opened = t.mock.method(lumine.workspace, "open");
    const sourcePane = lumine.workspace.paneForItem(item);
    const list = await showList();
    const unrelated = { unrelated: true };
    t.mock.method(lumine.workspace, "getActivePaneItem", () => unrelated);

    await list.setQuery("other");
    assert.deepEqual(
      list.getFilteredItems().map((row) => row.filePath),
      [otherPath],
    );
    assert.ok(list.getElement().querySelectorAll(".character-match").length > 0);
    await list.selectItemById(list.getFilteredItems()[0].id);
    assert.equal(load.mock.callCount(), 0);
    assert.equal(item.getPath(), samplePath);

    await list.confirmSelection();

    assert.equal(load.mock.callCount(), 0);
    const [loadedPath, options] = opened.mock.calls.at(-1).arguments;
    assert.equal(loadedPath, otherPath);
    assert.equal(typeof options.signal.addEventListener, "function");
    assert.equal(typeof options.signal.aborted, "boolean");
    assert.equal(options.pane, sourcePane);
    assert.equal(item.getPath(), samplePath);
    assert.equal(sourcePane.getActiveItem().getPath(), otherPath);
    assert.equal(view.fileListView.selectListHost.isVisible(), false);
  });

  it("opens another image without asking to discard the source image's edits", async (t) => {
    await view.invertColors();
    const editedState = view.historyManager.getCurrentState();
    t.mock.method(lumine.window, "confirm", () => {});
    const list = await showList();
    await list.selectItemById(list.getItems().find((row) => row.filePath === otherPath).id);

    await list.confirmSelection();

    assert.equal(lumine.window.confirm.mock.callCount(), 0);
    assert.equal(item.getPath(), samplePath);
    assert.equal(item.getFileState(), "modified");
    assert.equal(view.historyManager.getCurrentState(), editedState);
    assert.equal(lumine.workspace.getActivePaneItem().getPath(), otherPath);
    assert.equal(view.fileListView.selectListHost.isVisible(), false);
  });

  it("opens repeatedly without replacing the pending image that owns the kept-open list", async (t) => {
    const pane = lumine.workspace.paneForItem(item);
    pane.setPendingItem(item);
    lumine.config.set("core.allowPendingPaneItems", true);
    const list = await showList();
    const host = view.fileListView.selectListHost;
    const opened = t.mock.method(lumine.workspace, "open");
    await list.runAction("select-list:toggle-keep-open");
    await list.selectItemById(list.getItems().find((row) => row.filePath === otherPath).id);

    await list.confirmSelection();

    assert.equal(opened.mock.calls.at(-1).arguments[1].pending, true);
    assert.equal(item.destroyed, false);
    assert.equal(host.isVisible(), true);
    await list.selectItemById(list.getItems().find((row) => row.filePath === samplePath).id);
    await list.confirmSelection();
    assert.equal(opened.mock.callCount(), 2);
    assert.equal(host.isVisible(), true);
    assert.equal(pane.getActiveItem(), item);
  });

  it("keeps its command and shortcut on the image surface and out of the application menu", (t) => {
    const show = t.mock.method(view, "showFileList", () => {});
    const workspace = lumine.views.getView(lumine.workspace);

    lumine.commands.dispatch(workspace, "image-editor:list");
    assert.equal(show.mock.callCount(), 0);
    lumine.commands.dispatch(item.element, "image-editor:list");
    assert.equal(show.mock.callCount(), 1);

    const root = path.resolve(__dirname, "../..");
    const keymap = JSON.parse(fs.readFileSync(path.join(root, "keymaps", "main.json"), "utf8"));
    assert.equal(keymap[".image-editor"].g, "image-editor:list");
    assert.equal(keymap[".image-editor"]["shift-g"], "image-editor:grayscale");
    const menu = JSON.parse(fs.readFileSync(path.join(root, "menus", "main.json"), "utf8"));
    assert.ok(!JSON.stringify(menu.menu || []).includes("image-editor:list"));
  });

  it("destroys the folder picker with its image view", async () => {
    await showList();
    const picker = view.fileListView;
    const host = picker.selectListHost;
    const file = item.file;

    item.destroy();
    await file.closed;

    assert.equal(host.isDestroyed(), true);
    assert.deepEqual(picker.rows, []);
    assert.equal(view.fileListView, null, "the closed view released its picker");
  });

  it("explains why an image without a disk path cannot browse a folder", (t) => {
    t.mock.method(item, "getPath", () => null);
    t.mock.method(lumine.notifications, "addWarning", () => {});

    view.showFileList();

    globalThis.assertCalledWith(
      lumine.notifications.addWarning,
      "Save this image before browsing its folder.",
    );
    assert.equal(view.fileListView, undefined);
  });
});

describe("image-editor folder list lifecycle", () => {
  let picker, view, pathListeners;

  const listing = {
    directory: path.dirname(samplePath),
    files: [otherPath, samplePath],
    currentIndex: 1,
  };

  beforeEach((t) => {
    window.attachToDOM(lumine.views.getView(lumine.workspace));
    pathListeners = new Set();
    let currentPath = samplePath;
    view = {
      _destroyed: false,
      documentGeneration: 1,
      loadingAbortController: {},
      navigator: { invalidateCache: t.mock.fn() },
      editor: {
        file: {},
        destroyed: false,
        getPath: () => currentPath,
        onDidChangePath(callback) {
          pathListeners.add(callback);
          return new Disposable(() => pathListeners.delete(callback));
        },
        changePath(nextPath) {
          currentPath = nextPath;
          this.file = {};
          for (const callback of pathListeners) callback(nextPath);
        },
      },
      getFileList: t.mock.fn(async () => listing),
      loadImageFromNavigation: t.mock.fn(async () => true),
    };
    picker = new (require("../../lib/file-list"))(view);
    t.mock.method(lumine.workspace, "open", async () => ({}));
  });

  afterEach(async () => {
    const host = picker.selectListHost;
    picker.destroy();
    await host.destroy();
  });

  it("rereads on opening and does not publish a cancelled older folder result", async () => {
    const reads = [];
    view.getFileList.mock.mockImplementation(() => new Promise((resolve) => reads.push(resolve)));
    const firstOpening = picker.show();
    picker.selectListHost.cancel();
    const secondOpening = picker.show();
    const newestFile = path.join(path.dirname(samplePath), "newest.png");
    reads[1]({ ...listing, files: [newestFile] });
    await secondOpening;
    reads[0](listing);
    await firstOpening;

    assert.equal(view.navigator.invalidateCache.mock.callCount(), 2);
    assert.deepEqual(
      picker.selectList.getItems().map((row) => row.filePath),
      [newestFile],
    );
    assert.deepEqual(
      picker.rows.map((row) => row.filePath),
      [newestFile],
    );
    assert.equal(view.loadImageFromNavigation.mock.callCount(), 0);
  });

  it("keeps distinct filenames that differ only in case", async () => {
    const upperPath = path.join(path.dirname(samplePath), "Sample.png");
    view.getFileList.mock.mockImplementation(async () => ({
      ...listing,
      files: [upperPath, samplePath],
      currentIndex: 1,
    }));

    await picker.show();

    const rows = picker.selectList.getItems();
    assert.deepEqual(
      rows.map((row) => row.name),
      ["Sample.png", "sample.png"],
    );
    assert.equal(new Set(rows.map((row) => row.id)).size, 2);
    assert.equal(picker.selectList.getSelectedItem().filePath, samplePath);
    if (process.platform !== "win32") {
      await picker.selectList.selectItemById(rows[0].id);
      await picker.selectList.confirmSelection();
      assert.equal(lumine.workspace.open.mock.calls.at(-1).arguments[0], upperPath);
    }
  });

  it("joins a replacement folder read once, then drops a repeatedly invalidated picker", async () => {
    view.navigator.listGeneration = 0;
    const first = Promise.withResolvers();
    view.getFileList.mock.mockImplementation(() => first.promise);
    const opening = picker.show();
    view.navigator.listGeneration++;
    view.getFileList.mock.mockImplementation(async () => ({
      ...listing,
      files: [samplePath],
      currentIndex: 0,
    }));
    first.resolve(listing);
    await opening;
    assert.deepEqual(
      picker.rows.map((row) => row.filePath),
      [samplePath],
    );

    picker.selectListHost.cancel();
    view.getFileList.mock.resetCalls();
    view.getFileList.mock.mockImplementation(async () => {
      view.navigator.listGeneration++;
      return listing;
    });
    await picker.show();
    assert.equal(view.getFileList.mock.callCount(), 2);
    assert.equal(picker.selectListHost.isVisible(), false);
    assert.deepEqual(picker.rows, []);
  });

  it("uses the current index resolved by the navigator for a filesystem alias", async () => {
    const alias = path.join(path.dirname(samplePath), "SAMPLE.png");
    view.getFileList.mock.mockImplementation(async () => ({
      ...listing,
      files: [otherPath, alias],
    }));
    await picker.show();
    assert.equal(picker.selectList.getSelectedItem().filePath, alias);
  });

  it("rejects a retired row without scanning the current folder on confirmation", async (t) => {
    await picker.show();
    const stale = picker.rows[1];
    picker.selectListHost.cancel();
    await picker.show();
    const first = picker.rows[0];
    const readFirst = t.mock.fn(() => first);
    picker.rows = picker.rows.slice();
    Object.defineProperty(picker.rows, "0", { get: readFirst });
    await picker.openFile(stale);
    assert.equal(lumine.workspace.open.mock.callCount(), 0);
    await picker.openFile(picker.rows[1]);
    assert.equal(lumine.workspace.open.mock.callCount(), 1);
    assert.equal(readFirst.mock.callCount(), 0);
  });

  for (const changed of ["path", "load", "document"]) {
    it(`rejects a late folder result after the source ${changed} changes`, async () => {
      let finish;
      const pendingResponse = new Promise((resolve) => (finish = resolve));
      view.getFileList.mock.mockImplementation(() => pendingResponse);
      const opening = picker.show();
      if (changed === "path") view.editor.changePath(otherPath);
      else if (changed === "load") view.loadingAbortController = {};
      else view.documentGeneration++;
      finish(listing);
      await opening;

      assert.deepEqual(picker.rows, []);
      assert.deepEqual(picker.selectList.getItems(), []);
      assert.equal(picker.selectListHost.isVisible(), false);
      assert.equal(view.loadImageFromNavigation.mock.callCount(), 0);
    });
  }

  it("aborts an outstanding navigation when the picker is cancelled", async () => {
    await picker.show();
    let finish;
    lumine.workspace.open.mock.mockImplementation(
      () => new Promise((resolve) => (finish = resolve)),
    );
    await picker.selectList.selectItemById(
      picker.rows.find((row) => row.filePath === otherPath).id,
    );
    const confirmation = picker.selectList.confirmSelection();
    await pollUntil(() => lumine.workspace.open.mock.callCount() === 1);
    const signal = lumine.workspace.open.mock.calls.at(-1).arguments[1].signal;

    picker.selectListHost.cancel();

    assert.equal(signal.aborted, true);
    finish(false);
    await confirmation;
    assert.equal(picker.selectListHost.isVisible(), false);
  });

  it("allows retry after a failed load changes the view's loading generation", async () => {
    await picker.show();
    let attempts = 0;
    lumine.workspace.open.mock.mockImplementation(async () => {
      view.loadingAbortController = {};
      return ++attempts > 1 ? {} : undefined;
    });
    await picker.selectList.selectItemById(
      picker.rows.find((row) => row.filePath === otherPath).id,
    );

    await picker.selectList.confirmSelection();

    assert.equal(picker.selectListHost.isVisible(), true);
    assert.equal(attempts, 1);
    await picker.selectList.confirmSelection();
    assert.equal(attempts, 2);
    assert.equal(picker.selectListHost.isVisible(), false);
  });

  it("drops a late read and its path observer after destruction", async () => {
    let finish;
    const pendingResponse = new Promise((resolve) => (finish = resolve));
    view.getFileList.mock.mockImplementation(() => pendingResponse);
    const opening = picker.show();
    assert.equal(pathListeners.size, 1);

    picker.destroy();
    finish(listing);
    await opening;

    assert.equal(pathListeners.size, 0);
    assert.equal(picker.selectListHost.isDestroyed(), true);
    assert.deepEqual(picker.rows, []);
    assert.equal(view.loadImageFromNavigation.mock.callCount(), 0);
  });

  it("shows an empty folder result and cancels without navigation", async () => {
    view.getFileList.mock.mockImplementation(async () => ({
      ...listing,
      files: [],
      currentIndex: -1,
    }));
    await picker.show();
    await pollUntil(() => picker.selectList.getElement().textContent.includes("No images found"));
    assert.ok(picker.selectList.getElement().textContent.includes("No images found"));

    await picker.selectList.confirmSelection();

    assert.equal(picker.selectListHost.isVisible(), false);
    assert.equal(view.loadImageFromNavigation.mock.callCount(), 0);
  });
});
