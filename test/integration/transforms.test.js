const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const CanvasPool = require("../../lib/canvas-pool");
const transforms = require("../../lib/transforms");

async function zoomedImage() {
  const source = document.createElement("canvas");
  source.width = 9;
  source.height = 7;
  const ctx = source.getContext("2d");
  ctx.fillStyle = "#ff3300";
  ctx.fillRect(0, 0, 5, 6);
  ctx.fillStyle = "#0077ff80";
  ctx.fillRect(3, 2, 6, 5);
  const image = new Image(36, 28);
  image.src = source.toDataURL();
  await image.decode();
  assert.equal(image.naturalWidth, 9);
  assert.equal(image.width, 36);
  return image;
}

function pixels(canvas, width = canvas.width, height = canvas.height) {
  const x = Math.floor((canvas.width - width) / 2);
  const y = Math.floor((canvas.height - height) / 2);
  return canvas.getContext("2d").getImageData(x, y, width, height).data;
}

describe("image transforms", () => {
  it("keeps draw-only rotations independent from readback canvases, including translucent PNGs", async () => {
    const pool = new CanvasPool();
    const raster = pool.getCanvas(31, 27);
    const ctx = raster.getContext("2d");
    const source = ctx.createImageData(31, 27);
    for (let i = 0; i < source.data.length; i++) source.data[i] = (i * 43 + (i >> 2)) % 256;
    ctx.putImageData(source, 0, 0);
    const image = new Image();
    image.src = raster.toDataURL();
    await image.decode();
    pool.returnCanvas(raster);
    const rotated = transforms.rotateImage(image, 90, pool);
    assert.equal(rotated.getContext("2d").getContextAttributes().willReadFrequently, false);
    const decoded = new Image();
    const url = URL.createObjectURL(await transforms.canvasToBlob(rotated));
    try {
      decoded.src = url;
      await decoded.decode();
      const result = transforms.imageToCanvas(decoded, pool);
      const expected = pool.getCanvas(27, 31);
      const reference = expected.getContext("2d");
      reference.setTransform(0, 1, -1, 0, 27, 0);
      reference.drawImage(image, 0, 0);
      assert.deepEqual(pixels(result), pixels(expected));
      pool.returnCanvas(rotated);
      const scratch = pool.getCanvas(27, 31);
      assert.equal(scratch.getContext("2d").getContextAttributes().willReadFrequently, true);
    } finally {
      URL.revokeObjectURL(url);
    }
  });

  it("preserves the original canvas pixels at any display size", async (t) => {
    const image = await zoomedImage();
    const pool = new CanvasPool();
    const source = transforms.imageToCanvas(image, pool);
    const borrow = t.mock.method(pool, "getCanvas");
    for (const [name, ...args] of [
      ["rotateImage", 90],
      ["rotateImage", -90],
      ["rotateImage", 180],
      ["flipHorizontal"],
      ["flipVertical"],
      ["resizeImage", 4, 3],
      ["resizeImage", 15, 11],
      ["freeRotateImage", 17, true],
      ["freeRotateImage", -31, false],
    ]) {
      const expected = transforms[name](source, ...args, pool);
      const before = borrow.mock.callCount();
      const actual = transforms[name](image, ...args, pool);
      const resamples = name === "freeRotateImage" || name === "resizeImage";
      assert.equal(borrow.mock.callCount() - before, resamples ? 2 : 1, name);
      assert.equal(actual.width, expected.width, name);
      assert.equal(actual.height, expected.height, name);
      assert.deepEqual(pixels(actual), pixels(expected), name);
      assert.ok(actual.getContext("2d").getTransform().isIdentity, name);
      pool.returnCanvas(expected);
      pool.returnCanvas(actual);
    }
  });

  it("reuses the source raster for trimming and preserves every edge pixel", async (t) => {
    const image = await zoomedImage();
    const pool = new CanvasPool();
    const source = transforms.imageToCanvas(image, pool);
    for (const [angle, expandCanvas, width, height] of [
      [17, true, 7, 4],
      [-31, true, 6, 4],
      [45, false, 4, 4],
      [90, false, 7, 7],
    ]) {
      const expanded = transforms.freeRotateImage(source, angle, expandCanvas, pool);
      const cropPool = new CanvasPool();
      const borrow = t.mock.method(cropPool, "getCanvas");
      const trimmed = transforms.freeRotateImage(
        image,
        angle,
        { expandCanvas, trim: true },
        cropPool,
      );
      assert.equal(borrow.mock.callCount(), 3);
      assert.ok(trimmed === borrow.mock.calls[0].result, "reuse the released image raster");
      assert.deepEqual(borrow.mock.calls.at(-1).arguments.slice(0, 2), [width, height]);
      assert.deepEqual(pixels(trimmed), pixels(expanded, width, height), String(angle));
      pool.returnCanvas(expanded);
      cropPool.returnCanvas(trimmed);
    }
  });
});

describe("image canvas pool", () => {
  it("returns a clean, reusable context after drawing fails", () => {
    const pool = new CanvasPool();
    const canvas = pool.getCanvas(3, 4);
    const ctx = canvas.getContext("2d");
    ctx.fillRect(0, 0, 3, 4);
    pool.returnCanvas(canvas);
    const invalid = { width: 3, height: 4 };
    assert.throws(() => transforms.flipVertical(invalid, pool), { name: "TypeError" });
    const reused = pool.getCanvas(3, 4);
    assert.ok(reused === canvas, "failed draw should release its canvas");
    assert.ok(ctx.getTransform().isIdentity);
    assert.ok(pixels(reused).every((byte) => byte === 0));
    assert.equal(ctx.getContextAttributes().willReadFrequently, true);
  });

  it("evicts the oldest idle surface across tabs while leaving borrowed pixels intact", () => {
    const idle = new CanvasPool.IdleCanvases(20);
    const a = new CanvasPool(3, 20, idle);
    const b = new CanvasPool(3, 20, idle);
    const c = new CanvasPool(3, 20, idle);
    const first = a.getCanvas(3, 4);
    const second = b.getCanvas(2, 4);
    a.returnCanvas(first);
    b.returnCanvas(second);
    const held = a.getCanvas(4, 4);
    assert.ok(held === first, "reused first canvas");
    const third = c.getCanvas(4, 4);
    c.returnCanvas(third);
    assert.equal(second.width, 0);
    assert.equal(b.size, 0);
    assert.equal(held.width, 4);
    a.returnCanvas(held);
    assert.equal(third.width, 0);
    assert.equal(idle.total, 16);
    a.clear();
    assert.equal(idle.total, 0);
    assert.equal(idle.owners.size, 0);
  });

  it("bounds retained pixels and rejects late returns after changing documents", () => {
    const pool = new CanvasPool(3, 20);
    const old = pool.getCanvas(4, 4);
    const current = pool.getCanvas(3, 2);
    const large = pool.getCanvas(7, 3);
    const encoding = pool.getCanvas(2, 2);
    pool.returnCanvas(old);
    pool.returnCanvas(current);
    pool.returnCanvas(large);
    assert.equal(pool.size, 1);
    assert.equal(old.width, 0);
    assert.equal(large.width, 0);
    assert.equal(current.width, 3);
    pool.clear();
    assert.equal(current.width, 0);
    assert.equal(encoding.width, 2);
    pool.returnCanvas(encoding);
    assert.equal(encoding.width, 0);
    assert.equal(pool.size, 0);
  });
});
