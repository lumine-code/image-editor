const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("image-editor folder opening in Launcher", () => {
  const sample = path.join(__dirname, "../../spec", "fixtures", "sample.png");
  let directory, main, pane, projectPaths;

  let mocks;
  beforeEach(async (t) => {
    mocks = t.mock;

    window.attachToDOM(lumine.workspace.getElement());
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "image-folder-")));
    fs.writeFileSync(path.join(directory, "00-notes.txt"), "Notes");
    fs.copyFileSync(sample, path.join(directory, "01-hidden.png"));
    fs.mkdirSync(path.join(directory, "nested"));
    fs.copyFileSync(sample, path.join(directory, "nested", "sample.png"));
    await lumine.packages.activatePackage("tree-view");
    await lumine.packages.activatePackage("launcher");
    main = (await lumine.packages.activatePackage("image-editor")).mainModule;
    lumine.config.set("core.ignoredNames", ["01-hidden.png"]);
    lumine.config.set("tree-view.hideIgnoredNames", true);
    lumine.config.set("tree-view.sortByExtension", false);
    projectPaths = lumine.project.getPaths();
    pane = lumine.workspace.getCenter().getActivePane().splitRight({ activate: false });
    t.mock.method(lumine.applicationDelegate, "open", () => {});
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("launcher");
    await lumine.workspace.discardEditorWindows();
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.packages.deactivatePackage("tree-view");
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(fs.realpathSync.native(directory)) !== fs.realpathSync.native(os.tmpdir()) ||
      !path.basename(directory).startsWith("image-folder-")
    )
      throw new Error("Unsafe image folder cleanup");
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  async function openFolder(action) {
    const host = await main.getLauncher().open({ path: directory, pane });
    const list = host.getModel();
    assert.equal(list.getSelectedItem().id, "project-folder");
    await list.selectItemById("image-editor:folder");
    assert.equal(list.getSelectedItem().label, "Image Editor");
    const result = action ? await list.runAction(action) : await list.confirmSelection();
    assert.equal(result.status, "success");
    if (action !== "launcher:open-in-new-window")
      assert.equal(lumine.applicationDelegate.open.mock.callCount(), 0);
    assert.deepEqual(lumine.project.getPaths(), projectPaths);
  }

  it("opens the first visible image in the requested pane even when SVG defaults to text", async () => {
    const first = path.join(directory, "02-first.svg");
    const next = path.join(directory, "03-next.png");
    fs.copyFileSync(sample, next);
    fs.writeFileSync(first, '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    lumine.config.set("image-editor.defaultExtensions", []);

    await openFolder();

    await conditionPromise(() => pane.getActiveItem()?.view?.loaded);
    const image = pane.getActiveItem();
    assert.equal(image.getURI(), first);
    assert.equal(image.view.readOnly, true);
    assert.deepEqual(await image.view.getFileList(), {
      directory,
      files: [first, next],
      currentIndex: 0,
    });
  });

  it("reports a folder with only hidden or nested images without opening a tab", async (t) => {
    const info = t.mock.method(lumine.notifications, "addInfo", () => {});
    await openFolder("launcher:open-in-current-window");
    await conditionPromise(() => info.mock.callCount() > 0);
    assert.equal(info.mock.callCount(), 1);
    assert.deepEqual(pane.getItems(), []);
  });

  it("carries the folder opener into a new window and opens the first image at startup", async () => {
    const first = path.join(directory, "first.png");
    fs.copyFileSync(sample, first);
    await openFolder("launcher:open-in-new-window");
    assert.equal(lumine.applicationDelegate.open.mock.callCount(), 1);
    assert.partialDeepStrictEqual(lumine.applicationDelegate.open.mock.calls.at(0).arguments[0], {
      pathsToOpen: [directory],
      opener: "image-editor:folder",
      openerPath: directory,
      newWindow: true,
    });
    assert.deepEqual(pane.getItems(), []);

    // Exercise the receiving window's startup code without launching a second process.
    const [{ opener, openerPath }] = lumine.applicationDelegate.open.mock.calls.at(0).arguments;
    await lumine.openLocations([{ pathToOpen: openerPath, opener }]);
    const image = lumine.workspace.getCenter().getActivePaneItem();
    assert.equal(image.getURI(), first);
    await conditionPromise(() => image.view.loaded);
  });

  async function openDetachedFolder() {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    mocks.method(lumine.workspace, "openEditorWindow", async () => extra);
    mocks.method(extra, "show", async () => {});
    mocks.method(extra, "focus", async () => {});
    await openFolder("launcher:open-in-detached-window");
    assert.deepEqual(
      lumine.workspace.openEditorWindow.mock.calls.map((call) => call.arguments),
      [[{ show: false }]],
    );
    return extra;
  }

  it("opens one image in the detached pane even when the same file is already visible", async () => {
    const first = path.join(directory, "first.png");
    fs.copyFileSync(sample, first);
    const original = await lumine.workspace.open(first, { pane, opener: "image-editor" });
    lumine.config.set("core.reuseOpenFilesAcrossPanes", true);
    const opened = [];
    const subscription = lumine.workspace.onDidOpen(({ uri }) => opened.push(uri));
    try {
      const extra = await openDetachedFolder();
      const image = extra.getEditorContainer().getActivePaneItem();
      assert.notEqual(image, original);
      assert.equal(image.getURI(), first);
      assert.equal(pane.getActiveItem(), original);
      assert.deepEqual(opened, [first]);
      assert.equal(extra.show.mock.callCount(), 1);
      assert.equal(extra.focus.mock.callCount(), 1);
      await conditionPromise(() => image.view.loaded);
    } finally {
      subscription.dispose();
    }
  });

  it("releases an empty detached window and reports the empty folder in the source window", async (t) => {
    const info = t.mock.method(lumine.notifications, "addInfo", () => {});
    const extra = await openDetachedFolder();
    assert.equal(extra.isDestroyed(), true);
    assert.equal(extra.show.mock.callCount(), 0);
    assert.equal(extra.focus.mock.callCount(), 0);
    assert.equal(info.mock.calls.at(0).arguments[1].window, pane.getContainer().getWindow());
  });
});
