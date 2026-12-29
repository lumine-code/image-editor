/**
 * Image transformation module
 * Contains rotate, flip, resize, and crop operations
 */

// Image elements can be zoomed in the view. Canvases already expose their
// bitmap dimensions as width and height.
function sourceSize(source) {
  return {
    width: source.naturalWidth ?? source.width,
    height: source.naturalHeight ?? source.height,
  };
}

function releaseCanvas(canvas, canvasPool) {
  if (canvasPool) canvasPool.returnCanvas(canvas);
  else canvas.width = 0;
}

function drawCanvas(width, height, canvasPool, draw, contextOptions) {
  let canvas;
  if (canvasPool) {
    canvas = canvasPool.getCanvas(width, height, contextOptions);
  } else {
    canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
  }
  try {
    draw(canvas.getContext("2d", contextOptions));
    return canvas;
  } catch (error) {
    releaseCanvas(canvas, canvasPool);
    throw error;
  }
}

// Chromium samples a decoded image differently from a canvas when scaling or
// rotating by arbitrary angles. Keep the original raster for these operations
// and release it as soon as the draw finishes, before encoding the output.
function drawResampled(source, width, height, canvasPool, draw) {
  const raster = source.naturalWidth == null ? source : imageToCanvas(source, canvasPool);
  try {
    return drawCanvas(width, height, canvasPool, (ctx) => {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      draw(ctx, raster);
    });
  } finally {
    if (raster !== source) releaseCanvas(raster, canvasPool);
  }
}

function rotateImage(source, degrees, canvasPool = null) {
  const { width: sw, height: sh } = sourceSize(source);
  const normalizedDegrees = ((degrees % 360) + 360) % 360;

  // Determine output dimensions
  const swapDimensions = normalizedDegrees === 90 || normalizedDegrees === 270;
  const width = swapDimensions ? sh : sw;
  const height = swapDimensions ? sw : sh;

  return drawCanvas(
    width,
    height,
    canvasPool,
    (ctx) => {
      switch (normalizedDegrees) {
        case 90:
          ctx.setTransform(0, 1, -1, 0, sh, 0);
          break;
        case 180:
          ctx.setTransform(-1, 0, 0, -1, sw, sh);
          break;
        case 270:
          ctx.setTransform(0, -1, 1, 0, 0, sw);
          break;
      }
      // Quarter turns map pixel centres exactly. Let Chromium accelerate the
      // draw, since the only consumer of this result is the image encoder.
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(source, 0, 0);
      ctx.resetTransform();
    },
    { willReadFrequently: false },
  );
}

function normalizeRotationRadians(degrees) {
  const radians = (((degrees % 180) + 180) % 180) * (Math.PI / 180);
  return radians > Math.PI / 2 ? Math.PI - radians : radians;
}

function calculateRotatedBounds(width, height, degrees) {
  const radians = (degrees * Math.PI) / 180;
  const epsilon = 1e-10;
  let cos = Math.abs(Math.cos(radians));
  let sin = Math.abs(Math.sin(radians));

  cos = cos < epsilon ? 0 : cos;
  sin = sin < epsilon ? 0 : sin;

  return {
    width: Math.max(1, Math.ceil(width * cos + height * sin - epsilon)),
    height: Math.max(1, Math.ceil(width * sin + height * cos - epsilon)),
  };
}

// Calculate the largest centered axis-aligned rectangle that contains no empty
// corners after rotating the source rectangle by an arbitrary angle.
function calculateTrimmedRotationSize(width, height, degrees) {
  const angle = normalizeRotationRadians(degrees);
  const epsilon = 1e-8;

  if (angle < epsilon) {
    return { width, height };
  }

  if (Math.abs(angle - Math.PI / 2) < epsilon) {
    return { width: height, height: width };
  }

  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const maxX = Math.min(
    cos > epsilon ? halfWidth / cos : Infinity,
    sin > epsilon ? halfHeight / sin : Infinity,
  );

  const steps = 4096;
  const heightAt = (x) => Math.min((halfWidth - x * cos) / sin, (halfHeight - x * sin) / cos);
  const areaAt = (i) => {
    const x = (maxX * i) / steps;
    return x * heightAt(x);
  };

  // Area is the minimum of two concave quadratics. Find its first peak on
  // the same discrete grid as the original scan, including ties.
  let lo = 1;
  let hi = steps;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (areaAt(mid) < areaAt(mid + 1)) lo = mid + 1;
    else hi = mid;
  }

  const bestX = (maxX * lo) / steps;
  return {
    width: Math.max(1, Math.floor(bestX * 2)),
    height: Math.max(1, Math.floor(heightAt(bestX) * 2)),
  };
}

