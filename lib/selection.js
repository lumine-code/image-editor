/**
 * Selection utilities module
 * Contains selection area calculations, auto-select, and clipboard operations
 */

// Get the complete selection rectangle, including any part beyond the image.
function getSelectionBounds(selectionStart, selectionEnd) {
  const left = Math.round(Math.min(selectionStart.x, selectionEnd.x));
  const top = Math.round(Math.min(selectionStart.y, selectionEnd.y));
  const width = Math.round(Math.abs(selectionEnd.x - selectionStart.x));
  const height = Math.round(Math.abs(selectionEnd.y - selectionStart.y));

  if (width === 0 || height === 0) return null;

  return { left, top, width, height };
}

// Get the part of the selection that intersects the image.
function getSelectionArea(
  selectionStart,
  selectionEnd,
  imageWidth,
  imageHeight,
  hasVisibleSelection,
) {
  if (hasVisibleSelection) {
    const bounds = getSelectionBounds(selectionStart, selectionEnd);
    if (!bounds) return null;

    const left = Math.max(0, bounds.left);
    const top = Math.max(0, bounds.top);
    const right = Math.min(imageWidth, bounds.left + bounds.width);
    const bottom = Math.min(imageHeight, bounds.top + bounds.height);

    if (right <= left || bottom <= top) return null;

    return {
      hasSelection: true,
      left,
      top,
      width: right - left,
      height: bottom - top,
    };
  } else {
    return {
      hasSelection: false,
      left: 0,
      top: 0,
      width: imageWidth,
      height: imageHeight,
    };
  }
}

