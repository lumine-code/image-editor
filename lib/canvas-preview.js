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
function createPreview(
  document,
  image,
  apply,
  { maxSourceSize, readPixels, isNeutral, bandPixels },
) {
  let working;
  let ctx;
  let output;
  let input;
  let generation = 0;

  function resetSurface(source) {
    ctx.clearRect(0, 0, working.width, working.height);
    ctx.drawImage(source, 0, 0);
  }

  function publish(preview) {
    if (input?.reset) {
      resetSurface(input.source);
      input.reset = false;
    }
    if (input) ctx.putImageData(input.imageData, input.left, input.top);
    output = working;
    drawFitted(output, preview);
  }

  // Only pointwise filters may opt into bands. Never present a partially
  // processed image, even if a resize or another slider update interrupts it.
  function renderBands(preview, values, request) {
    const { imageData, width, height } = input;
    const rows = Math.max(1, Math.floor(bandPixels / width));
    const { scheduler } = document.defaultView;
    let y = 0;
    // Background priority leaves the next frame and incoming events ahead
    // of the remaining pixel work.
    const schedule = () => scheduler.postTask(processBand, { priority: "background" });
    function processBand() {
      if (request !== generation) return;
      const end = Math.min(height, y + rows);
      const data = imageData.data.subarray(y * width * 4, end * width * 4);
      apply({ data }, width, end - y, values);
      y = end;
      if (y < height) return schedule();
      publish(preview);
    }
    return schedule();
  }

  return {
    sourceImage: image,
    maxSourceSize,
    cleanupPreview() {
      generation++;
      input = output = null;
    },
    resizePreview(preview) {
      drawFitted(output, preview);
    },
    renderPreview(source, preview, values, area) {
      generation++;
      if (input?.source !== source) {
        input = null;
        output = source;
      }
      if (area === null || isNeutral?.(values)) {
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
        input = null;
      }
      const region = scaledArea(source, area, image);
      const { left, top, width, height } = region;
      // The panel replaces its source canvas on every image change. While
      // the same region is selected, reset just its pixels for the next value.
      if (
        input &&
        input.left === left &&
        input.top === top &&
        input.width === width &&
        input.height === height
      ) {
        input.imageData.data.set(input.original);
      } else {
        // A refit during a pending calculation must still show the last
        // complete result, including when a selection changes position.
        const reset = bandPixels && width * height > bandPixels;
        if (!reset) resetSurface(source);
        if (readPixels) {
          const reader = reset ? source.getContext("2d") : ctx;
          const imageData = reader.getImageData(left, top, width, height);
          input = {
            source,
            left,
            top,
            width,
            height,
            reset,
            imageData,
            original: imageData.data.slice(),
          };
        }
      }
      if (readPixels) {
        if (bandPixels && width * height > bandPixels) {
          drawFitted(output, preview);
          return renderBands(preview, values, generation);
        }
        apply(input.imageData, width, height, values);
      } else {
        apply(ctx, region, values, source.width / image.naturalWidth);
      }
      publish(preview);
    },
    getOutputInfo: () => `Output: ${image.naturalWidth} x ${image.naturalHeight} px`,
  };
}

function canvasOptions(document, image, apply, maxSourceSize = 768) {
  return createPreview(document, image, apply, { maxSourceSize, readPixels: false });
}

function adjustmentOptions(
  document,
  image,
  apply,
  { maxSourceSize = 1024, isNeutral, bandPixels } = {},
) {
  return createPreview(document, image, apply, {
    maxSourceSize,
    readPixels: true,
    isNeutral,
    bandPixels,
  });
}

module.exports = { drawFitted, drawResized, canvasOptions, adjustmentOptions };
