const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const RasterSource = require("../../lib/raster-source");

// Container headers for exercising the reader. Real decoded pixels are
// checked in large-transforms.test.js in the renderer.
function png(width = 4000, extra = "") {
  const bytes = Buffer.alloc(32768);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  function chunk(start, type, length) {
    bytes.writeUInt32BE(length, start);
    bytes.write(type, start + 4);
    return start + 12 + length;
  }
  let offset = chunk(8, "IHDR", 13);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(4000, 20);
  if (extra) offset = chunk(offset, extra, 8);
  offset = chunk(offset, "IDAT", bytes.length - offset - 24);
  chunk(offset, "IEND", 0);
  return bytes;
}

function fixture(t, bytes, beforeStat) {
  const stats = { isFile: () => true, dev: 1, ino: 2, ctimeMs: 3, mtimeMs: 4, size: bytes.length };
  const source = new RasterSource();
  const payloads = new Set();
  const opened = t.mock.method(fs.promises, "open", async () => {
    let position = 0;
    return {
      async read(target, offset = 0, length = target.length) {
        if (offset > 0) payloads.add(target);
        const n = bytes.copy(target, offset, position, position + length);
        position += n;
        return { bytesRead: n };
      },
      stat: async () => {
        beforeStat?.(stats);
        return { ...stats };
      },
      close: async () => {},
    };
  });
  t.mock.method(fs.promises, "stat", async () => ({ ...stats }));
  t.after(() => {
    for (const url of source.blobs.keys()) URL.revokeObjectURL(url);
    source.dispose();
  });
  const open = (signal = new AbortController().signal) =>
    source.open("plot.png", { ...stats }, signal, "media");
  return { source, stats, open, opened, payloads };
}

test("adopts a matching read once and preserves the exact bytes independently of disk", async (t) => {
  const bytes = png();
  const { source, open, opened } = fixture(t, bytes);
  source.prefetch("plot.png");
  await Promise.resolve();
  const url = await open();
  assert.equal(opened.mock.callCount(), 1);
  const blob = source.blobs.get(url);
  assert.ok(RasterSource.canRestoreOriginal(blob));
  const original = Buffer.from(bytes);
  bytes.fill(0);
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), original);
  assert.equal(await open(), "media");
  assert.equal(opened.mock.callCount(), 2);
});

test("retries a change-time race once and uses only the stable read", async (t) => {
  const bytes = png();
  const { source, stats, open, opened } = fixture(t, bytes, (current) => {
    if (opened.mock.callCount() === 1) {
      current.ctimeMs++;
      bytes[100] = 123;
    }
  });
  const url = await open();
  assert.equal(opened.mock.callCount(), 2);
  assert.deepEqual(Buffer.from(await source.blobs.get(url).arrayBuffer()), bytes);
  const next = await source.open("next.png", stats, new AbortController().signal, "media");
  assert.ok(source.remember(url, next));
  assert.equal(await open(), url, "reversal reuses the verified revision");
  assert.equal(opened.mock.callCount(), 3);
});

test("adopts retried read-ahead without opening the same revision a third time", async (t) => {
  const { source, open, opened, payloads } = fixture(t, png(), (stats) => {
    if (opened.mock.callCount() === 1) stats.ctimeMs++;
  });
  source.prefetch("plot.png");
  // The fake file resolves all reads in microtasks.
  await new Promise(setImmediate);
  assert.equal(opened.mock.callCount(), 2);
  assert.match(await open(), /^blob:/);
  assert.equal(opened.mock.callCount(), 2);
  assert.equal(payloads.size, 1, "both attempts use one compressed buffer");
});

test("a superseded prefetch never retries or rebases the next request", async (t) => {
  const { source, open, opened } = fixture(t, png(), (stats) => {
    if (opened.mock.callCount() === 1) {
      stats.ctimeMs++;
      source.prefetch("plot.png");
    }
  });
  source.prefetch("plot.png");
  await new Promise(setImmediate);
  assert.match(await open(), /^blob:/);
  assert.equal(opened.mock.callCount(), 2);
});

test("falls back on repeated metadata changes and never retries a replacement", async (t) => {
  const { open, opened } = fixture(t, png(), (stats) => {
    if (opened.mock.callCount() <= 2) stats.ctimeMs++;
    else stats.ino++;
  });
  assert.equal(await open(), "media");
  assert.equal(opened.mock.callCount(), 2);
  assert.equal(await open(), "media");
  assert.equal(opened.mock.callCount(), 3);
});

test("a replacement with the same size and timestamp invalidates read-ahead", async (t) => {
  const { source, stats, open, opened } = fixture(t, png());
  source.prefetch("plot.png");
  await Promise.resolve();
  await Promise.resolve();
  stats.ino++;
  assert.match(await open(), /^blob:/);
  assert.equal(opened.mock.callCount(), 2);
});

test("reuses just the previous URL on reversal and retires it on invalidation or replacement", async (t) => {
  const { source, stats, open, opened } = fixture(t, png());
  const first = await open();
  const second = await source.open("next.png", stats, new AbortController().signal, "media");
  assert.ok(source.remember(first, second));
  assert.equal(await open(), first);
  assert.equal(opened.mock.callCount(), 2);

  assert.ok(source.remember(first, second));
  source.invalidate();
  const fresh = await open();
  assert.notEqual(fresh, first);
  assert.ok(source.remember(fresh, second));
  stats.ctimeMs++;
  assert.notEqual(await open(), fresh);
  assert.equal(opened.mock.callCount(), 4);
});

test("a new direction and an aborted request cannot publish an old URL", async (t) => {
  const { source, open, opened } = fixture(t, png());
  source.prefetch("plot.png");
  source.prefetch("other.png");
  const controller = new AbortController();
  const pending = open(controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(opened.mock.callCount(), 1);
  assert.equal(source.blobs.size, 0);
});

test("metadata stays out of reusable history and animated PNGs stay on the media path", async (t) => {
  const bytes = png(4000, "tEXt");
  const { source, open, stats, opened } = fixture(t, bytes);
  const blob = source.blobs.get(await open());
  assert.equal(blob.type, "image/png");
  assert.equal(RasterSource.canRestoreOriginal(blob), false);
  bytes.set(png(4000, "acTL"));
  assert.equal(await open(), "media");
  bytes.set(png(3999));
  assert.equal(await open(), "media");
  bytes.set(png());
  stats.size = 17 * 1024 * 1024;
  assert.equal(await open(), "media");
  assert.equal(opened.mock.callCount(), 3);
});