// Read at most one band of RGBA pixels at a time. Drawing each band at 1:1
// avoids allocating a second full-size bitmap just to find the margins.
function autoSelectContent(image, tolerance = 30, borderPercent = 0, isCurrent = () => true) {
  const { naturalWidth: width, naturalHeight: height, ownerDocument } = image;
  if (!width || !height) return { success: false, reason: "no-content" };
  const canvas = ownerDocument.createElement("canvas");
  const rows = Math.max(1, Math.floor(262_144 / width));
  canvas.width = width;
  canvas.height = Math.min(rows, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.globalCompositeOperation = "copy";
  const read = (y, count) => {
    ctx.drawImage(image, 0, y, width, count, 0, 0, width, count);
    return ctx.getImageData(0, 0, width, count).data;
  };

  const first = read(0, 1);
  const last = height === 1 ? first : read(height - 1, 1);
  const end = (width - 1) * 4;
  const average = (c) => Math.round((first[c] + first[end + c] + last[c] + last[end + c]) / 4);
  const r = average(0);
  const g = average(1);
  const b = average(2);
  const a = average(3);
  const limit = tolerance * 4;
  const background = (data, i) =>
    Math.abs(data[i] - r) +
      Math.abs(data[i + 1] - g) +
      Math.abs(data[i + 2] - b) +
      Math.abs(data[i + 3] - a) <=
    limit;

  let top = height;
  let bottom = -1;
  let left = width;
  let right = -1;
  function scan(data, y, count) {
    for (let row = 0; row < count; row++, y++) {
      const offset = row * width * 4;
      // Inside the vertical bounds, only the margins can enlarge the box.
      const inside = top <= y && y <= bottom;
      const stop = inside ? left : width;
      let x = 0;
      while (x < stop && background(data, offset + x * 4)) x++;
      if (x === width) continue;
      if (x < stop) {
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
      x = width - 1;
      while (x > right && background(data, offset + x * 4)) x--;
      right = x;
    }
  }

  scan(first, 0, 1);
  if (height > 1) scan(last, height - 1, 1);
  // Preserve immediate command results on small images. On larger images
  // yield after the edges and between bands. Use the package window's task
  // queue, which survives a move out of a detached presentation window.
  let y = 1;
  function remaining() {
    return (
      y < height - 1 && !(left === 0 && right === width - 1 && y >= top && bottom === height - 1)
    );
  }
  function nextBand() {
    const count = Math.min(rows, height - 1 - y);
    scan(read(y, count), y, count);
    y += count;
  }
  function finish() {
    canvas.width = 0;
    return contentSelection(left, top, right, bottom, width, height, borderPercent);
  }
  async function scanLargeImage() {
    while (remaining()) {
      await globalThis.scheduler.yield();
      if (!isCurrent()) {
        canvas.width = 0;
        return null;
      }
      const deadline = performance.now() + 4;
      do {
        nextBand();
      } while (remaining() && performance.now() < deadline);
    }
    return finish();
  }
  if (width * height >= 1_000_000) return scanLargeImage();
  while (remaining()) nextBand();
  return finish();
}

function contentSelection(left, top, right, bottom, width, height, borderPercent) {
  if (left > right || top > bottom) return { success: false, reason: "no-content" };
  if (left === 0 && right === width - 1 && top === 0 && bottom === height - 1) {
    return { success: false, reason: "entire-image" };
  }

  if (borderPercent > 0) {
    const border = Math.round((Math.max(right - left + 1, bottom - top + 1) * borderPercent) / 100);
    left = Math.max(0, left - border);
    right = Math.min(width - 1, right + border);
    top = Math.max(0, top - border);
    bottom = Math.min(height - 1, bottom + border);
  }

  return {
    success: true,
    start: { x: left, y: top },
    end: { x: right + 1, y: bottom + 1 },
    width: right - left + 1,
    height: bottom - top + 1,
  };
}

// Get visible area in image coordinates
function getVisibleArea(
  containerWidth,
  containerHeight,
  translateX,
  translateY,
  zoom,
  imageWidth,
  imageHeight,
) {
  // Convert viewport bounds to image space
  let imgLeft = (0 - translateX) / zoom;
  let imgTop = (0 - translateY) / zoom;
  let imgRight = (containerWidth - translateX) / zoom;
  let imgBottom = (containerHeight - translateY) / zoom;

  // Clamp to image boundaries
  imgLeft = Math.max(0, Math.min(imgLeft, imageWidth));
  imgTop = Math.max(0, Math.min(imgTop, imageHeight));
  imgRight = Math.max(0, Math.min(imgRight, imageWidth));
  imgBottom = Math.max(0, Math.min(imgBottom, imageHeight));

  // Check if there's any visible area
  if (imgLeft >= imgRight || imgTop >= imgBottom) {
    return null;
  }

  return {
    start: { x: imgLeft, y: imgTop },
    end: { x: imgRight, y: imgBottom },
    width: Math.round(imgRight - imgLeft),
    height: Math.round(imgBottom - imgTop),
  };
}

// Copy selection to clipboard
async function copyToClipboard(imageElement, left, top, width, height, operation, displayedPng) {
  if (width === 0 || height === 0) throw new Error("Selection has no area");

  const entireImage =
    left === 0 &&
    top === 0 &&
    width === imageElement.naturalWidth &&
    height === imageElement.naturalHeight;
  let blob = entireImage && displayedPng;
  if (!blob) {
    const canvas = imageElement.ownerDocument.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    try {
      canvas
        .getContext("2d")
        .drawImage(imageElement, left, top, width, height, 0, 0, width, height);
      blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    } finally {
      canvas.width = 0;
    }
  }
  operation.signal.throwIfAborted();
  if (!blob) throw new Error("Could not encode the selection");
  const buffer = Buffer.from(await blob.arrayBuffer());
  operation.commit();
  return lumine.clipboard.writeImage(buffer);
}

// Convert viewport coordinates to image coordinates
function viewportToImage(viewportX, viewportY, translateX, translateY, zoom) {
  return {
    x: (viewportX - translateX) / zoom,
    y: (viewportY - translateY) / zoom,
  };
}

// Convert image coordinates to viewport coordinates
function imageToViewport(imgX, imgY, translateX, translateY, zoom) {
  return {
    x: imgX * zoom + translateX,
    y: imgY * zoom + translateY,
  };
}

// Update selection box style from image coordinates
function updateSelectionBoxStyle(
  selectionBox,
  selectionStart,
  selectionEnd,
  translateX,
  translateY,
  zoom,
) {
  const leftImg = Math.min(selectionStart.x, selectionEnd.x);
  const topImg = Math.min(selectionStart.y, selectionEnd.y);
  const widthImg = Math.abs(selectionEnd.x - selectionStart.x);
  const heightImg = Math.abs(selectionEnd.y - selectionStart.y);

  // Transform to viewport coordinates
  const left = leftImg * zoom + translateX;
  const top = topImg * zoom + translateY;
  const width = widthImg * zoom;
  const height = heightImg * zoom;

  selectionBox.style.left = left + "px";
  selectionBox.style.top = top + "px";
  selectionBox.style.width = width + "px";
  selectionBox.style.height = height + "px";
}

module.exports = {
  getSelectionBounds,
  getSelectionArea,
  autoSelectContent,
  getVisibleArea,
  copyToClipboard,
  viewportToImage,
  imageToViewport,
  updateSelectionBoxStyle,
};
