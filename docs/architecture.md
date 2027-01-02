# Image editor architecture

An `ImageDocument` owns the current pixels, history, file state, operation queue and transform worker. A pane item (`editor.js`) holds one reference to that document. Splitting the pane adds a reference. Navigating in a reused tab changes the document while keeping the view and its DOM.

`view.js` connects the pane item to the DOM, creates the controllers and exposes the methods used by commands, integration services and pane operations. The controller classes live for one view. Always get the current document from the editor when starting work. Only keep a reference across an asynchronous step when the operation must finish on that specific document.

| Module                                                               | Responsibility                                                            |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `image-loader.js`                                                    | File changes, load cancellation, navigation, shared pixels and readiness  |
| `image-sources.js`, `raster-source.js`                               | Source decoding, object URL ownership and bounded file reads              |
| `image-browser.js`, `navigation.js`                                  | Folder order, navigation requests, counter, picker and boundary indicator |
| `viewport.js`, `zoom-controller.js`                                  | Viewport geometry, fitted zoom, animation and frame edges                 |
| `selection-controller.js`, `view-mouse.js`                           | Selection bounds, gestures, resize handles, crop and clipboard pixels     |
| `edit-controller.js`                                                 | Operation ownership, pixel synchronization, encoding and publication      |
| `filter-controller.js`, `image-transforms.js`                        | Filter and transform execution, previews and worker selection             |
| `history-controller.js`, `history.js`                                | Initial frame, encoding policy, undo, redo and history limits             |
| `image-files.js`, `file-ops.js`                                      | Save preflight, destination ownership and writes                          |
| `toolbar.js`, `view-layout.js`, `view-commands.js`, `wheel-input.js` | Controls, static markup, command registration and wheel routing           |
| `image-dialogs.js`, `rotation-dialog.js`, `dialogs.js`               | On-demand dialogs and preview lifetimes                                   |

## Publishing a frame

1. The loader decodes a replacement away from the displayed element. Before changing the pane it checks ownership, file identity, pending edits and the destination revision.
2. The source, dimensions, transform and selection change in one turn. On a large initial load, the first visible paint participates in readiness.
3. An edit waits for the current pixels, including any replacement published by another split. Cancelling a wait leaves the producer available to the other view. The document queue owns committed edits.
4. The history controller reserves entries in edit order. A background encoder keeps its canvas until it settles. A late result cannot repopulate an evicted entry or a retired canvas pool.

## Resource lifetime

The view owns one group of navigation, history and zoom controls. Etch renders the buttons and their built-in SVG icons together. Breadcrumbs borrows that group for the active tab. Both layouts keep the same buttons, icons and fields. When the tab is covered, the group stays hidden in the view with its current button order. On return, Breadcrumbs can reclaim it synchronously. If the bar is unavailable, the observer on the view root restores the floating layout before paint. Moving the view to another window releases that observer.

Permanent DOM listeners use the view's abort signal. A drag owns its own window listeners. Moving a pane cancels transient controls and resumes pending rendering against the new window. When a tab loses its layout, the view releases idle canvases and speculative reads. It keeps its displayed pixels, viewport and selection.

Closing a pane retires its observers, callbacks and owned URLs. A closed item cannot recreate its view. The last document owner releases the worker, source data, snapshot and history. Tests cover a surviving split separately because its accepted edits must still finish.

See the [session benchmark](../benchmark/README.md#session-and-memory-audit) for the repeated open, edit and close workload.
