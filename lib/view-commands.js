module.exports = function registerCommands(view) {
  view.disposables.add(
    lumine.commands.add(
      view.element,
      require("./command-availability")(view, {
        "image-editor:reload": {
          description: "Read the image from disk again, discarding edits.",
          didDispatch: () => view.updateImageURI({ force: true }),
        },
        "image-editor:zoom-in": () => view.zoomIn(),
        "image-editor:zoom-out": () => view.zoomOut(),
        "image-editor:zoom-100": {
          isAvailable: () => view.canSetZoomPreset({ scale: 1 }),
          didDispatch: () => view.resetZoom(),
        },
        "image-editor:automatic-zoom": {
          description: "Fit the image automatically, respecting the auto zoom limit.",
          isAvailable: () => view.canSetZoomPreset({ mode: "auto" }),
          didDispatch: () => view.setZoomPreset({ mode: "auto" }),
        },
        "image-editor:zoom-to-selection": {
          description: "Zoom until the selected area fills the view.",
          didDispatch: () => view.zoomToSelection(),
        },
        "image-editor:center": {
          description: "Put the image back in the middle of the view.",
          didDispatch: () => view.centerImage(),
        },
        "image-editor:list": {
          description: "Search image filenames in this folder and open one.",
          didDispatch: () => view.showFileList(),
        },
        "image-editor:next-image": {
          description: "Open the next image in this folder.",
          didDispatch: () => view.nextImage(),
        },
        "image-editor:previous-image": {
          description: "Open the previous image in this folder.",
          didDispatch: () => view.previousImage(),
        },
        "image-editor:first-image": {
          description: "Open the first image in this folder.",
          didDispatch: () => view.firstImage(),
        },
        "image-editor:last-image": {
          description: "Open the last image in this folder.",
          didDispatch: () => view.lastImage(),
        },
        "core:cancel": () => view.hideSelection(),
        "core:move-up": () => view.scrollUp(),
        "core:move-down": () => view.scrollDown(),
        "core:move-left": () => view.scrollLeft(),
        "core:move-right": () => view.scrollRight(),
        "core:page-up": () => view.pageUp(),
        "core:page-down": () => view.pageDown(),
        "core:move-to-top": () => view.scrollToTop(),
        "core:move-to-bottom": () => view.scrollToBottom(),
        "image-editor:crop-to-selection": {
          description: "Throw away everything outside the selection.",
          didDispatch: () => view.cropToSelection(),
        },
        "image-editor:resize-canvas-to-selection": {
          description: "Make the selection the canvas, adding transparent space where needed.",
          didDispatch: () => view.resizeCanvasToSelection(),
        },
        "image-editor:blur-light": {
          description: "Blur the image a little.",
          didDispatch: () => view.blurImage(6),
        },
        "image-editor:blur-medium": {
          description: "Blur the image moderately.",
          didDispatch: () => view.blurImage(12),
        },
        "image-editor:blur-strong": {
          description: "Blur the image heavily.",
          didDispatch: () => view.blurImage(20),
        },
        "image-editor:blur": {
          description: "Blur the image by an amount you choose.",
          didDispatch: () => view.runImageOperation("Blur", () => view.showBlurDialog()),
        },
        "image-editor:auto-rotate": {
          description: "Turn the image so its text reads upright.",
          didDispatch: () => view.autoRotate(),
        },
        "image-editor:rotate-90-cw": {
          description: "Turn the image a quarter turn clockwise.",
          didDispatch: () => view.rotate(90),
        },
        "image-editor:rotate-90-ccw": {
          description: "Turn the image a quarter turn anticlockwise.",
          didDispatch: () => view.rotate(-90),
        },
        "image-editor:rotate-180": {
          description: "Turn the image upside down.",
          didDispatch: () => view.rotate(180),
        },
        "image-editor:rotate-free": {
          description: "Turn the image by an angle you type.",
          didDispatch: () =>
            view.runImageOperation("Rotate Image", () => view.showRotateAngleDialog()),
        },
        "image-editor:flip-horizontal": {
          description: "Mirror the image left to right.",
          didDispatch: () => view.flipHorizontal(),
        },
        "image-editor:flip-vertical": {
          description: "Mirror the image top to bottom.",
          didDispatch: () => view.flipVertical(),
        },
        "image-editor:resize": {
          description: "Scale the image to a size you type.",
          didDispatch: () => view.runImageOperation("Resize Image", () => view.showResizeDialog()),
        },
        "image-editor:grayscale": {
          description: "Drop the colour, leaving the image in greys.",
          didDispatch: () => view.runImageOperation("Grayscale", () => view.showGrayscaleDialog()),
        },
        "image-editor:invert-colors": {
          description: "Replace every colour with its opposite.",
          didDispatch: () => view.invertColors(),
        },
        "image-editor:sepia": {
          description: "Tint the image the brown of an old photograph.",
          didDispatch: () => view.applySepia(),
        },
        "image-editor:sharpen-light": {
          description: "Sharpen the image a little.",
          didDispatch: () => view.sharpenImage(0.5),
        },
        "image-editor:sharpen-medium": {
          description: "Sharpen the image moderately.",
          didDispatch: () => view.sharpenImage(1.0),
        },
        "image-editor:sharpen-strong": {
          description: "Sharpen the image heavily.",
          didDispatch: () => view.sharpenImage(1.5),
        },
        "image-editor:sharpen": {
          description: "Sharpen the image by an amount you choose.",
          didDispatch: () => view.runImageOperation("Sharpen", () => view.showSharpenDialog()),
        },
        "image-editor:brightness-contrast": {
          description: "Adjust the image's brightness and contrast together.",
          didDispatch: () =>
            view.runImageOperation("Brightness / Contrast", () =>
              view.showBrightnessContrastDialog(),
            ),
        },
        "image-editor:saturation": {
          description: "Adjust how strong the image's colours are.",
          didDispatch: () =>
            view.runImageOperation("Saturation", () => view.showSaturationDialog()),
        },
        "image-editor:hue-shift": {
          description: "Rotate every colour around the hue wheel.",
          didDispatch: () => view.runImageOperation("Hue Shift", () => view.showHueShiftDialog()),
        },
        "image-editor:posterize": {
          description: "Reduce the image to a few flat levels per channel.",
          didDispatch: () => view.runImageOperation("Posterize", () => view.showPosterizeDialog()),
        },
        "image-editor:auto-adjust-colors": {
          description: "Stretch the levels so the image uses the full range.",
          didDispatch: () => view.autoAdjustColors(),
        },
        "image-editor:copy-selection": {
          description: "Copy the selected area of the image to the clipboard.",
          didDispatch: () => view.copySelectionToClipboard(),
        },
        "image-editor:copy-path": {
          description: "Copy this image's full path from the filesystem root.",
          didDispatch: () => view.copyPathToClipboard(),
        },
        "image-editor:copy-project-path": {
          description: "Copy this image's path relative to the project root.",
          didDispatch: () => view.copyProjectPathToClipboard(),
        },
        "image-editor:auto-select": {
          description: "Select the image's content, trimming the flat border away.",
          didDispatch: () => view.autoSelect(),
        },
        "image-editor:auto-select-with-border": {
          description: "Select the content and keep a margin of the border.",
          didDispatch: () => view.autoSelect(2),
        },
        "image-editor:select-all": {
          description: "Select the whole of the image.",
          didDispatch: () => view.selectAll(),
        },
        "image-editor:select-visible-area": {
          description: "Select just the part of the image now on screen.",
          didDispatch: () => view.selectVisibleArea(),
        },
        "image-editor:undo": () => view.undo(),
        "image-editor:redo": () => view.redo(),
        "image-editor:hide-selection": {
          description: "Clear the selection without changing the image.",
          didDispatch: () => view.runImageOperation("Clear Selection", () => view.hideSelection()),
        },
      }),
    ),
  );
};
