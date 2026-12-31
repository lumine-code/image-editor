const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

describe("image controls at the top pane boundary", () => {
  let item, theme;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("image-editor");
    const themePath = lumine.packages.resolvePackagePath("one-theme");
    theme = lumine.styles.addStyleSheet(
      fs.readFileSync(path.join(themePath, "styles", "ui", "main.css"), "utf8"),
      { sourcePath: path.join(themePath, "styles", "ui", "main.css") },
    );
    item = await lumine.workspace.open(path.join(pack.path, "spec", "fixtures", "sample.png"));
    await conditionPromise(() => item.view.loaded && item.view.refs.image.complete);
  });

  afterEach(async () => {
    item?.destroy();
    theme?.dispose();
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    item = theme = null;
  });

  it("shares the pane separator without changing ordinary themed button borders or metrics", () => {
    const controls = item.view.element.querySelector(".image-controls");
    const group = controls.querySelector(".btn-group");
    item.view.element.style.setProperty("--tool-panel-background-color", "rgb(10, 20, 30)");
    assert.equal(getComputedStyle(group).backgroundColor, "rgb(10, 20, 30)");
    assert.equal(getComputedStyle(group).opacity, "1");
    const reference = document.createElement("button");
    reference.className = "btn";
    reference.textContent = "+";
    window.attachToDOM(reference);
    const referenceStyle = getComputedStyle(reference);
    assert.equal(referenceStyle.borderTopWidth, "1px");
    assert.equal(referenceStyle.borderBottomWidth, "1px");
    assert.equal(
      controls.getBoundingClientRect().top,
      item.view.element.getBoundingClientRect().top,
    );
    assert.equal(getComputedStyle(group).borderTopWidth, "0px");

    const buttons = [...group.querySelectorAll(":scope > .btn")];
    assert.ok(buttons.length > 1);
    for (const button of buttons) {
      const style = getComputedStyle(button);
      assert.equal(style.borderTopWidth, "0px");
      assert.equal(style.borderBottomWidth, referenceStyle.borderBottomWidth);
      assert.equal(style.paddingTop, referenceStyle.paddingTop);
      assert.equal(style.paddingBottom, referenceStyle.paddingBottom);
      assert.equal(style.lineHeight, referenceStyle.lineHeight);
      assert.equal(style.fontSize, referenceStyle.fontSize);
    }
    assert.equal(getComputedStyle(buttons[0]).borderTopLeftRadius, "0px");
    assert.equal(
      getComputedStyle(buttons[0]).borderBottomLeftRadius,
      referenceStyle.borderBottomLeftRadius,
    );
    assert.equal(getComputedStyle(buttons.at(-1)).borderTopRightRadius, "0px");
    assert.equal(
      getComputedStyle(buttons.at(-1)).borderBottomRightRadius,
      referenceStyle.borderBottomRightRadius,
    );
    reference.disabled = true;
    assert.equal(
      getComputedStyle(buttons.find((button) => button.disabled)).opacity,
      getComputedStyle(reference).opacity,
    );
    item.view.element.style.setProperty("--tool-panel-background-color", "rgb(80, 90, 100)");
    assert.equal(getComputedStyle(group).backgroundColor, "rgb(80, 90, 100)");
  });

  it("hides short loads without moving the toolbar or delaying cancellation", async () => {
    const view = item.view;
    const { loadingSpinner, operationCancelButton, zoomInput } = view.refs;
    const left = zoomInput.getBoundingClientRect().left;
    const gate = Promise.withResolvers();
    const operation = view.runImageOperation("Wait for image", () => gate.promise);
    try {
      assert.equal(operationCancelButton.hidden, false);
      const delay = loadingSpinner
        .getAnimations({ subtree: true })
        .find((animation) => animation.animationName === "image-editor-spinner-delay");
      assert.ok(delay, "the spinner has a delayed reveal");
      delay.pause();
      delay.currentTime = 0;
      assert.equal(getComputedStyle(loadingSpinner, "::after").opacity, "0");
      delay.finish();
      assert.equal(getComputedStyle(loadingSpinner, "::after").opacity, "1");
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const rotation = loadingSpinner
          .getAnimations({ subtree: true })
          .find((animation) => animation.animationName === "spinner-rotate");
        assert.ok(rotation);
        assert.equal(rotation.effect.getTiming().delay, 120);
        operationCancelButton.focus();
        const style = getComputedStyle(loadingSpinner, "::after");
        assert.equal(style.visibility, "hidden");
        assert.equal(style.animationPlayState, "running, paused");
      }
      assert.equal(zoomInput.getBoundingClientRect().left, left);
      operationCancelButton.click();
      assert.equal(item.document.operationQueue.running.signal.aborted, true);
    } finally {
      gate.resolve();
      await operation;
    }
    assert.equal(getComputedStyle(loadingSpinner, "::after").content, "none");
  });

  it("uses the native button font for the image counter and zoom field", () => {
    const view = item.view;
    const elements = [
      view.refs.imagePosition,
      view.refs.imagePositionInput,
      view.refs.imagePositionCount,
      view.refs.zoomToFitButton,
      view.refs.zoomInput,
    ];
    view.element.style.fontFamily = "var(--ui-font-family)";
    for (const [family, size, height] of [
      ["monospace", "14px", "30px"],
      ["serif", "17px", "38px"],
    ]) {
      view.element.style.setProperty("--ui-font-family", family);
      view.element.style.setProperty("--ui-font-size", size);
      view.element.style.setProperty("--ui-unit", size);
      view.element.style.setProperty("--ui-row-height", height);
      view.element.style.setProperty("--ui-control-height", height);
      const native = getComputedStyle(view.refs.zoomInButton);
      assert.equal(native.fontFamily, family);
      assert.equal(native.fontSize, size);
      assert.equal(native.fontVariantNumeric, "tabular-nums");
      for (const element of elements) {
        const actual = getComputedStyle(element);
        for (const property of [
          "fontFamily",
          "fontSize",
          "fontWeight",
          "lineHeight",
          "fontVariantNumeric",
        ])
          assert.equal(actual[property], native[property], `${element.className}: ${property}`);
      }
    }
  });
});
