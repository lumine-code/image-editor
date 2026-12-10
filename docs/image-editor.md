# image-editor

Opens an image from a data URL, without writing it to disk first.

|             |                                                               |
| ----------- | ------------------------------------------------------------- |
| Version     | `1.0.0`                                                       |
| Provided by | `provideImageEditor()` returning `{ openFromDataUrl }`        |
| Consumed by | `consumeImageEditor(imageEditor)`                             |
| Owner       | [`image-editor`](https://github.com/lumine-code/image-editor) |

For anything that produces an image in memory — a notebook cell's plot output, a rendered diagram, a screenshot — and wants it shown as a normal pane item rather than saved to a temporary file the user then has to clean up.

## Registration

In your `package.json`:

```json
{
  "consumedServices": {
    "image-editor": {
      "versions": { "^1.0.0": "consumeImageEditor" }
    }
  }
}
```

## Contract

```ts
type ImageEditorService = {
  openFromDataUrl(
    dataUrl: string,
    title?: string,
    options?: {
      pane?: Pane;
      activation?: ReturnType<Workspace["capturePaneActivation"]>;
      signal?: AbortSignal;
    },
  ): Promise<ImageEditor | undefined>;
};
```

| Argument  | Description                                      |
| --------- | ------------------------------------------------ |
| `dataUrl` | A `data:` URL containing the image. Required.    |
| `title`   | The tab's title. Defaults to `"Untitled Image"`. |

Resolves to the opened editor item after the workspace open completes, or `undefined` if the workspace declines it.

## Minimal example

```js
const { Disposable } = require("lumine");

module.exports = {
  consumeImageEditor(imageEditor) {
    this.imageEditor = imageEditor;
    return new Disposable(() => (this.imageEditor = null));
  },

  showPlot(pngBase64, cellNumber) {
    this.imageEditor?.openFromDataUrl(`data:image/png;base64,${pngBase64}`, `Plot ${cellNumber}`);
  },
};
```

## Behavior

By default the item opens in the active pane and takes focus. Pass `options.pane` to place it in an existing pane. Pass a workspace activation capture or abort signal to cancel a pending open, and dispose the capture after the operation.

**Always pass a `title`.** Several images opened without one all read `Untitled Image`, and the user has no way to tell them apart.

The image starts without a path. The ordinary save command opens Save As so the user can choose where to keep it; closing an unsaved tab otherwise discards the image.

The resolved return value is the editor item. It is useful for tracking what you opened, but it is a pane item like any other — the user may close it at any time, so do not assume it stays alive.

Pane copies share one retained image document, including pixels, undo history, saving, file state and its watcher. Each view owns its DOM, zoom, pan, selection and display URLs. `copy({signal})` waits for an accepted pixel encode when necessary and can be cancelled without cancelling that encode. Closing one view preserves the shared document until its final view closes. Navigating a view to another image replaces only that view's document; Save As retargets the shared image for every view. Dialog previews stay local until accepted.

Data URLs hold the whole image in memory, encoded. Large images are better written to a file and opened by path.

## Teardown

Return a `Disposable` that drops your reference. The provider destroys an image editor it creates if opening leaves it unattached. Presented items belong to the workspace and can outlive the service connection.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
