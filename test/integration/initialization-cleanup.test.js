const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Image Editor initialization cleanup", () => {
  it("unloads a recovery bootstrap before runtime views have activated", async () => {
    const pack = lumine.packages.loadPackage("image-editor");
    pack.requireMainModule();
    pack.initializeForExternalUse("document restoration");
    assert.equal(pack.mainInitialized, true);
    assert.equal(pack.mainActivated, false);

    await lumine.packages.unloadPackage("image-editor", { serialize: false });

    assert.equal(lumine.packages.isPackageLoaded("image-editor"), false);
  });
});
