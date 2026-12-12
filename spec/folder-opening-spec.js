const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("image-editor folder opening in Launcher", () => {
  const sample = path.join(__dirname, "fixtures", "sample.png");
  let directory, main, pane, projectPaths;

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    spyOn(lumine.applicationDelegate, "open");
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
    expect(list.getSelectedItem().id).toBe("project-folder");
    await list.selectItemById("image-editor:folder");
    expect(list.getSelectedItem().label).toBe("Image Editor");
    const result = action ? await list.runAction(action) : await list.confirmSelection();
    expect(result.status).toBe("success");
    if (action !== "launcher:open-in-new-window")
      expect(lumine.applicationDelegate.open).not.toHaveBeenCalled();
    expect(lumine.project.getPaths()).toEqual(projectPaths);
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
    expect(image.getURI()).toBe(first);
    expect(image.view.readOnly).toBeTrue();
    expect(await image.view.getFileList()).toEqual({
      directory,
      files: [first, next],
      currentIndex: 0,
    });
  });

  it("reports a folder with only hidden or nested images without opening a tab", async () => {
    const info = spyOn(lumine.notifications, "addInfo");
    await openFolder("launcher:open-in-current-window");
    await conditionPromise(() => info.calls.any());
    expect(info).toHaveBeenCalledTimes(1);
    expect(pane.getItems()).toEqual([]);
  });

  it("carries the folder opener into a new window and opens the first image at startup", async () => {
    const first = path.join(directory, "first.png");
    fs.copyFileSync(sample, first);
    await openFolder("launcher:open-in-new-window");
    expect(lumine.applicationDelegate.open).toHaveBeenCalledTimes(1);
    expect(lumine.applicationDelegate.open.calls.first().args[0]).toEqual(
      jasmine.objectContaining({
        pathsToOpen: [directory],
        opener: "image-editor:folder",
        openerPath: directory,
        newWindow: true,
      }),
    );
    expect(pane.getItems()).toEqual([]);

    // Exercise the receiving window's startup code without launching a second process.
    const [{ opener, openerPath }] = lumine.applicationDelegate.open.calls.first().args;
    await lumine.openLocations([{ pathToOpen: openerPath, opener }]);
    const image = lumine.workspace.getCenter().getActivePaneItem();
    expect(image.getURI()).toBe(first);
    await conditionPromise(() => image.view.loaded);
  });

  async function openDetachedFolder() {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    spyOn(lumine.workspace, "openEditorWindow").and.resolveTo(extra);
    spyOn(extra, "show").and.resolveTo();
    spyOn(extra, "focus").and.resolveTo();
    await openFolder("launcher:open-in-detached-window");
    expect(lumine.workspace.openEditorWindow).toHaveBeenCalledOnceWith({ show: false });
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
      expect(image).not.toBe(original);
      expect(image.getURI()).toBe(first);
      expect(pane.getActiveItem()).toBe(original);
      expect(opened).toEqual([first]);
      expect(extra.show).toHaveBeenCalledTimes(1);
      expect(extra.focus).toHaveBeenCalledTimes(1);
      await conditionPromise(() => image.view.loaded);
    } finally {
      subscription.dispose();
    }
  });

  it("releases an empty detached window and reports the empty folder in the source window", async () => {
    const info = spyOn(lumine.notifications, "addInfo");
    const extra = await openDetachedFolder();
    expect(extra.isDestroyed()).toBeTrue();
    expect(extra.show).not.toHaveBeenCalled();
    expect(extra.focus).not.toHaveBeenCalled();
    expect(info.calls.first().args[1].window).toBe(pane.getContainer().getWindow());
  });
});
