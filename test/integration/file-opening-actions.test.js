const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { CompositeDisposable } = require("lumine");

describe("image-editor shared file opening actions", () => {
  let directory, sourcePath, targetPath, item, picker, pane, leases, external;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "image-file-actions-")),
    );
    sourcePath = path.join(directory, "source.png");
    targetPath = path.join(directory, "target.svg");
    fs.copyFileSync(path.join(__dirname, "../../spec", "fixtures", "sample.png"), sourcePath);
    fs.writeFileSync(targetPath, '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    await lumine.packages.activatePackage("tree-view");
    await lumine.packages.activatePackage("image-editor");
    external = (await lumine.packages.activatePackage("open-external")).mainModule;
    item = await lumine.workspace.open(sourcePath);
    pane = lumine.workspace.paneForItem(item);
    const started = Date.now();
    while (!item.view.loaded || !item.view.refs.image.complete) {
      if (Date.now() - started > 3000) throw new Error("Source image did not finish loading");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    leases = new CompositeDisposable();
    await item.view.showFileList();
    picker = item.view.fileListView;
    await picker.selectList.selectItem(picker.rows.find((row) => row.filePath === targetPath));
  });

  afterEach(async () => {
    leases.dispose();
    await picker.selectListHost.destroy();
    for (const candidate of [...lumine.workspace.getPaneItems()]) {
      if ([sourcePath, targetPath].includes(candidate.getPath?.())) {
        const file = candidate.file;
        await lumine.workspace.paneForItem(candidate).destroyItem(candidate, true);
        await file?.closed;
      }
    }
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), directory);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new Error("Image opening scratch directory escaped the temporary root");
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  async function click(modifiers) {
    const done = new Promise((resolve) => {
      const lease = picker.selectList.onDidFinishAction((result) => {
        lease.dispose();
        resolve(result);
      });
    });
    picker.selectList
      .getElement()
      .querySelector('[role="option"].selected')
      .dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          ...modifiers,
        }),
      );
    return done;
  }

  for (const pending of [true, false]) {
    it(`opens the actual default SVG text editor with pending ${pending}`, async () => {
      lumine.config.set("core.allowPendingPaneItems", pending);
      assert.equal((await picker.selectList.confirmSelection()).status, "success");
      const opened = pane.getActiveItem();
      assert.equal(lumine.workspace.isTextEditor(opened), true);
      assert.equal(opened.getPath(), targetPath);
      assert.equal(pane.getPendingItem(), pending ? opened : null);
      assert.equal(item.getPath(), sourcePath);
    });
  }

  for (const modifiers of [{ shiftKey: true }, { ctrlKey: true, shiftKey: true }]) {
    it(`selects without opening for ${modifiers.ctrlKey ? "Ctrl+Shift" : "Shift"}-click`, async (t) => {
      const list = picker.selectList;
      const selected = list.getItems()[0];
      await list.selectNone();
      const open = t.mock.method(lumine.workspace, "open");
      const action = t.mock.method(list, "runAction");
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...modifiers,
      });
      list.getElement().querySelector('[role="option"]').dispatchEvent(event);
      await Promise.resolve();

      assert.equal(event.defaultPrevented, true);
      assert.equal(list.getSelectedItem(), selected);
      assert.equal(action.mock.callCount(), 0);
      assert.equal(open.mock.callCount(), 0);
      assert.equal(picker.selectListHost.isVisible(), true);
    });
  }

  it("passes the selected filename and source pane to the chooser", async (t) => {
    await lumine.packages.deactivatePackage("launcher");
    const choose = t.mock.fn();
    leases.add(lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: choose }));
    assert.equal((await click({ altKey: true })).status, "success");
    assert.deepEqual(
      choose.mock.calls.map((call) => call.arguments),
      [[{ path: targetPath, pane }]],
    );
  });

  it("uses the remaining Launcher provider without recreating the folder picker", async (t) => {
    await lumine.packages.deactivatePackage("launcher");
    const first = t.mock.fn();
    const next = t.mock.fn();
    const firstService = { open: first };
    const hub = lumine.packages.serviceHub;
    const firstLease = hub.provide("launcher", "1.0.0", firstService);
    const duplicateLease = hub.provide("launcher", "1.0.0", firstService);
    const nextLease = hub.provide("launcher", "1.0.0", { open: next });
    leases.add(firstLease, duplicateLease, nextLease);
    const row = picker.rows.find((row) => row.filePath === targetPath);

    firstLease.dispose();
    await picker.performFileAction(row, "with");
    assert.deepEqual(
      next.mock.calls.map((call) => call.arguments),
      [[{ path: targetPath, pane }]],
    );
    assert.equal(first.mock.callCount(), 0);

    nextLease.dispose();
    await picker.performFileAction(row, "with");
    assert.deepEqual(
      first.mock.calls.map((call) => call.arguments),
      [[{ path: targetPath, pane }]],
    );

    duplicateLease.dispose();
    await assert.rejects(picker.performFileAction(row, "with"), {
      message: "The Launcher package is not available.",
    });
  });

  it("uses registered external and reveal handlers for the selected filename", async (t) => {
    const open = t.mock.method(external, "openExternal", async () => "");
    const show = t.mock.method(external, "showInFolder", async () => "");
    const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
    pane.setPendingItem(item);
    assert.equal((await click({ ctrlKey: true, altKey: true })).status, "success");
    await item.view.showFileList();
    await picker.selectList.selectItem(picker.rows.find((row) => row.filePath === targetPath));
    assert.equal((await click({ altKey: true, shiftKey: true })).status, "success");
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [[targetPath]],
    );
    assert.deepEqual(
      show.mock.calls.map((call) => call.arguments),
      [[targetPath]],
    );
    assert.equal(workspaceOpen.mock.callCount(), 0);
    assert.equal(pane.getActiveItem(), item);
    assert.equal(pane.getPendingItem(), item);
  });

  it("uses the latest live Open External provider from the existing folder picker", async (t) => {
    await lumine.packages.deactivatePackage("open-external");
    const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
    const first = t.mock.fn(async () => "");
    const next = t.mock.fn(async () => "");
    const hub = lumine.packages.serviceHub;
    const firstService = { openExternal: first, showInFolder: first };
    const firstLease = hub.provide("open-external", "1.0.0", firstService);
    const duplicateLease = hub.provide("open-external", "1.0.0", firstService);
    const nextLease = hub.provide("open-external", "1.0.0", {
      openExternal: next,
      showInFolder: next,
    });
    leases.add(firstLease, duplicateLease, nextLease);

    firstLease.dispose();
    const row = picker.selectList.getSelectedItem();
    await picker.performFileAction(row, "external");
    assert.deepEqual(
      next.mock.calls.map((call) => call.arguments),
      [[targetPath]],
    );
    assert.equal(first.mock.callCount(), 0);

    nextLease.dispose();
    await picker.performFileAction(row, "show");
    assert.deepEqual(
      first.mock.calls.map((call) => call.arguments),
      [[targetPath]],
    );

    duplicateLease.dispose();
    for (const command of [
      "image-editor:open-selected-external",
      "image-editor:show-selected-in-folder",
    ]) {
      assert.equal((await picker.selectList.getActionAvailability(command)).status, "available");
      await assert.rejects(picker.selectList.runAction(command), {
        message: "The Open External service is not available.",
      });
    }
    assert.equal(workspaceOpen.mock.callCount(), 0);
    assert.equal(picker.selectListHost.isVisible(), true);
  });

  it("drops stale rows and aborted actions before invoking Open External", async (t) => {
    const open = t.mock.method(external, "openExternal", async () => "");
    const show = t.mock.method(external, "showInFolder", async () => "");
    const stale = picker.selectList.getSelectedItem();
    picker.selectListHost.cancel();
    await item.view.showFileList();
    const current = picker.rows.find((row) => row.filePath === targetPath);
    const signal = AbortSignal.abort();

    await picker.performFileAction(stale, "external");
    await assert.rejects(picker.performFileAction(current, "show", { signal }), (error) =>
      require("node:util").isDeepStrictEqual(error, signal.reason),
    );
    assert.equal(open.mock.callCount(), 0);
    assert.equal(show.mock.callCount(), 0);
  });

  it("finishes a committed opening before retiring the replaced pending source's picker", async () => {
    pane.setPendingItem(item);
    lumine.config.set("core.allowPendingPaneItems", true);
    assert.equal((await picker.selectList.confirmSelection()).status, "success");
    assert.equal(pane.getActiveItem().getPath(), targetPath);
    assert.equal(lumine.workspace.isTextEditor(pane.getActiveItem()), true);
    assert.equal(picker.selectListHost.isDestroyed(), true);
  });

  it("resolves chooser, external and reveal keys without a separate pending binding", () => {
    const target = picker.selectList.getQueryEditor().getElement();
    for (const [keystrokes, command] of [
      ["alt-enter", "image-editor:open-selected-with"],
      ["ctrl-alt-enter", "image-editor:open-selected-external"],
      ["alt-shift-enter", "image-editor:show-selected-in-folder"],
    ]) {
      assert.equal(lumine.keymaps.findKeyBindings({ target, keystrokes })[0]?.command, command);
      assert.equal(lumine.commands.canDispatch(item.element, command), false);
    }
    for (const keystrokes of ["shift-enter", "ctrl-shift-enter"])
      assert.equal(
        lumine.keymaps
          .findKeyBindings({ target, keystrokes })
          .some((binding) => binding.command.startsWith("image-editor:")),
        false,
      );
  });
});
