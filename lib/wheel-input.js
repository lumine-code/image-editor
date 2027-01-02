const { ZoomMotion } = require("lumine");

module.exports = function bindWheel(view) {
  view.lastWheelTime = 0;
  let delay = lumine.config.get("image-editor.wheelNavigationDelay") || 150;
  view.disposables.add(
    lumine.config.onDidChange("image-editor.wheelNavigationDelay", ({ newValue }) => {
      delay = newValue || 150;
    }),
  );
  const wheelContainerHandler = (event) => {
    if (event.defaultPrevented || !Number.isFinite(event.deltaY) || event.deltaY === 0) return;
    const mouseScrollMode = lumine.config.get("image-editor.switchZoomAndNavigation");
    const isZoomAction = mouseScrollMode ? event.ctrlKey : !event.ctrlKey;
    if (isZoomAction && !view.loaded) return;

    event.preventDefault();
    event.stopPropagation();

    if (isZoomAction) {
      const zoom = view.zoom * ZoomMotion.factor(event.deltaY, event.deltaMode);
      view.zoomToMousePosition(zoom, event, { smooth: true });
    } else {
      const now = Date.now();
      if (view.lastWheelTime && now - view.lastWheelTime < delay) {
        return;
      }
      view.lastWheelTime = now;
      if (event.deltaY > 0) {
        view.nextImage();
      } else {
        view.previousImage();
      }
    }
  };
  view.refs.imageContainer.addEventListener("wheel", wheelContainerHandler, {
    passive: false,
    signal: view.lifetime.signal,
  });
};
