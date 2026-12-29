/**
 * Image filters and adjustments module
 * Contains blur, sharpen, color adjustments, and effects
 */

/**
 * Sharpen a band of rows, reading from `source` and writing into `pixels`.
 *
 * The kernel is [0,-s,0, -s,1+4s,-s, 0,-s,0]. Four of its nine taps are zero
 * and contribute exactly nothing to a finite sum, so leaving them out is not
 * an approximation: the result is bit for bit what the full convolution gives.
 *
 * Reading from a snapshot rather than in place is what lets any band be
 * computed independently of any other.
 */
function applySharpenKernelRows(pixels, source, width, height, strength, y0, y1) {
  const centre = 1 + 4 * strength;
  const from = Math.max(1, y0);
  const to = Math.min(height - 1, y1);

  for (let y = from; y < to; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = (row + x) * 4;
      const up = i - width * 4;
      const down = i + width * 4;
      for (let c = 0; c < 3; c++) {
        const sum =
          source[i + c] * centre -
          strength * (source[up + c] + source[down + c] + source[i - 4 + c] + source[i + 4 + c]);
        pixels[i + c] = Math.min(255, Math.max(0, sum));
      }
    }
  }
}

// Sharpen kernel convolution
function applySharpenKernel(imageData, width, height, strength) {
  if (strength === 0 || width < 3 || height < 3) return;
  const pixels = imageData.data;
  const stride = width * 4;
  const bandRows = Math.min(32, height - 2);
  // The kernel needs one neighbour on either side of the rows it writes.
  // Keep the overlap from the original pixels across successive bands.
  const source = new Uint8ClampedArray((bandRows + 2) * stride);
  for (let top = 0; top < height - 2; top += bandRows) {
    const rows = Math.min(bandRows + 2, height - top);
    const band = pixels.subarray(top * stride, (top + rows) * stride);
    if (top === 0) {
      source.set(band);
    } else {
      source.copyWithin(0, bandRows * stride);
      source.set(band.subarray(2 * stride), 2 * stride);
    }
    applySharpenKernelRows(band, source, width, rows, strength, 1, rows - 1);
  }
}

// Apply partial grayscale to image data
function applyGrayscaleAmount(imageData, amount) {
  const data = imageData.data;
  const factor = Math.min(100, Math.max(0, amount)) / 100;
  if (factor === 0) return;

  for (let i = 0; i < data.length; i += 4) {
    const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    data[i] = data[i] + (gray - data[i]) * factor;
    data[i + 1] = data[i + 1] + (gray - data[i + 1]) * factor;
    data[i + 2] = data[i + 2] + (gray - data[i + 2]) * factor;
  }
}

// Invert colors in image data
function invertColors(imageData) {
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255 - data[i]; // Red
    data[i + 1] = 255 - data[i + 1]; // Green
    data[i + 2] = 255 - data[i + 2]; // Blue
    // Alpha channel (i + 3) remains unchanged
  }
}

// Apply sepia tone to image data
function applySepia(imageData) {
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];

    data[i] = Math.min(255, r * 0.393 + g * 0.769 + b * 0.189);
    data[i + 1] = Math.min(255, r * 0.349 + g * 0.686 + b * 0.168);
    data[i + 2] = Math.min(255, r * 0.272 + g * 0.534 + b * 0.131);
  }
}

// Apply brightness and contrast to image data
function applyBrightnessContrast(imageData, brightness, contrast) {
  if (brightness === 0 && contrast === 0) return;
  const data = imageData.data;
  const brightnessAdjust = brightness * 2.55; // Convert -100 to 100 range to -255 to 255
  const contrastFactor = (259 * (contrast + 255)) / (255 * (259 - contrast));

  // Depends only on the channel's own value, so 256 entries cover every input.
  const table = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    table[v] = Math.min(255, Math.max(0, contrastFactor * (v - 128) + 128 + brightnessAdjust));
  }

  for (let i = 0; i < data.length; i += 4) {
    data[i] = table[data[i]];
    data[i + 1] = table[data[i + 1]];
    data[i + 2] = table[data[i + 2]];
  }
}

