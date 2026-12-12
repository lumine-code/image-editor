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
    spyOn(lumine.workspace, "openPathInNewWindow").and.resolveTo();
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("launcher");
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

  async function openFolder() {
    const host = await main.getLauncher().open({ path: directory, pane });
    const list = host.getModel();
    expect(list.getSelectedItem().id).toBe("project-folder:new-window");
    await list.selectItemById("opener:image-editor:folder");
    expect(list.getSelectedItem().label).toBe("Image Editor");
    expect(list.getSelectedItem().destinations).toEqual(["current"]);
    expect((await list.confirmSelection()).status).toBe("success");
    expect(lumine.workspace.openPathInNewWindow).not.toHaveBeenCalled();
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
    await openFolder();
    await conditionPromise(() => info.calls.any());
    expect(info).toHaveBeenCalledTimes(1);
    expect(pane.getItems()).toEqual([]);
  });
});
