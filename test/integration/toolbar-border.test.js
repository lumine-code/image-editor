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
    await lumine.packages.deactivatePackage("breadcrumbs");
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    item = theme = null;
  });

  it("uses the percentage text to distinguish automatic zoom and fit modes", async () => {
    await lumine.packages.activatePackage("breadcrumbs");
    item.view.element.style.cssText = "position:absolute;width:420px;height:340px";
    const { zoomInput, imagePositionInput } = item.view.refs;
    const zoomStyle = getComputedStyle(item.view.refs.zoomToFitButton);
    const colors = new Set();
    for (const preset of [
      { mode: "auto" },
      { mode: "fit-image" },
      { mode: "fit-width" },
      { scale: 1.25 },
    ]) {
      item.view.setZoomPreset(preset);
      assert.equal(item.view.refs.zoomToFitButton.dataset.zoomMode, preset.mode);
      assert.equal(zoomStyle.boxShadow, "none");
      assert.equal(zoomStyle.backgroundColor, "rgba(0, 0, 0, 0)");
      colors.add(getComputedStyle(zoomInput).color);
    }
    assert.equal(colors.size, 4);
    assert.equal(getComputedStyle(zoomInput).color, getComputedStyle(imagePositionInput).color);
  });

  it("keeps the counter and zoom field visible in narrow breadcrumb bars", async () => {
    await lumine.packages.activatePackage("breadcrumbs");
    const pane = lumine.workspace.paneForItem(item);
    const bar = pane.getElement().querySelector(":scope > .breadcrumbs");
    const controls = bar.querySelector(".image-editor-breadcrumb-controls");
    const { imagePositionInput, imagePositionCount, zoomInput, prevImageButton, nextImageButton } =
      item.view.refs;
    const buttons = [...controls.querySelectorAll("button")];
    assert.deepEqual(
      [...controls.querySelectorAll("button, input")].map((node) =>
        node.getAttribute("aria-label"),
      ),
      [
        "First image",
        "Previous image",
        "Image number",
        "Next image",
        "Last image",
        "Zoom out",
        "Zoom percentage",
        "Zoom in",
        "Undo",
        "Redo",
      ],
    );
    assert.deepEqual(
      buttons.map((button) => button.querySelector("svg path").getAttribute("d")),
      ["first", "previous", "next", "last", "minus", "plus", "undo", "redo"].map(
        (name) => lumine.icons.getData(name, { set: "svg" }).d,
      ),
    );
    for (const button of buttons) {
      assert.equal(getComputedStyle(button).borderWidth, "0px");
      assert.equal(getComputedStyle(button).backgroundImage, "none");
      const svg = button.querySelector("svg");
      assert.equal(svg.getAttribute("aria-hidden"), "true");
      assert.equal(svg.getBoundingClientRect().width, 16);
      const bounds = svg.querySelector("path").getBBox();
      assert.equal(bounds.y + bounds.height / 2, 8);
    }
    const listing = { currentIndex: 5, files: new Array(12) };
    item.view.browser.updateImagePosition(listing);
    const left = nextImageButton.getBoundingClientRect().left;
    for (const value of ["6", "9", "10", "12"]) {
      imagePositionInput.value = value;
      const field = imagePositionInput.parentElement.getBoundingClientRect();
      const start = imagePositionInput.getBoundingClientRect().left;
      const end = imagePositionCount.getBoundingClientRect().right;
      assert.ok(Math.abs(start - field.left - (field.right - end)) < 1, value);
      assert.equal(nextImageButton.getBoundingClientRect().left, left);
    }
    item.view.browser.updateImagePosition({ currentIndex: 4320, files: new Array(9876) });
    assert.equal(imagePositionInput.value, "4321");
    assert.equal(imagePositionCount.textContent, "/ 9876");
    bar.style.setProperty("--ui-font-size", "12px");
    bar.style.setProperty("--ui-unit", "12px");
    for (const [width, count] of [
      [640, 8],
      [372, 6],
      [320, 4],
      [240, 2],
      [200, 2],
      [170, 2],
      [640, 8],
    ]) {
      bar.style.width = `${width}px`;
      const visible = buttons.filter((button) => button.offsetWidth > 0);
      assert.equal(visible.length, count, `button count at ${width}px`);
      assert.ok(visible.includes(prevImageButton) && visible.includes(nextImageButton));
      assert.ok(
        visible.every((button) => button.offsetWidth >= 20),
        "buttons stay usable",
      );
      assert.equal(imagePositionCount.offsetWidth > 0, width >= 240);
      assert.ok(
        imagePositionInput.scrollWidth <= imagePositionInput.clientWidth,
        `all digits at ${width}px`,
      );
      assert.ok(controls.scrollWidth <= controls.clientWidth, `no overflow at ${width}px`);
      const bounds = bar.getBoundingClientRect();
      const center = bounds.top + bar.clientHeight / 2;
      assert.ok(controls.getBoundingClientRect().left > bounds.left, "room for the path");
      for (const element of [imagePositionInput, zoomInput, ...visible]) {
        const rect = element.getBoundingClientRect();
        assert.ok(Math.abs(rect.top + rect.height / 2 - center) < 0.5, `centered at ${width}px`);
        assert.ok(rect.width > 0 && rect.height > 0, "controls are visible");
        assert.ok(rect.left >= bounds.left && rect.right <= bounds.right, "no horizontal clipping");
        assert.ok(rect.top >= bounds.top && rect.bottom <= bounds.bottom, "no vertical clipping");
      }
    }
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
      if (button.matches("button")) {
        const svg = button.querySelector('svg[aria-hidden="true"]');
        const rect = svg.getBoundingClientRect();
        assert.equal(rect.width, 16);
        assert.equal(rect.height, 16);
        assert.equal(getComputedStyle(svg).pointerEvents, "none");
        assert.equal(getComputedStyle(svg).stroke, style.color);
        assert.equal(getComputedStyle(svg).fill, "none");
        assert.equal(button.textContent, "");
      }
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
      const cancel = operationCancelButton.querySelector('svg[aria-hidden="true"] path');
      assert.equal(cancel.getAttribute("d"), lumine.icons.getData("clear", { set: "svg" }).d);
      assert.equal(view.refs.operationQueueBadge.getAttribute("aria-hidden"), "true");
      assert.equal(view.element.querySelector(".image-frame").getAttribute("aria-hidden"), "true");
      assert.ok(loadingSpinner.querySelector('.operation-queue-status[role="status"]'));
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