// Apply saturation adjustment to image data
function applySaturation(imageData, saturation) {
  if (saturation === 0) return;
  const data = imageData.data;
  const saturationFactor = (saturation + 100) / 100;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];

    const gray = 0.299 * r + 0.587 * g + 0.114 * b;

    data[i] = Math.min(255, Math.max(0, gray + saturationFactor * (r - gray)));
    data[i + 1] = Math.min(255, Math.max(0, gray + saturationFactor * (g - gray)));
    data[i + 2] = Math.min(255, Math.max(0, gray + saturationFactor * (b - gray)));
  }
}

function hueToChannel(p, q, t) {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

// Apply hue shift to image data
function applyHueShift(imageData, hueShift) {
  if (hueShift === 0 || hueShift === 360) return;
  const data = imageData.data;
  const rotation = hueShift / 360;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] / 255;
    const g = data[i + 1] / 255;
    const b = data[i + 2] / 255;

    // RGB to HSL
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max === min) continue;
    const l = (max + min) / 2;
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    switch (max) {
      case r:
        h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
        break;
      case g:
        h = ((b - r) / d + 2) / 6;
        break;
      case b:
        h = ((r - g) / d + 4) / 6;
        break;
    }

    // Shift hue
    h = (h + rotation) % 1;
    if (h < 0) h += 1;

    // HSL to RGB
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    data[i] = Math.round(hueToChannel(p, q, h + 1 / 3) * 255);
    data[i + 1] = Math.round(hueToChannel(p, q, h) * 255);
    data[i + 2] = Math.round(hueToChannel(p, q, h - 1 / 3) * 255);
  }
}

// Apply posterize effect to image data
function applyPosterize(imageData, levels) {
  const data = imageData.data;
  const step = 255 / (levels - 1);

  // 256 entries computed once rather than per channel per pixel. Storing the
  // value into the table rounds it exactly the way storing it into the pixel
  // buffer would, so the output is unchanged.
  const table = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) table[v] = Math.round(Math.round(v / step) * step);

  for (let i = 0; i < data.length; i += 4) {
    data[i] = table[data[i]];
    data[i + 1] = table[data[i + 1]];
    data[i + 2] = table[data[i + 2]];
  }
}

function levelTable(min, max) {
  const table = new Uint8ClampedArray(256);
  const range = max - min;
  for (let v = min; v <= max; v++) table[v] = range === 0 ? v : ((v - min) * 255) / range;
  return table;
}

// Auto adjust colors (auto levels)
function autoAdjustColors(imageData) {
  const data = imageData.data;

  // Calculate min and max values for each color channel
  let minR = 255,
    maxR = 0;
  let minG = 255,
    maxG = 0;
  let minB = 255,
    maxB = 0;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];

    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (g < minG) minG = g;
    if (g > maxG) maxG = g;
    if (b < minB) minB = b;
    if (b > maxB) maxB = b;

    // Once all three ranges are full, later pixels cannot change the result.
    if (minR === 0 && maxR === 255 && minG === 0 && maxG === 255 && minB === 0 && maxB === 255)
      return;
  }

  if (minR === maxR && minG === maxG && minB === maxB) return;
  const red = levelTable(minR, maxR);
  const green = levelTable(minG, maxG);
  const blue = levelTable(minB, maxB);

  for (let i = 0; i < data.length; i += 4) {
    data[i] = red[data[i]];
    data[i + 1] = green[data[i + 1]];
    data[i + 2] = blue[data[i + 2]];
  }
}

module.exports = {
  applySharpenKernel,
  applySharpenKernelRows,
  applyGrayscaleAmount,
  invertColors,
  applySepia,
  applyBrightnessContrast,
  applySaturation,
  applyHueShift,
  applyPosterize,
  autoAdjustColors,
};
