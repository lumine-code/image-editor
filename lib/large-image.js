const transforms = require("./transforms");
const RasterSource = require("./raster-source");

exports.supported = (view) => {
  const image = view.refs.image;
  return (
    !view.readOnly &&
    image.naturalWidth * image.naturalHeight >= 4_000_000 &&
    typeof view.window.Worker === "function" &&
    typeof createImageBitmap === "function" &&
    typeof OffscreenCanvas === "function" &&
    typeof ImageBitmapRenderingContext === "function"
  );
};

// Keep the compact entry count, but skip a second full-frame WebP encode
// for large plots whose existing lossless PNG fits in a small budget.
function shareHistoryPng(blob, width, height) {
  return (
    width * height >= 16_000_000 &&
    blob.size <= 1024 * 1024 &&
    (transforms.isCanvasPng(blob) || RasterSource.canRestoreOriginal(blob))
  );
}
exports.shareHistoryPng = shareHistoryPng;

exports.historyPng = (view, width, height) => {
  const blob = view.displayedBlob() ?? view.sources.currentFile();
  if (!blob) return null;
  if (width * height <= view.historyManager.largeImagePixels && transforms.isCanvasPng(blob))
    return blob;
  return shareHistoryPng(blob, width, height) ? blob : null;
};

function workerInput(view) {
  const url = view.sources.current;
  // Never reopen the path. A watcher, navigation or a preview can make the
  // current file different from the accepted pixels in this pane.
  const blob = view.displayedBlob() ?? view.sources.currentFile();
  if (blob) return blob;
  if (
    url?.length <= 2 * 1024 * 1024 &&
    url.startsWith("data:image/png;base64,") &&
    view.refs.image.src === url
  )
    return require("./snapshot").decodeDataUrl(url);
  return null;
}

exports.transform = async (view, name, args, operation, area) => {
  const { signal } = operation;
  const edit = view.prepareCanvasEdit(true, null);
  const { document, viewport } = edit;
  const blob = workerInput(view);
  const image = view.refs.image;
  const initial = document.historyManager.needsInitialSave && !edit.initial;
  const capture = blob ? null : () => createImageBitmap(image);
  const request = { name, args, capture, blob, initial };
  if (area && (area.width !== image.naturalWidth || area.height !== image.naturalHeight))
    request.area = area;
  const result = await document.transform(request, signal);
  try {
    signal.throwIfAborted();
    if (initial) {
      const baseline = transforms.canvasFromBitmap(result.original);
      edit.initial = view.encodeHistoryFrame(baseline, viewport, document.historyManager, () => {
        baseline.width = 0;
      });
    }
    const canvas = transforms.canvasFromBitmap(result.output);
    edit.transformed = true;
    return view.applyCanvas(canvas, {
      edit,
      operation,
      clearSelection: name !== "filter",
      releaseCanvas: () => {
        canvas.width = 0;
      },
    });
  } finally {
    result.output.close();
    result.original?.close();
  }
};
