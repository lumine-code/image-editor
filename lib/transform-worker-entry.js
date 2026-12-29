// Each word is one whole RGBA pixel. The channel order never depends on
// machine endianness because the words are only moved, never unpacked.
function transformPixels(source, width, height, name, degrees) {
  const turn = name === "rotateImage" ? ((degrees % 360) + 360) % 360 : 0;
  const swap = turn === 90 || turn === 270;
  // The worker owns these pixels exclusively. A flip can reuse its input.
  const result = swap ? new Uint32Array(source.length) : source;
  if (swap) {
    // The source columns become destination rows. Read eight source rows
    // together to write adjacent pixels, keeping only a strip of rows hot.
    const first = turn === 90 ? height - 1 : (width - 1) * height;
    const rowStep = turn === 90 ? height : -height;
    const step = turn === 90 ? -1 : 1;
    for (let left = 0; left < width; left += 128) {
      const right = Math.min(left + 128, width);
      let y = 0;
      for (; y + 8 <= height; y += 8) {
        let i = y * width + left;
        let j = first + left * rowStep + y * step;
        for (let x = left; x < right; x++, i++, j += rowStep) {
          result[j] = source[i];
          result[j + step] = source[i + width];
          result[j + 2 * step] = source[i + 2 * width];
          result[j + 3 * step] = source[i + 3 * width];
          result[j + 4 * step] = source[i + 4 * width];
          result[j + 5 * step] = source[i + 5 * width];
          result[j + 6 * step] = source[i + 6 * width];
          result[j + 7 * step] = source[i + 7 * width];
        }
      }
      for (; y < height; y++) {
        let i = y * width + left;
        let j = first + left * rowStep + y * step;
        for (let x = left; x < right; x++, j += rowStep) result[j] = source[i++];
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
