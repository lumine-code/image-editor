// Full-size decoding avoids a second decode during zoom. On a cold 8K
// open, uploading the decoded image can still take several more frames.
const MIN_PIXELS = 16_000_000;

exports.canWaitForPaint = (container, pixels) => {
  const document = container.ownerDocument;
  return (
    pixels >= MIN_PIXELS &&
    document.visibilityState === "visible" &&
    document.defaultView?.PerformanceObserver?.supportedEntryTypes?.includes("element") &&
    container.checkVisibility({ visibilityProperty: true }) &&
    container.offsetWidth > 0 &&
    container.offsetHeight > 0
  );
};

// An image load event only promises the encoded bytes. Keep commands behind
// the first painted pixels. A tab can be covered, detached or moved to
// another window before the observer reports a paint.
exports.waitForPaint = async (image, signal) => {
  signal.throwIfAborted();
  const document = image.ownerDocument;
  const { PerformanceObserver, ResizeObserver } = document.defaultView;
  const { promise, resolve } = Promise.withResolvers();
  const observer = new PerformanceObserver((list) => {
    if (list.getEntries().some((entry) => entry.element === image)) resolve(true);
  });
  const fallback = () => resolve(false);
  const size = new ResizeObserver(([entry]) => {
    if (image.ownerDocument !== document || !entry.contentRect.width || !entry.contentRect.height)
      fallback();
  });
  const tagged = image.hasAttribute("elementtiming");
  if (!tagged) image.setAttribute("elementtiming", "image-editor");
  // A clipped image may retain its size without generating an element entry.
  const timeout = setTimeout(fallback, 1000);
  let painted;
  try {
    signal.addEventListener("abort", fallback, { once: true });
    image.addEventListener("error", fallback, { once: true });
    document.addEventListener("visibilitychange", fallback, { once: true });
    size.observe(image);
    observer.observe({ type: "element" });
    painted = await promise;
  } finally {
    clearTimeout(timeout);
    size.disconnect();
    observer.disconnect();
    signal.removeEventListener("abort", fallback);
    image.removeEventListener("error", fallback);
    document.removeEventListener("visibilitychange", fallback);
    if (!tagged && image.getAttribute("elementtiming") === "image-editor")
      image.removeAttribute("elementtiming");
  }
  signal.throwIfAborted();
  if (!painted || !image.complete || !image.naturalWidth) await image.decode();
};
