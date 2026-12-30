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

function copyRegion(frame, area, region, write) {
  const { pixels, width: stride } = frame;
  const { left, top, width, height } = area;
  for (let y = 0; y < height; y++) {
    const offset = (top + y) * stride + left;
    const row = y * width;
    if (write) pixels.set(region.subarray(row, row + width), offset);
    else region.set(pixels.subarray(offset, offset + width), row);
  }
}

function filterPixels(frame, [name, ...args], area) {
  const filters = require("./filters");
  if (!Object.hasOwn(filters, name) || name === "applySharpenKernelRows")
    throw new Error(`Unknown image filter: ${name}`);
  const { width, height } = area ?? frame;
  let pixels = frame.pixels;
  // Pointwise filters can write directly into the cached frame, even for
  // a narrow column. Kernels and auto levels need the whole rectangle.
  const packed = area && width !== frame.width;
  if (packed && name !== "applySharpenKernel" && name !== "autoAdjustColors") {
    const data = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    for (let y = area.top; y < area.top + height; y++) {
      const start = (y * frame.width + area.left) * 4;
      filters[name]({ data: data.subarray(start, start + width * 4), width, height: 1 }, ...args);
    }
    return;
  }
  if (packed) {
    pixels = new Uint32Array(width * height);
    copyRegion(frame, area, pixels, false);
  } else if (area) {
    const start = area.top * width;
    pixels = pixels.subarray(start, start + width * height);
  }
  const data = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  filters[name]({ data, width, height }, ...args);
  if (packed) copyRegion(frame, area, pixels, true);
}

function toBitmap(frame, cacheFilter = false, area) {
  const { pixels, width, height } = frame;
  const ctx = context(width, height);
  const data = new Uint8ClampedArray(pixels.buffer);
  ctx.putImageData(new ImageData(data, width, height), 0, 0);
  // Canvas premultiplies RGB by alpha. Raw filter output at a translucent
  // pixel can differ from what the next edit would read from the PNG.
  if (cacheFilter) {
    // All pixel filters preserve alpha. Scan once per input, even during
    // a long sequence of edits on a large opaque image.
    if (!area && frame.opaque === undefined) {
      frame.opaque = true;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] === 255) continue;
        frame.opaque = false;
        break;
      }
    }
    if (!frame.opaque) {
      if (area) {
        const image = ctx.getImageData(area.left, area.top, area.width, area.height);
        copyRegion(frame, area, new Uint32Array(image.data.buffer), true);
      } else {
        frame.pixels = new Uint32Array(ctx.getImageData(0, 0, width, height).data.buffer);
      }
    }
  }
  return ctx.canvas.transferToImageBitmap();
}

exports.transformPixels = transformPixels;
exports.filterPixels = filterPixels;
exports.connect = (scope) => {
  let cached;
  scope.onmessage = async ({
    data: { name, args, area, bitmap, blob, initial, reuse, cacheLimit },
  }) => {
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
      const filtered = name === "filter";
      if (filtered) filterPixels(source, args, area);
      const result = filtered
        ? source
        : transformPixels(source.pixels, source.width, source.height, name, args[0]);
      const cacheable = result.pixels.byteLength <= cacheLimit;
      output = toBitmap(result, filtered && cacheable, area);
      if (cacheable) cached = result;
      const cachedBytes = cached?.pixels.byteLength ?? 0;
      scope.postMessage(
        { output, original, cachedBytes },
        original ? [output, original] : [output],
      );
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