// Free rotate image by arbitrary degrees
function freeRotateImage(source, degrees, options = {}, canvasPool = null) {
  if (typeof options === "boolean") {
    options = { expandCanvas: options };
  }

  const { expandCanvas = true, trim = false } = options;
  const { width: originalWidth, height: originalHeight } = sourceSize(source);
  const radians = (degrees * Math.PI) / 180;

  const bounds = expandCanvas
    ? calculateRotatedBounds(originalWidth, originalHeight, degrees)
    : { width: originalWidth, height: originalHeight };
  const rotated = drawResampled(source, bounds.width, bounds.height, canvasPool, (ctx, raster) => {
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    ctx.setTransform(cos, sin, -sin, cos, bounds.width / 2, bounds.height / 2);
    ctx.drawImage(raster, -originalWidth / 2, -originalHeight / 2);
    ctx.resetTransform();
  });
  if (!trim) return rotated;

  // Drawing directly into a smaller bitmap changes antialiasing at the
  // clipped edges. Crop the rotated pixels after returning the source raster.
  const output = calculateTrimmedRotationSize(originalWidth, originalHeight, degrees);
  const width = Math.min(output.width, bounds.width);
  const height = Math.min(output.height, bounds.height);
  if (width === bounds.width && height === bounds.height) return rotated;
  const x = Math.floor((bounds.width - width) / 2);
  const y = Math.floor((bounds.height - height) / 2);
  try {
    return drawCanvas(width, height, canvasPool, (ctx) => {
      ctx.drawImage(rotated, x, y, width, height, 0, 0, width, height);
    });
  } finally {
    releaseCanvas(rotated, canvasPool);
  }
}

// Flip image horizontally
function flipHorizontal(source, canvasPool = null) {
  const { width, height } = sourceSize(source);
  return drawCanvas(width, height, canvasPool, (ctx) => {
    ctx.setTransform(-1, 0, 0, 1, width, 0);
    ctx.drawImage(source, 0, 0);
    ctx.resetTransform();
  });
}

// Flip image vertically
function flipVertical(source, canvasPool = null) {
  const { width, height } = sourceSize(source);
  return drawCanvas(width, height, canvasPool, (ctx) => {
    ctx.setTransform(1, 0, 0, -1, 0, height);
    ctx.drawImage(source, 0, 0);
    ctx.resetTransform();
  });
}

// Resize image to new dimensions
function resizeImage(source, newWidth, newHeight, canvasPool = null) {
  return drawResampled(source, newWidth, newHeight, canvasPool, (ctx, raster) => {
    ctx.drawImage(raster, 0, 0, newWidth, newHeight);
  });
}

// Make an arbitrary image-space rectangle the canvas. Drawing the complete
// source at the inverse offset preserves pixels inside the rectangle and
// leaves out-of-bounds parts transparent.
function resizeCanvasToArea(source, left, top, width, height, canvasPool = null) {
  return drawCanvas(width, height, canvasPool, (ctx) => ctx.drawImage(source, -left, -top));
}

// Create canvas from image element
function imageToCanvas(imageElement, canvasPool = null) {
  const width = imageElement.naturalWidth;
  const height = imageElement.naturalHeight;
  return drawCanvas(width, height, canvasPool, (ctx) => ctx.drawImage(imageElement, 0, 0));
}

// Consume a transferred bitmap directly. A 2D redraw here would put the
// full-size copy back on the renderer before each PNG and WebP encode.
function canvasFromBitmap(bitmap) {
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("bitmaprenderer").transferFromImageBitmap(bitmap);
  return canvas;
}

// Only PNGs from this encoder are safe to reuse for pixel operations. A PNG
// restored from a session or supplied by another package can carry metadata
// or additional animation frames that are not part of the rendered pixels.
const canvasPngs = new WeakSet();

function isCanvasPng(blob) {
  return canvasPngs.has(blob);
}

function canvasToBlob(canvas, mimeType = "image/png", quality) {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        if (blob?.type === "image/png") canvasPngs.add(blob);
        resolve(blob);
      },
      mimeType,
      quality,
    );
  });
}

// Convert canvas to data URL
function canvasToDataURL(canvas, mimeType = "image/png", quality = 1.0) {
  return canvas.toDataURL(mimeType, quality);
}

module.exports = {
  rotateImage,
  freeRotateImage,
  calculateRotatedBounds,
  calculateTrimmedRotationSize,
  flipHorizontal,
  flipVertical,
  resizeImage,
  resizeCanvasToArea,
  imageToCanvas,
  canvasFromBitmap,
  canvasToBlob,
  isCanvasPng,
  canvasToDataURL,
};
