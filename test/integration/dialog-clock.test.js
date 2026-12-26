const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Image preview dialog window ownership", () => {
  let extra, preview;

  beforeEach(async () => {
    extra = await lumine.workspace.openEditorWindow({ show: false });
  });

  afterEach(async () => {
    preview?.cleanup();
    await lumine.workspace.discardEditorWindows();
  });

  function createPreview(renderPreview = mock.fn()) {
    const document = extra.getDocument();
    const source = document.createElement("canvas");
    source.width = source.height = 2;
    source.naturalWidth = source.naturalHeight = 2;
    preview = require("../../lib/dialogs").forDocument(document).createPreviewPanel({
      sourceImage: source,
      renderPreview,
    });
    document.body.append(preview.container);
    return renderPreview;
  }

  it("uses the preview document's resize observer and debounce clock", (t) => {
    const window = extra.getDOMWindow();
    const resize = t.mock.method(window, "ResizeObserver");
    const timer = t.mock.method(window, "setTimeout");
    createPreview();
    preview.schedulePreview([3]);
    assert.ok(resize.mock.callCount() > 0);
    assert.ok(timer.mock.callCount() > 0);
  });

  it("ignores an already queued preview after cleanup", (t) => {
    const callbacks = [];
    for (const target of [window, extra.getDOMWindow()]) {
      t.mock.method(target, "setTimeout", (callback) => {
        callbacks.push(callback);
        return callbacks.length;
      });
      t.mock.method(target, "clearTimeout", () => {});
    }
    const render = createPreview();
    preview.schedulePreview([3]);
    const callback = callbacks.at(-1);
    preview.cleanup();
    callback();
    assert.equal(render.mock.callCount(), 0);
  });

  it("releases the preview when its presentation unloads", (t) => {
    const window = extra.getDOMWindow();
    const resize = t.mock.method(window, "ResizeObserver");
    createPreview();
    const observer = resize.mock.calls.at(-1)?.result;
    if (!observer) {
      assert.fail("The preview did not create an observer in its owning window");
      return;
    }
    const disconnect = t.mock.method(observer, "disconnect");
    window.dispatchEvent(new window.Event("unload"));
    assert.equal(disconnect.mock.callCount(), 1);
  });
});
