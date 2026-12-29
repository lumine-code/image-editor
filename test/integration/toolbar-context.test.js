const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("image toolbar context events", () => {
  let item;

  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("image-editor");
    item = await lumine.workspace.open(path.join(pack.path, "spec", "fixtures", "sample.png"));
    item.view.element.style.cssText = "position:absolute;width:1000px;height:800px;top:0;left:0";
    await conditionPromise(() => item.view.loaded && item.view.refs.image.complete);
  });

  afterEach(async () => {
    item?.destroy();
    await lumine.packages.deactivatePackage("image-editor");
    await lumine.fileWatchClient.settlePendingTeardown();
    item = null;
  });

  function rightClick(target) {
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    target.dispatchEvent(event);
    return event;
  }

  function wheel(target, deltaY, options = {}) {
    const event = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY,
      ...options,
    });
    target.dispatchEvent(event);
    return event;
  }

  function zoomInputKey(input, key) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event;
  }

  async function imageReady(width, height) {
    const image = item.view.refs.image;
    await conditionPromise(
      () =>
        image.complete &&
        !image.onload &&
        image.naturalWidth === width &&
        image.naturalHeight === height,
    );
  }

  async function expectWidthFit() {
    const view = item.view;
    await conditionPromise(() => view.renderedTransform?.zoom === view.zoom);
    assert.equal(view.zoomMode, "fit-width");
    assert.equal(view.auto, true);
    assert.equal(view.refs.zoomToFitButton.dataset.zoomMode, "fit-width");
    assert.ok(
      Math.abs(
        view.refs.image.getBoundingClientRect().width - view.refs.imageContainer.offsetWidth,
      ) <
        0.5 * 10 ** -2,
    );
  }

  it("shows the image over the native theme background and follows theme changes", () => {
    const view = item.view;
    const container = view.refs.imageContainer;
    view.element.style.setProperty("--app-background-color", "rgb(17, 34, 51)");
    assert.equal(container.hasAttribute("background"), false);
    assert.equal(getComputedStyle(container).backgroundColor, "rgb(17, 34, 51)");
    assert.equal(getComputedStyle(container).backgroundImage, "none");
    view.element.style.setProperty("--app-background-color", "rgb(221, 238, 255)");
    assert.equal(getComputedStyle(container).backgroundColor, "rgb(221, 238, 255)");
  });

  it("stops toolbar context events before the image menu without invoking button actions", (t) => {
    const view = item.view;
    const imageMenu = t.mock.fn();
    view.element.addEventListener("contextmenu", imageMenu);
    const actions = [
      "firstImage",
      "previousImage",
      "undo",
      "zoomOut",
      "zoomToFit",
      "zoomIn",
      "redo",
      "nextImage",
      "lastImage",
    ].map((name) => t.mock.method(view, name, () => {}));
    const zoom = view.zoom;
    const filePath = item.getPath();
    try {
      for (const button of view.refs.imageControls.querySelectorAll(".btn-group > .btn")) {
        assert.equal(rightClick(button).defaultPrevented, true);
      }
      assert.equal(
        rightClick(view.refs.imageControls.querySelector(".btn-group")).defaultPrevented,
        true,
      );
      assert.equal(imageMenu.mock.callCount(), 0);
      for (const action of actions) assert.equal(action.mock.callCount(), 0);
      assert.equal(view.zoom, zoom);
      assert.equal(item.getPath(), filePath);

      view.refs.zoomInButton.click();
      assert.equal(view.zoomIn.mock.callCount(), 1);
    } finally {
      view.element.removeEventListener("contextmenu", imageMenu);
    }
  });

  it("keeps ordinary image content context events available to the image menu", (t) => {
    const view = item.view;
    const imageMenu = t.mock.fn((event) => {
      assert.equal(event.defaultPrevented, false);
      event.stopPropagation();
    });
    view.element.addEventListener("contextmenu", imageMenu);
    try {
      assert.equal(rightClick(view.refs.imageContainer).defaultPrevented, false);
      assert.equal(imageMenu.mock.callCount(), 1);
      const commands = lumine.contextMenu
        .templateForElement(view.refs.imageContainer)
        .map((row) => row.command);
      assert.ok(commands.includes("image-editor:copy-selection"));
      assert.ok(commands.includes("image-editor:reload"));
      assert.ok(commands.includes("pane:close"));
    } finally {
      view.element.removeEventListener("contextmenu", imageMenu);
    }
  });

  it("returns pointer focus to the image while retaining keyboard button focus", () => {
    const view = item.view;
    const button = view.refs.zoomInButton;
    view.element.focus();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    button.dispatchEvent(down);
    assert.equal(down.defaultPrevented, true);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    assert.equal(document.activeElement, view.element);
    button.focus();
    button.click();
    assert.equal(document.activeElement, button);
  });

  it("uses platform copy and history shortcuts on the image and leaves input editing native", async (t) => {
    const view = item.view;
    const modifier = process.platform === "darwin" ? "cmd" : "ctrl";
    await view.invertColors();
    await view.invertColors();
    await view.undo();

    const copy = t.mock.method(view, "copySelectionToClipboard", () => {});
    const undo = t.mock.method(view, "undo", () => {});
    const redo = t.mock.method(view, "redo", () => {});
    const key = (value, target, modifiers) => {
      const event = lumine.keymaps.constructor.buildKeydownEvent(value, { target, ...modifiers });
      lumine.keymaps.handleKeyboardEvent(event);
      return event;
    };

    for (const letter of ["c", "z", "y", "r"]) {
      assert.equal(key(letter, view.element).defaultPrevented, false);
    }
    assert.equal(copy.mock.callCount(), 0);
    assert.equal(undo.mock.callCount(), 0);
    assert.equal(redo.mock.callCount(), 0);

    for (const [letter, shift] of [
      ["c", false],
      ["z", false],
      ["z", true],
      ["y", false],
    ]) {
      const modifiers = { [modifier]: true, shift };
      assert.equal(key(letter, view.element, modifiers).defaultPrevented, true);
      assert.equal(key(letter, view.refs.zoomInput, modifiers).defaultPrevented, false);
    }
    assert.equal(copy.mock.callCount(), 1);
    assert.equal(undo.mock.callCount(), 1);
    assert.equal(redo.mock.callCount(), 2);
  });

  it("selects the zoom percentage on left-click and commits typed percentages with Enter", async () => {
    const view = item.view;
    const { zoomToFitButton: field, zoomInput: input } = view.refs;
    assert.equal(input.getAttribute("aria-label"), "Zoom percentage");
    assert.equal(input.getAttribute("aria-haspopup"), "menu");
    assert.equal(input.getAttribute("aria-expanded"), "false");
    assert.equal(input.inputMode, "decimal");
    view.zoomToCenterPoint(1.23456);
    await conditionPromise(() => input.value === "123%");
    view.element.focus();
    field.click();
    assert.equal(document.activeElement, input);
    assert.equal(input.selectionStart, 0);
    assert.equal(input.selectionEnd, input.value.length);
    assert.equal(view.zoom, 1.23456);

    for (const key of ["0", "numpad0", "a", "left", "c", "shift-q"]) {
      const event = lumine.keymaps.constructor.buildKeydownEvent(key, { target: input });
      lumine.keymaps.handleKeyboardEvent(event);
      assert.equal(event.defaultPrevented, false);
    }
    assert.equal(view.zoom, 1.23456);
    assert.equal(zoomInputKey(input, "Enter").defaultPrevented, true);
    assert.equal(view.zoom, 1.23456);
    assert.equal(document.activeElement, view.element);

    for (const [entered, scale, displayed] of [
      ["125", 1.25, "125%"],
      ["87.5%", 0.875, "88%"],
      ["123,4%", 1.234, "123%"],
    ]) {
      input.focus();
      input.value = entered;
      assert.equal(zoomInputKey(input, "Enter").defaultPrevented, true);
      assert.ok(Math.abs(view.zoom - scale) < 0.5 * 10 ** -10);
      assert.equal(view.auto, false);
      assert.equal(document.activeElement, view.element);
      await conditionPromise(() => input.value === displayed);
    }
  });

  it("cancels zoom edits on Escape or blur and rejects invalid percentages", async () => {
    const view = item.view;
    const input = view.refs.zoomInput;
    view.zoomToCenterPoint(1.25);
    await conditionPromise(() => input.value === "125%");
    for (const entered of ["125% extra", "10001%", "0%", ""]) {
      input.focus();
      input.value = entered;
      assert.equal(zoomInputKey(input, "Enter").defaultPrevented, true);
      assert.equal(view.zoom, 1.25);
      assert.equal(input.value, "125%");
      assert.equal(document.activeElement, view.element);
    }

    input.focus();
    input.value = "200";
    assert.equal(zoomInputKey(input, "Escape").defaultPrevented, true);
    assert.equal(input.value, "125%");
    assert.equal(document.activeElement, view.element);

    const outside = document.createElement("input");
    window.attachToDOM(outside);
    input.focus();
    input.value = "200";
    view.zoomToCenterPoint(1.5);
    await conditionPromise(() => view.renderedTransform?.zoom === 1.5);
    assert.equal(input.value, "200");
    outside.focus();
    assert.equal(view.zoom, 1.5);
    assert.equal(input.value, "150%");
    assert.equal(document.activeElement, outside);
  });

  it("leaves each adaptive mode at the exact zoom and position with an untouched percentage", async () => {
    const view = item.view;
    const { zoomToFitButton: field, zoomInput: input } = view.refs;
    await view.resizeImage(1001, 901);
    await imageReady(1001, 901);
    for (const mode of ["auto", "fit-image", "fit-width"]) {
      lumine.commands.dispatch(view.element, "image-editor:set-zoom", { mode });
      await conditionPromise(() => view.renderedTransform?.zoom === view.zoom);
      assert.equal(view.zoomMode, mode);
      view.translateX -= 30.25;
      view.translateY += 18.5;
      view.updateTransform({ immediate: true });
      const { zoom, translateX, translateY } = view;
      assert.ok(!(Math.abs(Number.parseFloat(input.value) / 100 - zoom) < 0.5 * 10 ** -10));

      field.click();
      assert.equal(document.activeElement, input);
      assert.equal(zoomInputKey(input, "Enter").defaultPrevented, true);
      assert.equal(view.auto, false);
      assert.equal(view.zoomMode, null);
      assert.equal(view.zoom, zoom);
      assert.equal(view.translateX, translateX);
      assert.equal(view.translateY, translateY);
      assert.equal(document.activeElement, view.element);
    }
  });

  it("centers the image when middle-click enables Auto and leaves active Auto alone", async (t) => {
    const view = item.view;
    const { zoomToFitButton: field, zoomInput: input, image, imageContainer } = view.refs;
    const option = "image-editor.autoZoomLimit";
    const previous = lumine.config.get(option);
    lumine.config.set(option, true);
    const middleClick = (target, type) => {
      const options = { button: 1, bubbles: true, cancelable: true };
      const down = new MouseEvent("mousedown", options);
      target.dispatchEvent(down);
      assert.equal(down.defaultPrevented, true);
      const click = new MouseEvent(type, options);
      target.dispatchEvent(click);
      assert.equal(click.defaultPrevented, true);
      assert.equal(view.zoomMode, "auto");
      assert.equal(view.zoom, 1);
      assert.equal(document.activeElement, view.element);
    };
    const moveOffCenter = () => {
      view.translateX -= 23.25;
      view.translateY += 34.5;
      view.updateTransform({ immediate: true });
    };
    const expectCentered = async () => {
      const x = (imageContainer.offsetWidth - image.naturalWidth * view.zoom) / 2;
      const y = (imageContainer.offsetHeight - image.naturalHeight * view.zoom) / 2;
      assert.equal(view.translateX, x);
      assert.equal(view.translateY, y);
      await conditionPromise(
        () =>
          !view.transformFrame.pending &&
          input.value === "100%" &&
          view.renderedTransform?.zoom === 1 &&
          view.renderedTransform.translateX === x &&
          view.renderedTransform.translateY === y,
      );
    };
    try {
      view.zoomToCenterPoint(1.5);
      await conditionPromise(() => view.renderedTransform?.zoom === 1.5);
      moveOffCenter();
      middleClick(field, "auxclick");
      await expectCentered();

      view.zoomToCenterPoint(1);
      moveOffCenter();
      assert.equal(view.auto, false);
      input.focus();
      middleClick(input, "click");
      await expectCentered();

      const center = t.mock.method(view, "centerImage");
      assert.equal(view.auto, true);
      middleClick(input, "auxclick");
      assert.equal(center.mock.callCount(), 0);
      assert.equal(view.transformFrame.pending, false);
      await expectCentered();
    } finally {
      lumine.config.set(option, previous);
    }
  });

  it("ignores horizontal and already handled wheel input over the image without delaying navigation", (t) => {
    const view = item.view;
    const container = view.refs.imageContainer;
    const setting = "image-editor.switchZoomAndNavigation";
    const original = lumine.config.get(setting);
    const next = t.mock.method(view, "nextImage", () => {});
    const back = t.mock.method(view, "previousImage", () => {});
    const zoom = t.mock.method(view, "zoomToMousePosition");
    const bubble = t.mock.fn();
    view.element.addEventListener("wheel", bubble);
    try {
      for (const enabled of [false, true]) {
        lumine.config.set(setting, enabled);
        for (const ctrlKey of [false, true]) {
          assert.equal(wheel(container, 0, { deltaX: 120, ctrlKey }).defaultPrevented, false);
          assert.equal(
            wheel(container, 0, { deltaX: 120, ctrlKey, shiftKey: true }).defaultPrevented,
            false,
          );
          const claimed = new WheelEvent("wheel", {
            deltaY: -120,
            ctrlKey,
            bubbles: true,
            cancelable: true,
          });
          claimed.preventDefault();
          container.dispatchEvent(claimed);
        }
      }
      assert.equal(zoom.mock.callCount(), 0);
      assert.equal(back.mock.callCount(), 0);
      assert.equal(bubble.mock.callCount(), 12);
      assert.equal(view.lastWheelTime, 0);
      assert.equal(wheel(container, 120).defaultPrevented, true);
      assert.equal(next.mock.callCount(), 1);
    } finally {
      view.element.removeEventListener("wheel", bubble);
      lumine.config.set(setting, original);
    }
  });

  it("leaves zoom wheel input available while loading and after destruction", (t) => {
    const view = item.view;
    const container = view.refs.imageContainer;
    const ctrlKey = lumine.config.get("image-editor.switchZoomAndNavigation");
    const zoom = t.mock.method(view, "zoomToMousePosition");
    view.loaded = false;
    assert.equal(wheel(container, -120, { ctrlKey }).defaultPrevented, false);
    view.loaded = true;
    item.destroy();
    item = null;
    assert.equal(wheel(container, -120, { ctrlKey }).defaultPrevented, false);
    assert.equal(zoom.mock.callCount(), 0);
  });

  it("owns vertical image wheel gestures and preserves cursor-anchored zoom in both modes", (t) => {
    const view = item.view;
    const container = view.refs.imageContainer;
    const setting = "image-editor.switchZoomAndNavigation";
    const original = lumine.config.get(setting);
    const next = t.mock.method(view, "nextImage", () => {});
    const back = t.mock.method(view, "previousImage", () => {});
    const bubble = t.mock.fn();
    view.element.addEventListener("wheel", bubble);
    try {
      for (const enabled of [false, true]) {
        lumine.config.set(setting, enabled);
        view.resetZoom();
        const { left, top } = container.getBoundingClientRect();
        const point = { clientX: 200, clientY: 100, ctrlKey: enabled };
        const x = point.clientX - left - view.translateX;
        const y = point.clientY - top - view.translateY;
        assert.equal(wheel(container, -120, point).defaultPrevented, true);
        assert.equal(view.zoom, 1.2);
        assert.ok(Math.abs((point.clientX - left - view.translateX) / view.zoom - x) < 0.001);
        assert.ok(Math.abs((point.clientY - top - view.translateY) / view.zoom - y) < 0.001);
        assert.equal(wheel(container, 120, point).defaultPrevented, true);
        assert.equal(view.zoom, 1);
        for (const deltaY of [1, -1]) {
          view.lastWheelTime = 0;
          assert.equal(
            wheel(container, deltaY, { ctrlKey: !enabled, deltaMode: WheelEvent.DOM_DELTA_LINE })
              .defaultPrevented,
            true,
          );
        }
      }
      assert.equal(next.mock.callCount(), 2);
      assert.equal(back.mock.callCount(), 2);
      assert.equal(bubble.mock.callCount(), 0);
    } finally {
      view.element.removeEventListener("wheel", bubble);
      lumine.config.set(setting, original);
    }
  });

  it("smoothly zooms around the view center with wheel and fractional trackpad deltas over the scale", async (t) => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    view.resetZoom();
    await conditionPromise(() => view.renderedTransform?.zoom === 1);
    const zoom = t.mock.method(view, "zoomToCenterPoint");
    assert.equal(wheel(button, -40).defaultPrevented, true);
    assert.ok(Math.abs(view.zoom - Math.exp(0.08)) < 0.5 * 10 ** -10);
    assert.deepEqual(zoom.mock.calls.at(-1).arguments[1], { smooth: true });
    assert.equal(view.auto, false);
    wheel(button, 40);
    assert.ok(Math.abs(view.zoom - 1) < 0.5 * 10 ** -10);
    wheel(button, -0.25);
    const expected = Math.exp(0.0005);
    assert.ok(Math.abs(view.zoom - expected) < 0.5 * 10 ** -10);
    await conditionPromise(() => view.renderedTransform?.zoom === view.zoom);
    assert.ok(Math.abs(view.renderedTransform.zoom - expected) < 0.5 * 10 ** -10);
  });

  it("normalizes line and page wheel deltas over the scale", () => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    const height = view.refs.imageContainer.clientHeight;
    assert.ok(height > 0);
    view.resetZoom();
    wheel(button, -2, { deltaMode: WheelEvent.DOM_DELTA_LINE });
    assert.ok(Math.abs(view.zoom - Math.exp(0.064)) < 0.5 * 10 ** -10);
    view.resetZoom();
    wheel(button, 0.25, { deltaMode: WheelEvent.DOM_DELTA_PAGE });
    assert.ok(Math.abs(view.zoom - Math.exp(-height * 0.25 * 0.002)) < 0.5 * 10 ** -10);
  });

  it("keeps scale wheel zoom independent of navigation settings, modifiers and focus", (t) => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    const previous = lumine.config.get("image-editor.switchZoomAndNavigation");
    const next = t.mock.method(view, "nextImage", () => {});
    const back = t.mock.method(view, "previousImage", () => {});
    const bubble = t.mock.fn();
    view.element.addEventListener("wheel", bubble);
    try {
      for (const setting of [false, true]) {
        lumine.config.set("image-editor.switchZoomAndNavigation", setting);
        for (const options of [{}, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
          view.resetZoom();
          view.element.focus();
          assert.equal(wheel(button, -30, options).defaultPrevented, true);
          assert.ok(Math.abs(view.zoom - Math.exp(0.06)) < 0.5 * 10 ** -10);
          assert.equal(document.activeElement, view.element);
        }
      }
      view.refs.zoomInput.focus();
      wheel(view.refs.zoomInput, 30);
      assert.equal(document.activeElement, view.refs.zoomInput);
      assert.equal(next.mock.callCount(), 0);
      assert.equal(back.mock.callCount(), 0);
      assert.equal(bubble.mock.callCount(), 0);
    } finally {
      lumine.config.set("image-editor.switchZoomAndNavigation", previous);
      view.element.removeEventListener("wheel", bubble);
    }
  });

  it("captures scale wheel events at zoom bounds and releases the listener on destruction", (t) => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    view.zoomToCenterPoint(view.zoomController.maxZoom);
    assert.equal(wheel(button, -100).defaultPrevented, true);
    assert.equal(view.zoom, view.zoomController.maxZoom);
    view.zoomToCenterPoint(view.zoomController.minZoom);
    assert.equal(wheel(button, 100).defaultPrevented, true);
    assert.equal(view.zoom, view.zoomController.minZoom);
    const zoom = t.mock.method(view, "zoomToCenterPoint");
    item.destroy();
    item = null;
    assert.equal(wheel(button, -100).defaultPrevented, false);
    assert.equal(zoom.mock.callCount(), 0);
  });

  it("ignores scale wheel events without vertical movement, loading images and already handled events", (t) => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    const zoom = t.mock.method(view, "zoomToCenterPoint");
    assert.equal(wheel(button, 0, { deltaX: 30 }).defaultPrevented, false);
    view.loaded = false;
    assert.equal(wheel(button, -30).defaultPrevented, false);
    view.loaded = true;
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -30 });
    event.preventDefault();
    button.dispatchEvent(event);
    assert.equal(zoom.mock.callCount(), 0);
  });

  it("ignores inactive counter wheel events and removes its listener when the view is destroyed", (t) => {
    const view = item.view;
    const input = view.refs.imagePositionInput;
    const count = view.refs.imagePositionCount;
    const next = t.mock.method(view, "nextImage", () => {});
    const previous = t.mock.method(view, "previousImage", () => {});
    assert.equal(wheel(count, 0, { deltaX: 30 }).defaultPrevented, false);
    view.loaded = false;
    assert.equal(wheel(count, 30).defaultPrevented, false);
    view.loaded = true;
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -30 });
    event.preventDefault();
    input.dispatchEvent(event);
    item.destroy();
    item = null;
    assert.equal(wheel(count, 30).defaultPrevented, false);
    assert.equal(next.mock.callCount(), 0);
    assert.equal(previous.mock.callCount(), 0);
  });

  it("opens zoom presets through the shared menu and dispatches the selected scale", async (t) => {
    const view = item.view;
    const input = view.refs.zoomInput;
    view.resetZoom();
    const showPopup = t.mock.method(lumine.menu, "showPopup");
    rightClick(input);
    const menu = view.zoomMenu;
    assert.notEqual(menu, null);
    assert.equal(input.getAttribute("aria-expanded"), "true");
    const rows = [...menu.element.querySelectorAll('[role="menuitemradio"]')];
    const labels = rows.map((row) => row.querySelector(".menu-item-name").textContent.trim());
    assert.deepEqual(labels, [
      "Automatic Zoom",
      "Fit to View",
      "Fit Width",
      "50%",
      "75%",
      "100%",
      "125%",
      "150%",
      "200%",
      "300%",
      "400%",
    ]);
    const hundred = rows[labels.indexOf("100%")];
    assert.equal(hundred.getAttribute("aria-checked"), "true");
    assert.equal(hundred.querySelector(".menu-item-keystroke").textContent, "0");
    const hundredPreset = showPopup.mock.calls
      .at(-1)
      .arguments[0].template.find((row) => row.label === "100%");
    assert.equal(hundredPreset.command, "image-editor:zoom-100");
    assert.equal(hundredPreset.commandDetail, undefined);
    rows[labels.indexOf("150%")].click();
    await conditionPromise(() => menu.closed);
    assert.equal(view.zoom, 1.5);
    assert.equal(view.auto, false);
    assert.equal(view.zoomMenu, null);
    assert.equal(input.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, view.element);

    rightClick(view.refs.zoomToFitButton);
    const hundredMenu = view.zoomMenu;
    const resetZoom = t.mock.method(view, "resetZoom");
    [...hundredMenu.element.querySelectorAll('[role="menuitemradio"]')]
      .find((row) => row.querySelector(".menu-item-name").textContent.trim() === "100%")
      .click();
    await conditionPromise(() => hundredMenu.closed);
    assert.equal(resetZoom.mock.callCount(), 1);
    assert.equal(view.zoom, 1);
    assert.equal(view.auto, false);

    input.focus();
    const openFromKeyboard = () =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "F10",
          shiftKey: true,
        }),
      );
    openFromKeyboard();
    assert.notEqual(view.zoomMenu, null);
    view.zoomMenu.close({ cancelled: true });
    assert.equal(document.activeElement, input);

    openFromKeyboard();
    const keyboardMenu = view.zoomMenu;
    [...keyboardMenu.element.querySelectorAll('[role="menuitemradio"]')]
      .find((row) => row.querySelector(".menu-item-name").textContent.trim() === "125%")
      .click();
    await conditionPromise(() => keyboardMenu.closed && input.value === "125%");
    assert.equal(document.activeElement, input);
  });

  it("distinguishes capped auto zoom, whole-image fit, width fit and 100%", () => {
    const view = item.view;
    const container = view.refs.imageContainer;
    const image = view.refs.image;
    Object.defineProperties(container, {
      offsetWidth: { configurable: true, value: 400 },
      offsetHeight: { configurable: true, value: 300 },
    });
    Object.defineProperties(image, {
      naturalWidth: { configurable: true, value: 100 },
      naturalHeight: { configurable: true, value: 200 },
    });
    const previous = lumine.config.get("image-editor.autoZoomLimit");
    lumine.config.set("image-editor.autoZoomLimit", true);
    try {
      for (const [mode, expected] of [
        ["auto", 1],
        ["fit-image", 1.5],
        ["fit-width", 4],
      ]) {
        lumine.commands.dispatch(view.element, "image-editor:set-zoom", { mode });
        assert.equal(view.zoom, expected);
        assert.equal(view.auto, true);
      }
      lumine.commands.dispatch(view.element, "image-editor:zoom-100");
      assert.equal(view.zoom, 1);
      assert.equal(view.auto, false);
      lumine.commands.dispatch(view.element, "image-editor:set-zoom", { scale: -1 });
      assert.equal(view.zoom, 1);
    } finally {
      lumine.config.set("image-editor.autoZoomLimit", previous);
    }
  });

  it("keeps width fitting through real rotation, resize, undo and redo", async () => {
    const view = item.view;
    view.resizeImage(100, 200);
    await imageReady(100, 200);
    view.historyManager.reset();
    lumine.commands.dispatch(view.element, "image-editor:fit-width");
    await expectWidthFit();

    lumine.commands.dispatch(view.element, "image-editor:rotate-90-cw");
    await imageReady(200, 100);
    await expectWidthFit();
    view.resizeImage(120, 400);
    await imageReady(120, 400);
    await expectWidthFit();
    await view.undo();
    await imageReady(200, 100);
    await expectWidthFit();
    await view.redo();
    await imageReady(120, 400);
    await expectWidthFit();

    lumine.commands.dispatch(view.element, "image-editor:automatic-zoom");
    assert.equal(view.zoomMode, "auto");
    assert.equal(view.zoom, 1);
  });

  it("restores width fitting after a real rotation preview is cancelled", async () => {
    const view = item.view;
    view.resizeImage(100, 200);
    await imageReady(100, 200);
    lumine.commands.dispatch(view.element, "image-editor:fit-width");
    await expectWidthFit();
    const originalSource = view.refs.image.src;
    const historyLength = view.historyManager.length;
    view.showFreeRotateDialog();
    const backdrop = document.querySelector(".image-editor-dialog-backdrop");
    backdrop.querySelector("#auto-preview").click();
    const angle = backdrop.querySelector("input[type=range]");
    angle.value = "30";
    angle.dispatchEvent(new Event("input", { bubbles: true }));
    await conditionPromise(
      () =>
        view.refs.image.src !== originalSource &&
        view.refs.image.complete &&
        !view.refs.image.onload,
    );
    await expectWidthFit();
    [...backdrop.querySelectorAll("button")]
      .find((button) => button.textContent === "Cancel")
      .click();
    await imageReady(100, 200);
    await expectWidthFit();
    assert.equal(view.refs.image.src, originalSource);
    assert.equal(view.historyManager.length, historyLength);
    assert.equal(document.body.contains(backdrop), false);
  });

  it("commits an expanded rotation without flashing the original or recording the preview", async (t) => {
    const view = item.view;
    await view.resizeImage(60, 100);
    const original = view.refs.image.src;
    const before = view.historyManager.length;
    view.showFreeRotateDialog();
    const dialog = document.querySelector(".image-editor-adjustment-dialog");
    const angle = dialog.querySelector("input[type=range]");
    angle.value = "90";
    dialog.querySelector("#auto-preview").click();
    await imageReady(100, 60);
    const applied = t.mock.method(view, "setImageSource");
    dialog.querySelector(".btn-primary").click();
    await item.document.operationQueue.whenIdle();
    assert.equal(view.historyManager.length, before + 1);
    assert.equal(applied.mock.callCount(), 1);
    assert.notEqual(applied.mock.calls[0].arguments[0], original);
    assert.equal(view.refs.image.naturalWidth, 100);
    assert.equal(view.refs.image.naturalHeight, 60);
    await view.undo();
    await imageReady(60, 100);
  });

  it("retires a queued source decode when auto preview is turned off", async (t) => {
    const view = item.view;
    view.showFreeRotateDialog();
    const dialog = document.querySelector(".image-editor-adjustment-dialog");
    const checkbox = dialog.querySelector("#auto-preview");
    const pending = { removeAttribute: t.mock.fn() };
    t.mock.method(window, "Image", function Image() {
      return pending;
    });
    const draw = t.mock.method(view, "commitCanvas", () => {});
    checkbox.click();
    await conditionPromise(() => pending.onload, "waiting for rotation source");
    const late = pending.onload;
    checkbox.click();
    assert.equal(pending.onload, null);
    late();
    assert.equal(draw.mock.callCount(), 0);
    dialog.querySelector(".dialog-buttons button").click();
  });

  it("refreshes the open adjustment preview after an edit and undo", async () => {
    const view = item.view;
    view.showBrightnessContrastDialog();
    const dialog = document.querySelector(".image-editor-adjustment-dialog");
    try {
      await view.resizeImage(20, 45);
      assert.match(dialog.textContent, /Output: 20 x 45 px/);
      await view.undo();
      assert.match(dialog.textContent, /Output: 2 x 2 px/);
    } finally {
      dialog.querySelector(".dialog-buttons button").click();
    }
  });

  it("uses the shared zoom shortcuts and keeps fit modes active across a resize", async () => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    const container = view.refs.imageContainer;
    let width = 400;
    let height = 300;
    Object.defineProperties(container, {
      offsetWidth: { configurable: true, get: () => width },
      offsetHeight: { configurable: true, get: () => height },
    });
    Object.defineProperties(view.refs.image, {
      naturalWidth: { configurable: true, value: 100 },
      naturalHeight: { configurable: true, value: 200 },
    });
    button.style.setProperty("--ui-site-color-2", "rgb(20, 180, 50)");
    button.style.setProperty("--ui-site-color-3", "rgb(220, 120, 10)");
    view.element.style.setProperty("--button-background-color", "rgb(230, 230, 230)");
    const key = (value) =>
      lumine.keymaps.handleKeyboardEvent(
        lumine.keymaps.constructor.buildKeydownEvent(value, { target: view.element }),
      );
    view.zoomToCenterPoint(1.25);
    const manual = getComputedStyle(button).backgroundColor;
    key("a");
    assert.equal(view.zoomMode, "auto");
    assert.equal(button.classList.contains("selected"), true);
    key("f");
    assert.equal(view.zoomMode, "fit-image");
    assert.equal(view.zoom, 1.5);
    assert.equal(button.classList.contains("selected"), false);
    const fit = getComputedStyle(button).backgroundColor;
    height = 200;
    view.element.style.height = "750px";
    await conditionPromise(() => view.zoom === 1);
    assert.equal(view.zoomMode, "fit-image");
    rightClick(button);
    const checkedRows = [...view.zoomMenu.element.querySelectorAll('[aria-checked="true"]')];
    assert.deepEqual(
      checkedRows.map((row) => row.querySelector(".menu-item-name").textContent.trim()),
      ["Fit to View"],
    );
    view.zoomMenu.close({ cancelled: true });
    key("w");
    assert.equal(view.zoomMode, "fit-width");
    assert.equal(view.zoom, 4);
    const fitWidth = getComputedStyle(button).backgroundColor;
    assert.notEqual(fitWidth, fit);
    assert.notEqual(fitWidth, manual);
    assert.notEqual(fit, manual);
    width = 250;
    view.element.style.width = "900px";
    await conditionPromise(() => view.zoom === 2.5);
    assert.equal(view.zoomMode, "fit-width");
    key("0");
    assert.equal(view.zoomMode, null);
    assert.equal(view.zoom, 1);
    assert.equal(getComputedStyle(button).backgroundColor, manual);
    assert.equal(button.classList.contains("selected"), false);
    view.zoomToCenterPoint(1.25);
    key("numpad0");
    assert.equal(view.zoom, 1);
    assert.equal(view.zoomMode, null);
  });

  it("routes modifier zoom shortcuts to Lumine's window while the image or its input has focus", (t) => {
    const view = item.view;
    const modifier = process.platform === "darwin" ? "cmd" : "ctrl";
    const ownerWindow = lumine.workspace.getWindowForElement(view.element);
    const zoomIn = t.mock.method(ownerWindow, "zoomIn", () => {});
    const zoomOut = t.mock.method(ownerWindow, "zoomOut", () => {});
    const resetZoom = t.mock.method(ownerWindow, "resetZoom", () => {});
    view.zoomToCenterPoint(1.25);

    for (const target of [view.element, view.refs.zoomInput]) {
      for (const value of ["+", "=", "-", "_", "0", "numpad0"]) {
        const event = lumine.keymaps.constructor.buildKeydownEvent(value, {
          target,
          [modifier]: true,
        });
        lumine.keymaps.handleKeyboardEvent(event);
        assert.equal(event.defaultPrevented, true);
      }
    }
    assert.equal(zoomIn.mock.callCount(), 4);
    assert.equal(zoomOut.mock.callCount(), 4);
    assert.equal(resetZoom.mock.callCount(), 4);
    assert.equal(view.zoom, 1.25);
  });

  it("zooms naturally with plain controls and steps through presets by command", async () => {
    const view = item.view;
    const key = (value) =>
      lumine.keymaps.handleKeyboardEvent(
        lumine.keymaps.constructor.buildKeydownEvent(value, { target: view.element }),
      );
    const step = (direction) =>
      lumine.commands.dispatch(view.element, `image-editor:zoom-${direction}-level`);
    view.resetZoom();
    view.refs.zoomInButton.click();
    assert.ok(Math.abs(view.zoom - 1.1) < 0.5 * 10 ** -10);
    view.refs.zoomOutButton.click();
    assert.ok(Math.abs(view.zoom - 1) < 0.5 * 10 ** -10);
    key("+");
    assert.ok(Math.abs(view.zoom - 1.1) < 0.5 * 10 ** -10);
    key("-");
    assert.ok(Math.abs(view.zoom - 1) < 0.5 * 10 ** -10);

    for (const expected of [1.25, 1.5, 2, 3, 4, 4]) {
      step("next");
      assert.equal(view.zoom, expected);
    }
    await conditionPromise(() => view.renderedTransform?.zoom === 4);
    for (const expected of [3, 2, 1.5, 1.25, 1, 0.75, 0.5, 0.5]) {
      step("previous");
      assert.equal(view.zoom, expected);
    }
    await conditionPromise(() => view.renderedTransform?.zoom === 0.5);
    view.zoomToCenterPoint(0.73);
    step("next");
    assert.equal(view.zoom, 0.75);
    view.zoomToCenterPoint(0.73);
    step("previous");
    assert.equal(view.zoom, 0.5);
    view.zoomToCenterPoint(1.25 + 1e-10);
    step("previous");
    assert.equal(view.zoom, 1);
    assert.equal(view.auto, false);

    view.zoomToCenterPoint(1.23456);
    await conditionPromise(() => view.renderedTransform?.zoom === 1.23456);
    assert.equal(view.refs.zoomInput.value, "123%");
    assert.equal(view.zoomController.getZoomPercentage(), "123%");
    assert.equal(view.zoom, 1.23456);
  });

  it("removes the toolbar context listener when its view is destroyed", (t) => {
    const controls = item.view.refs.imageControls;
    const button = item.view.refs.zoomInButton;
    assert.equal(rightClick(button).defaultPrevented, true);
    item.destroy();
    item = null;
    assert.equal(rightClick(button).defaultPrevented, false);
    const bubble = t.mock.fn();
    controls.addEventListener("contextmenu", bubble);
    try {
      rightClick(button);
      assert.equal(bubble.mock.callCount(), 1);
    } finally {
      controls.removeEventListener("contextmenu", bubble);
    }
  });
});
