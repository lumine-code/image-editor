# image-editor

View and edit images directly in the editor.

A feature-rich image viewer with support for cropping, rotation, color adjustments, filters, and more.

## Features

- **Zoom & pan**: zoom controls, keyboard shortcuts, and right-click drag to pan.
- **Image browsing**: navigate between images in the same folder in tree-view order, respecting hidden files, or search their filenames in a picker.
- **Transform tools**: rotate, flip, resize, and crop images. Auto-Rotate detects the direction of text locally and turns the image upright when the result is clear.
- **Color adjustments**: brightness, contrast, saturation, hue, and auto-adjust.
- **Filters**: blur, sharpen, grayscale, sepia, posterize, and invert.
- **Selection tools**: create, resize, auto-select, crop, and extend the canvas to a selection.
- **SVG support**: view SVG images with automatic viewBox dimension handling (read-only).
- **Undo/redo**: full history with viewport preservation.
- **Navigation panel**: browse folder images via [navigation-panel](https://github.com/lumine-code/navigation-panel).
- **API for packages**: other packages can open images from data URLs without saving to disk. Used by [jupyter-repl](https://github.com/lumine-code/jupyter-repl) to display plot outputs.

When Breadcrumbs is visible, the image controls appear beside the path in each pane. Hiding Breadcrumbs returns the controls to the top of the image. In narrow panes you can still enter an image number or zoom percentage and use the Image Editor commands for hidden buttons.

Image operations run in order for each image and share one queue across its open views. The spinner stays on the image and its badge shows how many operations are waiting. Hover over the spinner or focus it with the keyboard to reveal **Cancel**. It discards the current operation before its result is committed and clears all waiting operations. Use Undo for an edit that has already been committed.

Opening another image in a pending tab reuses the image editor and its view. The next image is decoded before replacing the current document, and editing an image keeps its tab open. Folder navigation uses the same loading path and asks before discarding unsaved changes. The folder picker uses the selected file's default opener and also offers other opening actions.

Right-click a folder in the tree view and choose **Open… → Image Editor** to open its first visible image in the current window. Use the Actions menu to open it in a detached editor window or a new project window. Image Editor skips subfolders and shows a notification when the folder has no visible images.

Opening a folder and navigating between images both follow the tree view's sorting and file visibility settings, even outside the project. The directory service uses the default sorting when those settings are unavailable.

Use the commands under **Packages → Image Editor** to step through images side by side or jump to the first or last image. Each visible pane in the current window follows its own folder order. Previous and next respect the image cycling setting.

Use Open… in the tree view to choose Image Editor for an SVG file; SVG files open in Text Editor by default.

### Large images

On images of at least four megapixels, color filters and sharpening run on the document's worker, including when you select a small rectangle. The worker keeps the unchanged pixels between edits. Undo and redo retain the viewport and selection commands stay in order with edits.

For static PNGs of at least 16 megapixels and JPEGs of at least 512 KiB, the editor can share the original encoded bytes with the worker. This path accepts files up to 16 MiB and skips PNGs smaller than 16 KiB. Other files use the displayed bitmap.

After a successful navigation step, the active view can read one neighboring file in the same direction. For quick reversals the editor also keeps the previous file's URL for up to three seconds. Both paths check the file revision again before use.

New undo and redo frames share the lossless display PNG. Large images keep up to ten frames. When encoded history exceeds 256 MiB per document, the editor drops older frames while keeping the current image, the last undo and any redo steps. Previously saved WebP history remains readable.

![Inspect a plotted waveform in the image editor.](.github/demo.png)

## Installation

To install `image-editor` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/image-editor`.

## Commands

Commands available in `lumine-workspace`:

- `image-editor:previous-images-in-visible-panes`: go to the previous image in each visible image pane,
- `image-editor:next-images-in-visible-panes`: go to the next image in each visible image pane,
- `image-editor:first-images-in-visible-panes`: go to the first image in each visible image pane,
- `image-editor:last-images-in-visible-panes`: go to the last image in each visible image pane.

Commands available in `.image-editor`:

- `image-editor:zoom-in`: multiply the zoom by 1.1,
- `image-editor:zoom-out`: divide the zoom by 1.1,
- `image-editor:zoom-next-level`: move to the next higher preset zoom level,
- `image-editor:zoom-previous-level`: move to the next lower preset zoom level,
- `image-editor:zoom-100`: show the image at 100%,
- `image-editor:automatic-zoom`: fit automatically, respecting the auto zoom limit,
- `image-editor:fit-to-view`: keep the whole image fitted to the viewport, allowing enlargement,
- `image-editor:fit-width`: keep the image width fitted to the viewport, allowing enlargement,
- `image-editor:zoom-to-selection`: zoom to fit the current selection and clear it,
- `image-editor:center`: center image in viewport,
- `image-editor:list`: search image filenames in the current folder and open one,
- `image-editor:first-image`: go to first image in folder,
- `image-editor:previous-image`: go to previous image,
- `image-editor:next-image`: go to next image,
- `image-editor:last-image`: go to last image in folder,
- `image-editor:reload`: refresh image from disk,
- `image-editor:auto-rotate`: rotate the current image using the detected direction of its text,
- `image-editor:rotate-90-cw`: rotate 90° clockwise,
- `image-editor:rotate-90-ccw`: rotate 90° counter-clockwise,
- `image-editor:rotate-180`: rotate 180°,
- `image-editor:rotate-free`: rotate by custom angle with preview and optional trimming,
- `image-editor:flip-horizontal`: flip horizontally,
- `image-editor:flip-vertical`: flip vertically,
- `image-editor:resize`: resize with aspect ratio lock,
- `image-editor:auto-adjust-colors`: automatic color optimization,
- `image-editor:brightness-contrast`: adjust brightness and contrast,
- `image-editor:saturation`: adjust color intensity,
- `image-editor:hue-shift`: rotate color spectrum,
- `image-editor:grayscale`: convert to black & white with adjustable amount,
- `image-editor:invert-colors`: permanently invert colors,
- `image-editor:sepia`: apply sepia effect,
- `image-editor:posterize`: reduce color levels,
- `image-editor:blur`: custom blur radius,
- `image-editor:blur-light`: light blur,
- `image-editor:blur-medium`: medium blur,
- `image-editor:blur-strong`: strong blur,
- `image-editor:sharpen`: custom sharpen strength,
- `image-editor:sharpen-light`: light sharpen,
- `image-editor:sharpen-medium`: medium sharpen,
- `image-editor:sharpen-strong`: strong sharpen,
- `image-editor:select-all`: select entire image,
- `image-editor:auto-select`: auto-detect and select content,
- `image-editor:auto-select-with-border`: auto-select with border padding,
- `image-editor:select-visible-area`: select visible portion,
- `image-editor:copy-selection`: copy selection to clipboard,
- `image-editor:copy-path`: copy absolute image path to clipboard,
- `image-editor:copy-project-path`: copy project-relative image path to clipboard,
- `image-editor:crop-to-selection`: crop to selection,
- `image-editor:resize-canvas-to-selection`: resize the canvas to the selection, extending transparent space beyond the image,
- `image-editor:hide-selection`: clear selection,
- `image-editor:show-properties`: view file and image info,
- `image-editor:undo`: revert to previous state,
- `image-editor:redo`: restore next state.

Commands available in `.image-editor-list`:

- `image-editor:open-selected-file`: open the selected image file with its default opener,
- `image-editor:open-selected-with`: choose an opener for the selected file,
- `image-editor:open-selected-external`: open the selected file in its external application,
- `image-editor:show-selected-in-folder`: reveal the selected file in the system file manager.

## Mouse controls

- **Left-click drag**: create selection.
- **Double left-click**: zoom to fit, or zoom to selection when double-clicking inside one.
- **Right-click drag**: pan image.
- **Middle click** toggles automatic panning. Move the pointer away from the click to pan, then click again or press `Esc` to stop.
- **Middle-button drag** pans the image while the button is held.
- **Mouse wheel**: navigate to previous/next image (or zoom if `switchZoomAndNavigation` is disabled).
- **Ctrl + Mouse wheel**: zoom in/out at cursor position (or navigate if `switchZoomAndNavigation` is disabled).

Small touchpad movements change the zoom proportionally. A full wheel step changes it by a factor of 1.2. Moving the pointer during a zoom keeps the pixel under its new position fixed.

## Image editor API

The `image-editor` service allows other packages to open images directly from data URLs without saving to disk. Used by [jupyter-repl](https://github.com/lumine-code/jupyter-repl) to display plot outputs.

In your `package.json`:

```json
{
  "consumedServices": {
    "image-editor": {
      "versions": {
        "^1.0.0": "consumeImageEditor"
      }
    }
  }
}
```

In your main module:

```javascript
module.exports = {
  imageEditor: null,

  consumeImageEditor(service) {
    this.imageEditor = service;
    return new Disposable(() => {
      this.imageEditor = null;
    });
  },

  openImage(dataUrl) {
    if (this.imageEditor) {
      this.imageEditor.openFromDataUrl(dataUrl, "My Image Title");
    }
  },
};
```

The opened image will be marked as "modified" and prompt the user to save when closing.

With Metadata available, left-click the image status tile to inspect its file and image metadata, or right-click it to choose Image Properties from its context menu. Image dimensions follow unsaved edits, including images opened from data URLs.

## Services

- [`breadcrumbs.controls`](https://github.com/lumine-code/breadcrumbs/blob/master/docs/breadcrumbs.controls.md) provides the image navigation, history and zoom controls for each pane.
- `launcher`: consumed to choose an opener for an image in the folder picker.
- `open-external`: consumed to open a selected image in its system application or reveal it in the file manager.
- `metadata`: consumed to open the shared metadata panel for the current image.
- [`image-editor`](docs/image-editor.md): provided to let other packages open images from data URLs without saving to disk — exposes `openFromDataUrl(dataUrl, title)`.
- `navigation.adapter`: provided to [navigation-panel](https://github.com/lumine-code/navigation-panel) to list all images of the current folder; clicking an entry loads that image in the same editor.
- `status-bar`: consumed to show image dimensions, file size, and mouse position in the status bar.
- `tree-view.directory`: consumed to browse images in the tree's order and respect its file visibility settings without opening the tree.

## Contributing

See the [architecture guide](docs/architecture.md) for controller responsibilities and resource ownership across splits. Use the [image interaction benchmark](benchmark/README.md) for zoom, pan and filter timings. Run the separate [session stress test](benchmark/README.md#session-and-memory-audit) to inspect memory after repeated edits and tab closures.

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
