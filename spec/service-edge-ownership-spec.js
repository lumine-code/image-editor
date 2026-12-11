const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Image service edge ownership", () => {
  let main, directory, temporary, image, leases, roots;
  beforeEach(async () => {
    jasmine.useRealClock();
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      spyOn(lumine.shell, method).and.resolveTo();
    spyOn(lumine.application, "openWindow").and.resolveTo();
    spyOn(lumine.clipboard, "write");
    leases = [];
    roots = [];
    temporary = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(temporary, "image-edges-owned-")));
    jasmine.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("tree-view");
    const pack = await lumine.packages.activatePackage("image-editor");
    main = pack.mainModule;
    for (const name of ["first.png", "second.png"])
      fs.copyFileSync(path.join(pack.path, "spec/fixtures/sample.png"), path.join(directory, name));
    image = await lumine.workspace.open(path.join(directory, "first.png"));
    await conditionPromise(() => image.view.loaded && image.view.refs.image.complete);
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    for (const item of lumine.workspace.getPaneItems()) item.destroy?.();
    if (lumine.packages.isPackageLoaded("image-editor"))
      await lumine.packages.unloadPackage("image-editor");
    for (const root of roots) root.remove();
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(fs.realpathSync.native(directory)) !== temporary ||
      !path.basename(directory).startsWith("image-edges-owned-")
    )
      throw Error("Unsafe owned image service cleanup");
    fs.rmSync(directory, { recursive: true, force: true });
  });
  function provide(name, service) {
    const payload =
      name === "status-bar"
        ? {
            observeWindows(create) {
              const window = lumine.workspace.getMainWindow();
              return create(service, {
                window,
                document: window.getDocument(),
                editorContainer: window.getEditorContainer(),
              });
            },
          }
        : service;
    const lease = lumine.packages.serviceHub.provide(
      name,
      name === "status-bar" ? "2.0.0" : "1.0.0",
      payload,
    );
    leases.push(lease);
    return lease;
  }
  function status() {
    const root = document.createElement("div");
    lumine.workspace.getElement().append(root);
    roots.push(root);
    return {
      root,
      addLeftTile({ item }) {
        root.append(item.element);
        return { destroy: () => item.element.remove() };
      },
    };
  }
  it("retains a real status tile until the last shared service edge retires", () => {
    const service = status();
    const first = provide("status-bar", service);
    const second = provide("status-bar", service);
    const element = service.root.querySelector(".status-image");
    expect(element.textContent).toContain("2x2");
    first.dispose();
    expect(service.root.querySelector(".status-image")).toBe(element);
    second.dispose();
    expect(service.root.querySelector(".status-image")).toBeNull();
  });
  it("owns independent tiles for overlapping service providers", () => {
    const a = status(),
      b = status();
    provide("status-bar", a);
    const second = provide("status-bar", b);
    expect(a.root.querySelector(".status-image")?.textContent).toContain("2x2");
    expect(b.root.querySelector(".status-image")?.textContent).toContain("2x2");
    second.dispose();
    expect(b.root.querySelector(".status-image")).toBeNull();
    expect(a.root.querySelector(".status-image")?.textContent).toContain("2x2");
  });
  it("stops a retired status view from observing actual image transformations", async () => {
    const service = status();
    const lease = provide("status-bar", service);
    const retired = main.imageEditorStatusView;
    const updated = spyOn(retired, "getImageSize").and.callThrough();
    lease.dispose();
    image.view.resizeImage(4, 3);
    await conditionPromise(
      () =>
        image.view.refs.image.naturalWidth === 4 &&
        image.view.refs.image.naturalHeight === 3 &&
        image.view.loaded,
    );
    expect(updated).not.toHaveBeenCalled();
    expect(service.root.querySelector(".status-image")).toBeNull();
  });
  it("uses ordinary live status providers", () => {
    const service = status();
    provide("status-bar", service);
    expect(service.root.querySelector(".status-image").textContent).toContain("2x2");
  });

  it("keeps its existing status tile during image serialization and admits a new provider on reactivation", async () => {
    const packages = lumine.packages;
    const previous = status();
    const previousLease = provide("status-bar", previous);
    const previousTile = previous.root.querySelector(".status-image");
    const replacement = status();
    const filePath = image.getPath();
    const changed = document.createElement("canvas");
    changed.width = 4;
    changed.height = 3;
    changed.getContext("2d").fillRect(0, 0, changed.width, changed.height);
    await image.view.commitCanvas(changed);
    expect(image.getFileState()).toBe("modified");

    const preparing = Promise.withResolvers();
    const release = Promise.withResolvers();
    const pixels = image.getPaneItemDocument().pixelBlob;
    const readPixels = pixels.arrayBuffer.bind(pixels);
    spyOn(pixels, "arrayBuffer").and.callFake(async () => {
      preparing.resolve();
      await release.promise;
      return readPixels();
    });

    const stopping = packages.deactivatePackage("image-editor");
    try {
      await Promise.race([
        preparing.promise,
        stopping.then(() => {
          throw new Error("Image editor deactivation did not prepare the edited pixels");
        }),
      ]);
      expect(packages.getPackageLifecycleState("image-editor")).toBe("deactivating");
      provide("status-bar", replacement);

      expect(previousTile).not.toBeNull();
      expect(previous.root.querySelector(".status-image")).toBe(previousTile);
      expect(replacement.root.querySelector(".status-image")).toBeNull();

      release.resolve();
      await stopping;
      expect(previous.root.querySelector(".status-image")).toBeNull();
      previousLease.dispose();

      await packages.activatePackage("image-editor");
      const reopened = await lumine.workspace.open(filePath);
      await conditionPromise(() => reopened.view.loaded);
      expect(replacement.root.querySelector(".status-image")?.textContent).toContain("2x2");
    } finally {
      release.resolve();
      await Promise.allSettled([stopping]);
    }
  });
});
