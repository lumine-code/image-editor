const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Image Editor status action menu", () => {
  let image, metadata, metadataLease;
  const tile = () => lumine.workspace.getElement().querySelector(".status-image");
  beforeEach(async (t) => {
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("status-bar");
    const pack = await lumine.packages.activatePackage("image-editor");
    metadata = { showForItem: t.mock.fn(async () => {}) };
    metadataLease = pack.mainModule.consumeMetadata(metadata);
    image = await lumine.workspace.open(path.join(__dirname, "../../spec", "fixtures/sample.png"));
    await conditionPromise(() => image.view.loaded && tile()?.textContent.includes("2x2"));
    image.view.element.focus();
  });
  afterEach(async () => {
    metadataLease.dispose();
    await lumine.packages.deactivatePackage("image-editor");
  });
  it("clears the last image's coordinates on a tab switch without waiting for another move", async () => {
    const position = tile().querySelector(".mouse-position");
    image.view.emitter.emit("mouse-position", { imgX: 1, imgY: 0 });
    assert.equal(position.style.display, "");
    const text = position.firstChild;
    image.view.emitter.emit("mouse-position", { imgX: 1, imgY: 0 });
    assert.equal(position.firstChild, text);
    const other = await lumine.workspace.open(
      path.join(path.dirname(image.getPath()), "other.png"),
    );
    try {
      assert.equal(position.style.display, "none");
    } finally {
      other.destroy();
    }
  });
  it("offers properties and opens the same view exactly once through either input", async () => {
    const element = tile();
    const menu = lumine.contextMenu.templateForElement(element);
    assert.deepEqual(
      menu.map((item) => item.command),
      ["image-editor:show-properties"],
    );
    const [tooltip] = lumine.tooltips.findTooltips(element);
    assert.ok(tooltip.getTitle().includes("Click to show image metadata."));
    const properties = metadata.showForItem;
    element.dispatchEvent(new MouseEvent("click", { button: 2, bubbles: true }));
    lumine.contextMenu.templateForElement(element);
    assert.equal(properties.mock.callCount(), 0);
    element.click();
    assert.equal(properties.mock.callCount(), 1);
    globalThis.assertCalledWith(properties, image, { focus: true });
    await lumine.commands.dispatch(element, menu[0].command);
    assert.equal(properties.mock.callCount(), 2);
  });
  it("retires tile commands and listeners on deactivation", async (t) => {
    const element = tile();
    await lumine.packages.deactivatePackage("image-editor");
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});
    element.click();
    assert.equal(dispatch.mock.callCount(), 0);
    assert.ok(
      !lumine.contextMenu
        .templateForElement(element)
        .map((item) => item.command)
        .includes("image-editor:show-properties"),
    );
  });
  it("looks up a custom properties shortcut on the image view and suppresses it without an image", async () => {
    const element = tile();
    const keys = lumine.keymaps.add("image-status-shortcut-spec", {
      ".image-editor": { "ctrl-alt-1": "image-editor:show-properties" },
    });
    try {
      const menu = lumine.contextMenu.templateForElement(element);
      const label = process.platform === "darwin" ? "⌃⌥1" : "Ctrl+Alt+1";
      assert.equal(menu[0].keyBindingLabel, label);
      const popup = lumine.contextMenu.show(element, menu);
      try {
        assert.equal(popup.element.querySelector(".menu-item-keystroke").textContent, label);
      } finally {
        popup.close();
      }
      await lumine.workspace.open();
      assert.equal(lumine.contextMenu.templateForElement(element)[0].keyBindingLabel, undefined);
    } finally {
      keys.dispose();
    }
  });
});
