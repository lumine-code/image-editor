"use strict";

function drawCentered(canvas, previewCanvas, width, height) {
  const ctx = previewCanvas.getContext("2d");
  const left = Math.round((previewCanvas.width - width) / 2);
  const top = Math.round((previewCanvas.height - height) / 2);
  ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, left, top, width, height);
}

function drawFitted(canvas, previewCanvas) {
  const scale = Math.min(previewCanvas.width / canvas.width, previewCanvas.height / canvas.height);
  drawCentered(
    canvas,
    previewCanvas,
    Math.max(1, Math.round(canvas.width * scale)),
    Math.max(1, Math.round(canvas.height * scale)),
  );
}

function drawResized(sourceCanvas, previewCanvas, outputWidth, outputHeight) {
  const safeWidth = Math.max(1, outputWidth);
  const safeHeight = Math.max(1, outputHeight);
  const outputAspect = safeWidth / safeHeight;
  const previewAspect = previewCanvas.width / previewCanvas.height;
  let width;
  let height;

  if (outputAspect > previewAspect) {
    width = previewCanvas.width;
    height = Math.max(1, Math.round(width / outputAspect));
  } else {
    height = previewCanvas.height;
    width = Math.max(1, Math.round(height * outputAspect));
  }

  drawCentered(sourceCanvas, previewCanvas, width, height);
}

function scaledArea(sourceCanvas, area, image) {
  if (!area || !area.hasSelection) {
    return {
      hasSelection: false,
      left: 0,
      top: 0,
      width: sourceCanvas.width,
      height: sourceCanvas.height,
    };
  }

  const scaleX = sourceCanvas.width / image.naturalWidth;
  const scaleY = sourceCanvas.height / image.naturalHeight;
  const left = Math.max(0, Math.min(sourceCanvas.width - 1, Math.floor(area.left * scaleX)));
  const top = Math.max(0, Math.min(sourceCanvas.height - 1, Math.floor(area.top * scaleY)));

  return {
    // Carried through, because a caller may need to treat a selection's
    // neighbourhood differently from the whole image's.
    hasSelection: true,
    left,
    top,
    width: Math.max(1, Math.min(sourceCanvas.width - left, Math.round(area.width * scaleX))),
    height: Math.max(1, Math.min(sourceCanvas.height - top, Math.round(area.height * scaleY))),
  };
}

// A dialog reuses one scratch canvas. Choose the readback policy on the first
// getContext call, before any slider or selection updates.
function createPreview(document, image, maxSourceSize, readPixels, apply) {
  let working;
  let ctx;
  let output;
  return {
    sourceImage: image,
    maxSourceSize,
    resizePreview(preview) {
      drawFitted(output, preview);
    },
    renderPreview(source, preview, values, area) {
      if (area === null) {
        output = source;
        return drawFitted(output, preview);
      }
      if (!working) {
        working = document.createElement("canvas");
        ctx = readPixels
          ? working.getContext("2d", { willReadFrequently: true })
          : working.getContext("2d");
      }
      if (working.width !== source.width || working.height !== source.height) {
        working.width = source.width;
        working.height = source.height;
      }
      ctx.clearRect(0, 0, working.width, working.height);
      ctx.drawImage(source, 0, 0);
      const region = scaledArea(source, area, image);
      if (readPixels) {
        const { left, top, width, height } = region;
        const data = ctx.getImageData(left, top, width, height);
        apply(data, width, height, values);
        ctx.putImageData(data, left, top);
      } else {
        apply(ctx, region, values, source.width / image.naturalWidth);
      }
      output = working;
      drawFitted(output, preview);
    },
    getOutputInfo: () => `Output: ${image.naturalWidth} x ${image.naturalHeight} px`,
  };
}

function canvasOptions(document, image, apply, maxSourceSize = 768) {
  return createPreview(document, image, maxSourceSize, false, apply);
}

function adjustmentOptions(document, image, apply, maxSourceSize = 1024) {
  return createPreview(document, image, maxSourceSize, true, apply);
}

module.exports = { drawFitted, drawResized, canvasOptions, adjustmentOptions };
