const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const { canWaitForPaint, waitForPaint } = require("../../lib/first-paint");

function fixture() {
  const document = new EventTarget();
  const attrs = new Map();
  const image = Object.assign(new EventTarget(), {
    ownerDocument: document,
    complete: true,
    naturalWidth: 7680,
    decode: mock.fn(async () => {}),
    hasAttribute: (name) => attrs.has(name),
    getAttribute: (name) => attrs.get(name),
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: (name) => attrs.delete(name),
  });
  let paint, resize;
  const disconnect = mock.fn();
  document.visibilityState = "visible";
  document.defaultView = {
    PerformanceObserver: class {
      static supportedEntryTypes = ["element"];
      constructor(callback) {
        paint = (element) => callback({ getEntries: () => [{ element }] });
      }
      observe({ type }) {
        assert.equal(type, "element");
      }
      disconnect = disconnect;
    },
    ResizeObserver: class {
      constructor(callback) {
        resize = (width) => callback([{ contentRect: { width, height: 100 } }]);
      }
      observe(element) {
        assert.ok(element === image, "observed the displayed image");
      }
      disconnect = disconnect;
    },
  };
  const controller = new AbortController();
  return {
    image,
    document,
    controller,
    disconnect,
    start: () => waitForPaint(image, controller.signal),
    paint: (element) => paint(element),
    resize: (width) => resize(width),
  };
}

test("only visible large images with Element Timing support wait for paint", () => {
  const { document } = fixture();
  const pane = {
    ownerDocument: document,
    checkVisibility: () => true,
    offsetWidth: 640,
    offsetHeight: 480,
  };
  assert.ok(canWaitForPaint(pane, 16_000_000));
  assert.ok(!canWaitForPaint(pane, 15_999_999));
  assert.ok(!canWaitForPaint({ ...pane, offsetHeight: 0 }, 33_000_000));
  assert.ok(!canWaitForPaint({ ...pane, checkVisibility: () => false }, 33_000_000));
  document.visibilityState = "hidden";
  assert.ok(!canWaitForPaint(pane, 33_000_000));
  document.visibilityState = "visible";
  document.defaultView.PerformanceObserver.supportedEntryTypes = [];
  assert.ok(!canWaitForPaint(pane, 33_000_000));
});

test("only the requested element completes the first paint, without another decode", async () => {
  const f = fixture();
  const pending = f.start();
  f.resize(300);
  f.paint({});
  await Promise.resolve();
  assert.equal(f.disconnect.mock.callCount(), 0);
  f.paint(f.image);
  await pending;
  assert.equal(f.image.decode.mock.callCount(), 0);
  assert.equal(f.image.hasAttribute("elementtiming"), false);
  assert.equal(f.disconnect.mock.callCount(), 2);
});

test("cancellation retires both observers and ignores a late paint", async () => {
  const f = fixture();
  const pending = f.start();
  f.controller.abort();
  f.paint(f.image);
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(f.disconnect.mock.callCount(), 2);
  assert.equal(f.image.decode.mock.callCount(), 0);
});

test("a missing or unusable paint falls back once and preserves an existing timing tag", async () => {
  for (const interrupt of [
    (f) => f.resize(0),
    (f) => f.document.dispatchEvent(new Event("visibilitychange")),
    (f) => f.image.dispatchEvent(new Event("error")),
    (f) => {
      f.image.complete = false;
      f.paint(f.image);
    },
    (f) => {
      f.image.ownerDocument = new EventTarget();
      f.resize(100);
    },
  ]) {
    const f = fixture();
    f.image.setAttribute("elementtiming", "external");
    const pending = f.start();
    interrupt(f);
    f.paint(f.image);
    await pending;
    assert.equal(f.image.decode.mock.callCount(), 1);
    assert.equal(f.disconnect.mock.callCount(), 2);
    assert.equal(f.image.getAttribute("elementtiming"), "external");
  }
});
