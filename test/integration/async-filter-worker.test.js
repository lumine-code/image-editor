const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

describe("image filter worker in Chromium", () => {
  let items;

  let mocks;
  beforeEach((t) => {
    mocks = t.mock;

    window.attachToDOM(lumine.workspace.getElement());
    items = [];
  });

  afterEach(async () => {
    for (const item of items) item.destroy();
    await lumine.packages.deactivatePackage("image-editor");
  });

  function watchWorker() {
    // Keep Chromium's actual EventTarget and worker lifecycle. Tests decide
    // when the input may cross the transport and when a fault is dispatched.
    // eslint-disable-next-line n/no-unsupported-features/node-builtins
    const NativeWorker = globalThis.Worker;
    const workers = [];
    mocks.method(globalThis, "Worker", function (url) {
      const worker = new NativeWorker(url);
      const postNative = worker.postMessage.bind(worker);
      const record = {
        url,
        worker,
        terminate: mocks.method(worker, "terminate"),
        release: () => postNative(...record.message),
      };
      mocks.method(worker, "postMessage", (...message) => (record.message = message));
      workers.push(record);
      return worker;
    });
    return { workers, revoke: mocks.method(URL, "revokeObjectURL") };
  }

  async function openImage() {
    const { mainModule } = await lumine.packages.activatePackage("image-editor");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1024;
    const context = canvas.getContext("2d");
    const gradient = context.createLinearGradient(0, 0, canvas.width, canvas.height);
    gradient.addColorStop(0, "#173451");
    gradient.addColorStop(1, "#dc985f");
    context.fillStyle = gradient;
    context.fillRect(0, 0, canvas.width, canvas.height);
    const item = await mainModule.openFromDataUrl(canvas.toDataURL(), "Image worker fixture");
    items.push(item);
    await conditionPromise(() => item.view.loaded && item.view.refs.image.complete);
    return item;
  }

  function hashPixels(data) {
    return crypto.createHash("sha256").update(data).digest("hex");
  }

  it("rejects messageerror and removes transport listeners when Chromium cannot read the reply", async () => {
    const { applyFilter } = require("../../lib/async-filter");
    const { workers, revoke } = watchWorker();
    const controller = new AbortController();
    const settling = applyFilter(new ImageData(2, 2), "invertColors", [], controller.signal).then(
      () => "resolved",
      (error) => error.message,
    );
    const [{ worker, url, terminate }] = workers;
    worker.dispatchEvent(new MessageEvent("messageerror"));
    // Release the original implementation too, so a missing listener gives
    // a prompt red test instead of holding a worker until the test times out.
    controller.abort(new Error("Chromium messageerror did not reject the request"));
    assert.equal(await settling, "Unable to read the image filter worker result");
    assert.equal(terminate.mock.callCount(), 1);
    assert.deepEqual(
      revoke.mock.calls.map((call) => call.arguments),
      [[url]],
    );
    assert.equal(worker.dispatchEvent(new Event("error", { cancelable: true })), true);
  });

  it("releases a cancelled request and ignores its later transport events", async () => {
    const { applyFilter } = require("../../lib/async-filter");
    const { workers, revoke } = watchWorker();
    const controller = new AbortController();
    const cancelled = new Error("Discard this filter request");
    const settling = assert.rejects(
      applyFilter(new ImageData(2, 2), "invertColors", [], controller.signal),
      (error) => require("node:util").isDeepStrictEqual(error, cancelled),
    );
    const [{ worker, url, terminate }] = workers;
    controller.abort(cancelled);
    await settling;
    worker.dispatchEvent(new MessageEvent("messageerror"));
    worker.dispatchEvent(new MessageEvent("message", { data: new Uint8ClampedArray(16) }));
    assert.equal(terminate.mock.callCount(), 1);
    assert.deepEqual(
      revoke.mock.calls.map((call) => call.arguments),
      [[url]],
    );
  });

  it("stops the worker and releases the canvas when the last document owner closes", async (t) => {
    const item = await openImage();
    const transforms = require("../../lib/transforms");
    const model = item.document;
    const view = item.view;
    const publish = t.mock.method(model, "publishPixels");
    const releaseCanvas = t.mock.method(view, "returnCanvasToPool");
    const captureCanvas = t.mock.method(transforms, "imageToCanvas");
    const { workers, revoke } = watchWorker();
    const editing = view.invertColors();
    await conditionPromise(() => workers[0]?.message, "image filter worker input");
    const [{ worker, url, terminate }] = workers;

    item.destroy();
    await editing;
    worker.dispatchEvent(new MessageEvent("message", { data: new Uint8ClampedArray(4) }));
    assert.equal(model.destroyed, true);
    assert.equal(model.operationQueue.running, null);
    assert.equal(publish.mock.callCount(), 0);
    assert.ok(
      releaseCanvas.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [
          captureCanvas.mock.calls.at(0).result,
        ]),
      ),
    );
    assert.equal(terminate.mock.callCount(), 1);
    assert.deepEqual(
      revoke.mock.calls.map((call) => call.arguments).filter(([revoked]) => revoked === url),
      [[url]],
    );
  });

  it("publishes the same bytes as synchronous filtering to a surviving shared view", async () => {
    const item = await openImage();
    const filters = require("../../lib/filters");
    const transforms = require("../../lib/transforms");
    const model = item.document;
    const { item: copy } = await lumine.workspace.copyPaneItem(item, { splitDirection: "right" });
    items.push(copy);
    await conditionPromise(() => copy.view.loaded && copy.view.refs.image.complete);
    const original = transforms.imageToCanvas(copy.view.refs.image);
    const expected = original.getContext("2d").getImageData(0, 0, original.width, original.height);
    filters.invertColors(expected);
    const expectedHash = hashPixels(expected.data);
    const revision = model.pixelRevision;
    const { workers, revoke } = watchWorker();
    const editing = item.view.invertColors();
    await conditionPromise(() => workers[0]?.message, "image filter worker input");
    const [request] = workers;
    const [{ imageData }, transfer] = request.message;
    assert.equal(transfer.length, 1);
    assert.equal(transfer[0], imageData.data.buffer);

    item.destroy();
    assert.equal(model.destroyed, false);
    request.release();
    assert.equal(imageData.data.byteLength, 0);
    await editing;
    await conditionPromise(
      () =>
        model.pixelRevision > revision &&
        !copy.view.pixelSyncPromise &&
        copy.view.refs.image.complete,
      "filtered pixels reach the remaining view",
    );
    const actual = transforms.imageToCanvas(copy.view.refs.image);
    assert.equal(
      hashPixels(actual.getContext("2d").getImageData(0, 0, actual.width, actual.height).data),
      expectedHash,
    );
    assert.equal(request.terminate.mock.callCount(), 1);
    assert.deepEqual(
      revoke.mock.calls.map((call) => call.arguments).filter(([url]) => url === request.url),
      [[request.url]],
    );
  });
});
