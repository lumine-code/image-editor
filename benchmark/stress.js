"use strict";

// Serialized into the isolated renderer by interactions.js. Never hold a
// strong reference to a closed batch except in the explicit handle test.
function createSession({ pack, frame, fixture, until, check, focused }) {
  const live = [];
  const held = [];
  const tracked = [];
  const seen = new WeakSet();
  const counters = { opens: 0, switches: 0, edits: 0, splits: 0, dialogs: 0, cancellations: 0 };
  const track = (kind, object) => {
    if (seen.has(object)) return;
    seen.add(object);
    tracked.push([kind, new WeakRef(object)]);
  };
  const ready = (view) =>
    until(() => view.loaded && view.refs.image.complete && !view.pixelSyncPromise, "image load");

  async function add(item) {
    live.push(item);
    track("items", item);
    track("views", item.view);
    track("images", item.view.refs.image);
    track("documents", item.document);
    await ready(item.view);
    counters.opens++;
    return item.view;
  }

  async function openBatch(round, count, width) {
    check(!live.length && focused(), "Expected an empty, focused session");
    for (let i = 0; i < count; i++) {
      // Separate resources of similar sizes, not a single cached image.
      const url = fixture(i === 0 ? width : 768 + 16 * i, round * count + i);
      const item = await pack.mainModule.openFromDataUrl(url, `Session ${round}-${i}`);
      const view = await add(item);
      if (i) {
        await view.invertColors();
        await view.undo();
        await view.redo();
        check(view.historyManager.historyIndex === 1, "Missing redo");
        counters.edits += 3;
      }
    }
    for (const order of [live, live.toReversed()]) {
      for (const item of order) {
        const pane = lumine.workspace.paneForItem(item);
        pane.activateItem(item);
        await frame();
        check(lumine.workspace.getActivePaneItem() === item, "Activation lost");
        const view = item.view;
        view.zoomToFit({ immediate: true });
        check(view.refs.image.getBoundingClientRect().width > 0, "Empty image after switching");
        counters.switches++;
      }
    }

    const source = live[0];
    const view = source.view;
    const cancelled = view.invertColors();
    check(source.document.operationQueue.cancel(), "Missing active operation");
    await cancelled;
    check(view.historyManager.length === 0, "Cancelled edit entered history");
    counters.cancellations++;
    const copy = await source.copy();
    await lumine.workspace.open(copy, { split: "right" });
    const other = await add(copy);
    counters.splits++;
    await view.selectAll();
    check(view.selectionVisible && !other.selectionVisible, "Selection crossed pane boundaries");
    await view.invertColors();
    await ready(other);
    check(other.sources.current?.startsWith("blob:"), "Missing shared edit");
    await other.undo();
    await ready(view);
    await view.redo();
    await ready(other);
    check(view.historyManager.historyIndex === 1, "Missing split redo");
    counters.edits += 3;
    await Promise.all(view.historyManager.history.map((entry) => entry.ready));
    const worker = source.document.transformWorker?.worker;
    if (worker) track("workers", worker);
    // Close with an active preview and a scheduled zoom on the other side.
    other.showBrightnessContrastDialog();
    const dialog = document.querySelector(".image-editor-dialog-backdrop");
    check(dialog, "Missing preview");
    track("dialogs", dialog);
    counters.dialogs++;
    view.zoomIn();
    return { ...counters };
  }

  function closeBatch(retainItems = false) {
    let remainingUrlChars = 0;
    while (live.length) {
      const item = live.pop();
      const { view, document: model } = item;
      item.destroy();
      if (retainItems) held.push(item);
      check(!view.transformFrame.pending && !view.canvasPool.size, "View retained work");
      check(!view.sources.current && !view.activeDialogs?.size, "View retained presentation");
      if (model.destroyed) {
        check(
          !model.transformWorker?.worker && !model.historyManager.length,
          "Document retained work",
        );
        remainingUrlChars += model._dataUrl?.length ?? 0;
      }
    }
    check(!document.querySelector(".image-editor-dialog-backdrop"), "Orphan preview");
    check(!pack.mainModule.openDocuments().size, "Orphan document");
    return remainingUrlChars;
  }

  async function sample() {
    const survivors = {};
    for (const [kind, ref] of tracked) {
      survivors[kind] ??= 0;
      if (ref.deref()) survivors[kind]++;
    }
    const blobs = new Set();
    let idlePixels = 0;
    for (const item of live) {
      const doc = item.document;
      if (doc.pixelBlob) blobs.add(doc.pixelBlob);
      for (const entry of doc.historyManager.history) if (entry.blob) blobs.add(entry.blob);
      for (const canvas of item.view.canvasPool.pool) idlePixels += canvas.width * canvas.height;
    }
    const memory = await process.getProcessMemoryInfo?.();
    return {
      survivors,
      heldItems: held.length,
      idleCanvasBytes: idlePixels * 4,
      blobBytes: [...blobs].reduce((n, blob) => n + blob.size, 0),
      privateKiB: memory?.private,
      focused: focused(),
    };
  }

  return {
    openBatch,
    closeBatch,
    sample,
    frame,
    release() {
      held.length = 0;
    },
  };
}

async function run(client, rounds, tabs, width, retainItems) {
  const call = (name, ...args) =>
    client.evaluate(`window.imageBench.session.${name}(...${JSON.stringify(args)})`);
  const sample = async (round, phase, extra = {}) => {
    for (let n = 0; n < 2; n++) {
      await call("frame");
      await client.send("HeapProfiler.collectGarbage");
    }
    const heap = await client.send("Runtime.getHeapUsage");
    const dom = await client.send("Memory.getDOMCounters");
    const state = await call("sample");
    console.log(
      JSON.stringify({ round, phase, ...extra, ...state, heapBytes: heap.usedSize, ...dom }),
    );
    if (!state.focused) throw new Error("Session lost focus");
  };
  await sample(0, "baseline");
  for (let round = 1; round <= rounds; round++) {
    const counters = await call("openBatch", round, tabs, width);
    await sample(round, "live", { counters });
    const closedDataUrlChars = await call("closeBatch", retainItems);
    await sample(round, "closed", { closedDataUrlChars });
  }
  if (retainItems) {
    await call("release");
    await sample(rounds, "released");
  }
}

module.exports = { createSession, run };
