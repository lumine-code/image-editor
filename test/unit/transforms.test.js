const { test } = require("node:test");
const assert = require("node:assert/strict");
const { calculateTrimmedRotationSize } = require("../../lib/transforms");

test("rotation trimming preserves the original 4096-step crop dimensions", () => {
  // The horizontal sampling grid can make portrait and landscape crops
  // differ by a pixel even when transposing the input.
  for (const [w, h, angle, width, height] of [
    [4096, 3072, 17, 3641, 2099],
    [3072, 4096, 17, 2098, 3641],
    [4096, 3072, 0.3, 4080, 3050],
    [800, 600, -31.25, 578, 350],
    [9999, 3, 33, 2, 1],
    [320, 11, 45, 7, 7],
    [11, 30, -90, 30, 11],
    [11, 30, 180, 11, 30],
  ]) {
    assert.deepEqual(calculateTrimmedRotationSize(w, h, angle), { width, height });
  }
});
