const $ = require("@lumine-code/etch").dom;
const OperationIndicator = require("./operation-indicator");
const imageControlButton = (ref, label, glyph) =>
  $.button({ className: "btn", type: "button", ref, "aria-label": label }, glyph);

module.exports = function render() {
  return $.div(
    { className: "image-editor", tabIndex: -1 },
    $.div(
      { className: "image-controls", ref: "imageControls" },
      $.span({ className: "image-controls-spacer" }),
      $.div(
        { className: "image-controls-group btn-group" },
        imageControlButton("firstImageButton", "First image", "<<"),
        imageControlButton("prevImageButton", "Previous image", "<"),
        imageControlButton("undoButton", "Undo", "↶"),
        imageControlButton("zoomOutButton", "Zoom out", "-"),
        $.label(
          { className: "btn image-position-field", ref: "imagePosition" },
          $.input({
            className: "image-position-input native-key-bindings",
            ref: "imagePositionInput",
            type: "number",
            min: "1",
            step: "1",
            inputmode: "numeric",
            "aria-label": "Image number",
            disabled: true,
          }),
          $.span({ className: "image-position-count", ref: "imagePositionCount" }, "/ –"),
        ),
        $.label(
          { className: "btn zoom-to-fit-button", ref: "zoomToFitButton" },
          $.input({
            className: "image-zoom-input native-key-bindings",
            ref: "zoomInput",
            type: "text",
          }),
        ),
        imageControlButton("zoomInButton", "Zoom in", "+"),
        imageControlButton("redoButton", "Redo", "↷"),
        imageControlButton("nextImageButton", "Next image", ">"),
        imageControlButton("lastImageButton", "Last image", ">>"),
      ),
      OperationIndicator.render($),
    ),
    $.div(
      { className: "image-container", ref: "imageContainer" },
      $.img({ ref: "image", crossOrigin: "anonymous" }),
      $.div(
        { className: "image-frame", "aria-hidden": "true" },
        ...["Top", "Bottom", "Left", "Right"].map((side) =>
          $.div({ className: "image-frame-edge", ref: `frame${side}` }),
        ),
      ),
      $.div({ className: "boundary-overlay", ref: "boundaryOverlay" }),
      $.div(
        { className: "selection-box", ref: "selectionBox" },
        $.div({ className: "selection-edge edge-n", ref: "edgeN" }),
        $.div({ className: "selection-edge edge-e", ref: "edgeE" }),
        $.div({ className: "selection-edge edge-s", ref: "edgeS" }),
        $.div({ className: "selection-edge edge-w", ref: "edgeW" }),
        $.div({ className: "selection-handle nw", ref: "handleNW" }),
        $.div({ className: "selection-handle ne", ref: "handleNE" }),
        $.div({ className: "selection-handle se", ref: "handleSE" }),
        $.div({ className: "selection-handle sw", ref: "handleSW" }),
      ),
    ),
  );
};
