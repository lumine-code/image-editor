const $ = require("@lumine-code/etch").dom;
const OperationIndicator = require("./operation-indicator");

function imageControlButton(ref, label, icon, action) {
  const { attributes, d } = lumine.icons.getData(icon, { set: "svg" });
  return $.button(
    {
      className:
        "btn native-key-bindings breadcrumbs-button" +
        (action === "zoom-out" || action === "undo" ? " breadcrumbs-divider" : ""),
      type: "button",
      ref,
      attributes: { "aria-label": label, "data-action": action },
    },
    $.svg({ className: "breadcrumbs-control-icon", attributes }, $.path({ d })),
  );
}

module.exports = function render() {
  return $.div(
    { className: "image-editor", tabIndex: -1 },
    $.div(
      { className: "image-controls", ref: "imageControls" },
      $.span({ className: "image-controls-spacer" }),
      $.div(
        {
          className: "image-controls-group btn-group breadcrumbs-control-row",
          ref: "imageControlsGroup",
          attributes: { role: "group", "aria-label": "Image controls" },
        },
        imageControlButton("firstImageButton", "First image", "first", "first-image"),
        imageControlButton("prevImageButton", "Previous image", "previous", "previous-image"),
        imageControlButton("undoButton", "Undo", "undo", "undo"),
        imageControlButton("zoomOutButton", "Zoom out", "minus", "zoom-out"),
        $.label(
          {
            className: "btn image-position-field breadcrumbs-field breadcrumbs-counter",
            ref: "imagePosition",
          },
          $.input({
            className: "image-position-input native-key-bindings",
            ref: "imagePositionInput",
            type: "number",
            min: "1",
            step: "1",
            inputMode: "numeric",
            attributes: { "aria-label": "Image number" },
            disabled: true,
          }),
          $.span(
            { className: "image-position-count breadcrumbs-total", ref: "imagePositionCount" },
            "/ –",
          ),
        ),
        $.label(
          {
            className: "btn zoom-to-fit-button breadcrumbs-field breadcrumbs-zoom",
            ref: "zoomToFitButton",
          },
          $.input({
            className: "image-zoom-input native-key-bindings",
            ref: "zoomInput",
            type: "text",
          }),
        ),
        imageControlButton("zoomInButton", "Zoom in", "plus", "zoom-in"),
        imageControlButton("redoButton", "Redo", "redo", "redo"),
        imageControlButton("nextImageButton", "Next image", "next", "next-image"),
        imageControlButton("lastImageButton", "Last image", "last", "last-image"),
      ),
      OperationIndicator.render($),
    ),
    $.div(
      { className: "image-container", ref: "imageContainer" },
      $.img({ ref: "image", crossOrigin: "anonymous" }),
      $.div(
        { className: "image-frame", attributes: { "aria-hidden": "true" } },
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
