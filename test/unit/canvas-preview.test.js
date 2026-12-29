"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { canvasOptions, adjustmentOptions, drawResized } = require("../../lib/canvas-preview");

function canvas(t, width, height) {
  const context = {
    clearRect: t.mock.fn(),
    drawImage: t.mock.fn(),
    getImageData: t.mock.fn(() => ({ data: [] })),
    putImageData: t.mock.fn(),
  };
  return { width, height, context, getContext: t.mock.fn(() => context) };
}

test("canvas previews reuse one dialog surface and fit each frame without reading pixels", (t) => {
  const work = canvas(t, 0, 0);
  const document = { createElement: t.mock.fn(() => work) };
  const output = canvas(t, 100, 100);
  const apply = t.mock.fn();
  const options = canvasOptions(document, { naturalWidth: 400, naturalHeight: 200 }, apply);
  assert.equal(document.createElement.mock.callCount(), 0);
  options.renderPreview({ width: 200, height: 100 }, output, [2]);
  options.renderPreview({ width: 80, height: 40 }, output, [3]);
  assert.equal(document.createElement.mock.callCount(), 1);
  assert.equal(work.getContext.mock.callCount(), 1);
  assert.deepEqual(work.getContext.mock.calls[0].arguments, ["2d"]);
  assert.equal(work.context.getImageData.mock.callCount(), 0);
  assert.deepEqual([work.width, work.height], [80, 40]);
  assert.deepEqual(apply.mock.calls[1].arguments.slice(1), [
    { hasSelection: false, left: 0, top: 0, width: 80, height: 40 },
    [3],
    0.2,
  ]);
  assert.deepEqual(output.context.drawImage.mock.calls[1].arguments, [work, 0, 25, 100, 50]);
});

test("pixel adjustments clamp a scaled selection to the source before reading and writing", (t) => {
  const work = canvas(t, 0, 0);
  const output = canvas(t, 120, 100);
  const apply = t.mock.fn();
  const options = adjustmentOptions(
    { createElement: () => work },
    { naturalWidth: 400, naturalHeight: 200 },
    apply,
  );
  options.renderPreview({ width: 100, height: 50 }, output, [42], {
    hasSelection: true,
    left: 397,
    top: 180,
    width: 10,
    height: 48,
  });
  assert.deepEqual(work.getContext.mock.calls[0].arguments, ["2d", { willReadFrequently: true }]);
  assert.deepEqual(work.context.getImageData.mock.calls[0].arguments, [99, 45, 1, 5]);
  const pixels = work.context.getImageData.mock.calls[0].result;
  assert.deepEqual(apply.mock.calls[0].arguments, [pixels, 1, 5, [42]]);
  assert.deepEqual(work.context.putImageData.mock.calls[0].arguments, [pixels, 99, 45]);
});

for (const optionsFor of [canvasOptions, adjustmentOptions]) {
  test(`${optionsFor.name} refits existing pixels and shows the original outside the image`, (t) => {
    const work = canvas(t, 0, 0);
    const source = canvas(t, 80, 40);
    const output = canvas(t, 100, 100);
    const apply = t.mock.fn();
    const options = optionsFor(
      { createElement: () => work },
      { naturalWidth: 80, naturalHeight: 40 },
      apply,
    );
    options.renderPreview(source, output, [1], { hasSelection: false });
    output.width = 200;
    options.resizePreview(output);
    assert.deepEqual(output.context.drawImage.mock.calls.at(-1).arguments, [work, 0, 0, 200, 100]);

    options.renderPreview(source, output, [2], null);
    output.height = 200;
    options.resizePreview(output);
    assert.deepEqual(output.context.drawImage.mock.calls.at(-1).arguments, [
      source,
      0,
      50,
      200,
      100,
    ]);
    assert.equal(apply.mock.callCount(), 1);
    assert.equal(work.context.drawImage.mock.callCount(), 1);
    assert.equal(work.context.getImageData.mock.callCount(), optionsFor === canvasOptions ? 0 : 1);
  });
}

test("resize previews follow the requested aspect ratio even for narrow output", (t) => {
  const output = canvas(t, 100, 100);
  const source = canvas(t, 40, 40);
  drawResized(source, output, 300, 150);
  drawResized(source, output, 1, 2000);
  assert.deepEqual(
    output.context.drawImage.mock.calls.map((call) => call.arguments.slice(1)),
    [
      [0, 25, 100, 50],
      [50, 0, 1, 100],
    ],
  );
  assert.equal(output.context.imageSmoothingQuality, "high");
});
