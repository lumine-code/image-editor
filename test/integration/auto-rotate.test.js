const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");

describe("image-editor auto-rotate command", () => {
  const command = "image-editor:auto-rotate";
  let item, view, image, detector, orientation;

  beforeEach(async (t) => {
    window.attachToDOM(lumine.workspace.getElement());
    const pkg = await lumine.packages.activatePackage("image-editor");
    const requireFromPackage = createRequire(path.join(pkg.path, "package.json"));
    orientation = requireFromPackage("./lib/auto-orientation");
    detector = t.mock.method(orientation, "detectOrientation", () => {});

    const canvas = document.createElement("canvas");
    canvas.width = 3;
    canvas.height = 2;
    const context = canvas.getContext("2d");
    context.fillRect(0, 0, 1, 1);
    item = await pkg.mainModule.openFromDataUrl(canvas.toDataURL(), "Auto-rotate sample");
    view = item.view;
    image = view.refs.image;
    await conditionPromise(() => view.loaded && image.complete);
  });

  afterEach(() => {
    item?.destroy();
    item = null;
  });

  it("rotates the displayed image and can undo the rotation", async () => {
    detector.mock.mockImplementation(async () => ({ degrees: 90, confidence: 22 }));

    await lumine.commands.dispatch(image, command);
    await conditionPromise(() => image.complete && image.naturalWidth === 2);

    assert.equal(detector.mock.callCount(), 1);
    const [pngBuffer] = detector.mock.calls[0].arguments;
    assert.equal(pngBuffer.subarray(1, 4).toString("ascii"), "PNG");
    assert.equal(image.naturalHeight, 3);
    assert.equal(view.historyManager.canUndo(), true);

    await lumine.commands.dispatch(image, "image-editor:undo");
    await conditionPromise(() => image.complete && image.naturalWidth === 3);
    assert.equal(image.naturalHeight, 2);
  });

  it("leaves upright and uncertain images unchanged", async (t) => {
    const rotate = t.mock.method(view, "rotateInOperation", () => {});
    const initialSource = image.src;
    const initialHistoryLength = view.historyManager.length;

    for (const result of [
      { degrees: 0, confidence: 22 },
      { degrees: 90, confidence: 10 },
      { degrees: null, confidence: null },
    ]) {
      detector.mock.mockImplementation(async () => result);
      await lumine.commands.dispatch(image, command);
    }

    assert.equal(detector.mock.callCount(), 3);
    assert.equal(rotate.mock.callCount(), 0);
    assert.equal(image.src, initialSource);
    assert.equal(view.historyManager.length, initialHistoryLength);
  });

  it("rotates before a flip dispatched during orientation detection", async () => {
    const detection = Promise.withResolvers();
    detector.mock.mockImplementation(() => detection.promise);
    const initialSource = image.src;

    const rotation = lumine.commands.dispatch(image, command);
    await conditionPromise(() => detector.mock.callCount() > 0);
    const flip = lumine.commands.dispatch(image, "image-editor:flip-horizontal");
    assert.deepEqual(item.document.operationQueue.waiting, ["Flip Horizontally"]);
    assert.equal(image.src, initialSource);
    detection.resolve({ degrees: 90, confidence: 22 });
    await Promise.all([rotation, flip]);

    assert.equal(image.naturalWidth, 2);
    assert.equal(image.naturalHeight, 3);
    const canvas = document.createElement("canvas");
    canvas.width = 2;
    canvas.height = 3;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    assert.equal(context.getImageData(0, 0, 1, 1).data[3], 255);
    assert.equal(context.getImageData(1, 0, 1, 1).data[3], 0);
    assert.equal(view.historyManager.length, 3);
  });

  it("runs the local detector from the renderer", { timeout: 35000 }, async () => {
    detector.mock.restore();
    const canvas = document.createElement("canvas");
    canvas.width = 300;
    canvas.height = 400;
    const context = canvas.getContext("2d");
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));

    const result = await orientation.detectOrientation(Buffer.from(await blob.arrayBuffer()));
    assert.equal(result.degrees, null);
  });

  it("cancels detection when the image closes", async () => {
    const detection = Promise.withResolvers();
    detector.mock.mockImplementation(() => detection.promise);
    const rotation = lumine.commands.dispatch(image, command);
    await conditionPromise(() => detector.mock.callCount() > 0);

    const [, { signal }] = detector.mock.calls[0].arguments;
    item.destroy();
    item = null;
    detection.resolve({ degrees: 90, confidence: 22 });
    await rotation;

    assert.equal(signal.aborted, true);
  });
});
