// Each word is one whole RGBA pixel. The channel order never depends on
// machine endianness because the words are only moved, never unpacked.
function transformPixels(source, width, height, name, degrees) {
  const turn = name === "rotateImage" ? ((degrees % 360) + 360) % 360 : 0;
  const swap = turn === 90 || turn === 270;
  // The worker owns these pixels exclusively. A flip can reuse its input.
  const result = swap ? new Uint32Array(source.length) : source;
  if (swap) {
    // Limit strided writes to a small tile during a transpose.
    for (let top = 0; top < height; top += 32) {
      const bottom = Math.min(top + 32, height);
      for (let left = 0; left < width; left += 32) {
        const right = Math.min(left + 32, width);
        for (let y = top; y < bottom; y++) {
          let i = y * width + left;
          if (turn === 90) {
            for (let x = left; x < right; x++) result[x * height + height - 1 - y] = source[i++];
          } else {
            for (let x = left; x < right; x++) result[(width - 1 - x) * height + y] = source[i++];
          }
        }
      }
    }
  } else if (name === "flipHorizontal") {
    for (let row = 0; row < source.length; row += width)
      source.subarray(row, row + width).reverse();
  } else if (name === "flipVertical") {
    const scratch = new Uint32Array(width);
    for (let y = 0; y < Math.floor(height / 2); y++) {
      const top = y * width;
      const bottom = source.length - top - width;
      scratch.set(source.subarray(top, top + width));
      source.copyWithin(top, bottom, bottom + width);
      source.set(scratch, bottom);
    }
  } else if (turn === 180) {
    source.reverse();
  } else if (name !== "rotateImage") {
    throw new Error("Unsupported image transform");
  }
  return { pixels: result, width: swap ? height : width, height: swap ? width : height };
}

function context(width, height) {
  return new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
}

function toBitmap({ pixels, width, height }) {
  const ctx = context(width, height);
  ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height), 0, 0);
  return ctx.canvas.transferToImageBitmap();
}

exports.transformPixels = transformPixels;
exports.connect = (scope) => {
  // Keep at most one 4K frame during a burst. After idle retirement the
  // next worker can always reconstruct the pixels from the committed blob.
  let cached;
  scope.onmessage = async ({ data: { name, args, bitmap, blob, initial, reuse } }) => {
    let output, original;
    try {
      let source = reuse ? cached : null;
      cached = null;
      if (!source) {
        bitmap ??= await createImageBitmap(blob);
        const { width, height } = bitmap;
        const ctx = context(width, height);
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        const image = ctx.getImageData(0, 0, width, height);
        source = { pixels: new Uint32Array(image.data.buffer), width, height };
        if (initial) original = ctx.canvas.transferToImageBitmap();
        ctx.canvas.width = 0;
      } else if (initial) {
        original = toBitmap(source);
      }
      const result = transformPixels(source.pixels, source.width, source.height, name, args[0]);
      output = toBitmap(result);
      if (result.pixels.byteLength <= 32 * 1024 * 1024) cached = result;
      scope.postMessage({ output, original }, original ? [output, original] : [output]);
    } catch (error) {
      output?.close();
      original?.close();
      scope.postMessage({ error: error.message });
    } finally {
      bitmap?.close();
    }
  };
  scope.postMessage("ready");
};
