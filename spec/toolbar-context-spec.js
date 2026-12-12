const path = require("node:path");

describe("image toolbar context events", () => {
  let item;

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    expect(view.zoomMode).toBe("fit-width");
    expect(view.auto).toBe(true);
    expect(view.refs.zoomToFitButton.dataset.zoomMode).toBe("fit-width");
    expect(view.refs.image.getBoundingClientRect().width).toBeCloseTo(
      view.refs.imageContainer.offsetWidth,
      2,
    );
  }

  it("shows the image over the native theme background and follows theme changes", () => {
    const view = item.view;
    const container = view.refs.imageContainer;
    view.element.style.setProperty("--app-background-color", "rgb(17, 34, 51)");
    expect(container.hasAttribute("background")).toBe(false);
    expect(getComputedStyle(container).backgroundColor).toBe("rgb(17, 34, 51)");
    expect(getComputedStyle(container).backgroundImage).toBe("none");
    view.element.style.setProperty("--app-background-color", "rgb(221, 238, 255)");
    expect(getComputedStyle(container).backgroundColor).toBe("rgb(221, 238, 255)");
  });

  it("stops toolbar context events before the image menu without invoking button actions", () => {
    const view = item.view;
    const imageMenu = jasmine.createSpy("image menu bubble");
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
    ].map((name) => spyOn(view, name));
    const zoom = view.zoom;
    const filePath = item.getPath();
    try {
      for (const button of view.refs.imageControls.querySelectorAll(".btn-group > .btn")) {
        expect(rightClick(button).defaultPrevented).toBe(true);
      }
      expect(rightClick(view.refs.imageControls.querySelector(".btn-group")).defaultPrevented).toBe(
        true,
      );
      expect(imageMenu).not.toHaveBeenCalled();
      for (const action of actions) expect(action).not.toHaveBeenCalled();
      expect(view.zoom).toBe(zoom);
      expect(item.getPath()).toBe(filePath);

      view.refs.zoomInButton.click();
      expect(view.zoomIn).toHaveBeenCalledTimes(1);
    } finally {
      view.element.removeEventListener("contextmenu", imageMenu);
    }
  });

  it("keeps ordinary image content context events available to the image menu", () => {
    const view = item.view;
    const imageMenu = jasmine.createSpy("image menu bubble").and.callFake((event) => {
      expect(event.defaultPrevented).toBe(false);
      event.stopPropagation();
    });
    view.element.addEventListener("contextmenu", imageMenu);
    try {
      expect(rightClick(view.refs.imageContainer).defaultPrevented).toBe(false);
      expect(imageMenu).toHaveBeenCalledTimes(1);
      const commands = lumine.contextMenu
        .templateForElement(view.refs.imageContainer)
        .map((row) => row.command);
      expect(commands).toContain("image-editor:copy-selection");
      expect(commands).toContain("image-editor:reload");
      expect(commands).toContain("pane:close");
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
    expect(down.defaultPrevented).toBe(true);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(document.activeElement).toBe(view.element);
    button.focus();
    button.click();
    expect(document.activeElement).toBe(button);
  });

  it("uses platform copy and history shortcuts on the image and leaves input editing native", async () => {
    const view = item.view;
    const modifier = process.platform === "darwin" ? "cmd" : "ctrl";
    await view.invertColors();
    await view.invertColors();
    await view.undo();

    const copy = spyOn(view, "copySelectionToClipboard");
    const undo = spyOn(view, "undo");
    const redo = spyOn(view, "redo");
    const key = (value, target, modifiers) => {
      const event = lumine.keymaps.constructor.buildKeydownEvent(value, { target, ...modifiers });
      lumine.keymaps.handleKeyboardEvent(event);
      return event;
    };

    for (const letter of ["c", "z", "y", "r"]) {
      expect(key(letter, view.element).defaultPrevented).toBe(false);
    }
    expect(copy).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
    expect(redo).not.toHaveBeenCalled();

    for (const [letter, shift] of [
      ["c", false],
      ["z", false],
      ["z", true],
      ["y", false],
    ]) {
      const modifiers = { [modifier]: true, shift };
      expect(key(letter, view.element, modifiers).defaultPrevented).toBe(true);
      expect(key(letter, view.refs.zoomInput, modifiers).defaultPrevented).toBe(false);
    }
    expect(copy).toHaveBeenCalledTimes(1);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(redo).toHaveBeenCalledTimes(2);
  });

  it("selects the zoom percentage on left-click and commits typed percentages with Enter", async () => {
    const view = item.view;
    const { zoomToFitButton: field, zoomInput: input } = view.refs;
    expect(input.getAttribute("aria-label")).toBe("Zoom percentage");
    expect(input.getAttribute("aria-haspopup")).toBe("menu");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.inputMode).toBe("decimal");
    view.zoomToCenterPoint(1.23456);
    await conditionPromise(() => input.value === "123%");
    view.element.focus();
    field.click();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(view.zoom).toBe(1.23456);

    for (const key of ["0", "numpad0", "a", "left", "c", "shift-q"]) {
      const event = lumine.keymaps.constructor.buildKeydownEvent(key, { target: input });
      lumine.keymaps.handleKeyboardEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(view.zoom).toBe(1.23456);
    expect(zoomInputKey(input, "Enter").defaultPrevented).toBe(true);
    expect(view.zoom).toBe(1.23456);
    expect(document.activeElement).toBe(view.element);

    for (const [entered, scale, displayed] of [
      ["125", 1.25, "125%"],
      ["87.5%", 0.875, "88%"],
      ["123,4%", 1.234, "123%"],
    ]) {
      input.focus();
      input.value = entered;
      expect(zoomInputKey(input, "Enter").defaultPrevented).toBe(true);
      expect(view.zoom).toBeCloseTo(scale, 10);
      expect(view.auto).toBe(false);
      expect(document.activeElement).toBe(view.element);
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
      expect(zoomInputKey(input, "Enter").defaultPrevented).toBe(true);
      expect(view.zoom).toBe(1.25);
      expect(input.value).toBe("125%");
      expect(document.activeElement).toBe(view.element);
    }

    input.focus();
    input.value = "200";
    expect(zoomInputKey(input, "Escape").defaultPrevented).toBe(true);
    expect(input.value).toBe("125%");
    expect(document.activeElement).toBe(view.element);

    const outside = document.createElement("input");
    jasmine.attachToDOM(outside);
    input.focus();
    input.value = "200";
    view.zoomToCenterPoint(1.5);
    await conditionPromise(() => view.renderedTransform?.zoom === 1.5);
    expect(input.value).toBe("200");
    outside.focus();
    expect(view.zoom).toBe(1.5);
    expect(input.value).toBe("150%");
    expect(document.activeElement).toBe(outside);
  });

  it("leaves each adaptive mode at the exact zoom and position with an untouched percentage", async () => {
    const view = item.view;
    const { zoomToFitButton: field, zoomInput: input } = view.refs;
    await view.resizeImage(1001, 901);
    await imageReady(1001, 901);
    for (const mode of ["auto", "fit-image", "fit-width"]) {
      lumine.commands.dispatch(view.element, "image-editor:set-zoom", { mode });
      await conditionPromise(() => view.renderedTransform?.zoom === view.zoom);
      expect(view.zoomMode).toBe(mode);
      view.translateX -= 30.25;
      view.translateY += 18.5;
      view.updateTransform({ immediate: true });
      const { zoom, translateX, translateY } = view;
      expect(Number.parseFloat(input.value) / 100).not.toBeCloseTo(zoom, 10);

      field.click();
      expect(document.activeElement).toBe(input);
      expect(zoomInputKey(input, "Enter").defaultPrevented).toBe(true);
      expect(view.auto).toBe(false);
      expect(view.zoomMode).toBeNull();
      expect(view.zoom).toBe(zoom);
      expect(view.translateX).toBe(translateX);
      expect(view.translateY).toBe(translateY);
      expect(document.activeElement).toBe(view.element);
    }
  });

  it("centers the image when middle-click enables Auto and leaves active Auto alone", async () => {
    const view = item.view;
    const { zoomToFitButton: field, zoomInput: input, image, imageContainer } = view.refs;
    const option = "image-editor.autoZoomLimit";
    const previous = lumine.config.get(option);
    lumine.config.set(option, true);
    const middleClick = (target, type) => {
      const options = { button: 1, bubbles: true, cancelable: true };
      const down = new MouseEvent("mousedown", options);
      target.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      const click = new MouseEvent(type, options);
      target.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      expect(view.zoomMode).toBe("auto");
      expect(view.zoom).toBe(1);
      expect(document.activeElement).toBe(view.element);
    };
    const moveOffCenter = () => {
      view.translateX -= 23.25;
      view.translateY += 34.5;
      view.updateTransform({ immediate: true });
    };
    const expectCentered = async () => {
      const x = (imageContainer.offsetWidth - image.naturalWidth * view.zoom) / 2;
      const y = (imageContainer.offsetHeight - image.naturalHeight * view.zoom) / 2;
      expect(view.translateX).toBe(x);
      expect(view.translateY).toBe(y);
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
      expect(view.auto).toBe(false);
      input.focus();
      middleClick(input, "click");
      await expectCentered();

      const center = spyOn(view, "centerImage").and.callThrough();
      expect(view.auto).toBe(true);
      middleClick(input, "auxclick");
      expect(center).not.toHaveBeenCalled();
      expect(view.transformFrame.pending).toBeFalse();
      await expectCentered();
    } finally {
      lumine.config.set(option, previous);
    }
  });

  it("smoothly zooms around the view center with wheel and fractional trackpad deltas over the scale", async () => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    view.resetZoom();
    await conditionPromise(() => view.renderedTransform?.zoom === 1);
    const zoom = spyOn(view, "zoomToCenterPoint").and.callThrough();
    expect(wheel(button, -40).defaultPrevented).toBe(true);
    expect(view.zoom).toBeCloseTo(Math.exp(0.08), 10);
    expect(zoom.calls.mostRecent().args[1]).toEqual({ smooth: true });
    expect(view.auto).toBe(false);
    wheel(button, 40);
    expect(view.zoom).toBeCloseTo(1, 10);
    wheel(button, -0.25);
    const expected = Math.exp(0.0005);
    expect(view.zoom).toBeCloseTo(expected, 10);
    await conditionPromise(() => view.renderedTransform?.zoom === view.zoom);
    expect(view.renderedTransform.zoom).toBeCloseTo(expected, 10);
  });

  it("normalizes line and page wheel deltas over the scale", () => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    const height = view.refs.imageContainer.clientHeight;
    expect(height).toBeGreaterThan(0);
    view.resetZoom();
    wheel(button, -2, { deltaMode: WheelEvent.DOM_DELTA_LINE });
    expect(view.zoom).toBeCloseTo(Math.exp(0.064), 10);
    view.resetZoom();
    wheel(button, 0.25, { deltaMode: WheelEvent.DOM_DELTA_PAGE });
    expect(view.zoom).toBeCloseTo(Math.exp(-height * 0.25 * 0.002), 10);
  });

  it("keeps scale wheel zoom independent of navigation settings, modifiers and focus", () => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    const previous = lumine.config.get("image-editor.switchZoomAndNavigation");
    const next = spyOn(view, "nextImage");
    const back = spyOn(view, "previousImage");
    const bubble = jasmine.createSpy("wheel bubble");
    view.element.addEventListener("wheel", bubble);
    try {
      for (const setting of [false, true]) {
        lumine.config.set("image-editor.switchZoomAndNavigation", setting);
        for (const options of [{}, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
          view.resetZoom();
          view.element.focus();
          expect(wheel(button, -30, options).defaultPrevented).toBe(true);
          expect(view.zoom).toBeCloseTo(Math.exp(0.06), 10);
          expect(document.activeElement).toBe(view.element);
        }
      }
      view.refs.zoomInput.focus();
      wheel(view.refs.zoomInput, 30);
      expect(document.activeElement).toBe(view.refs.zoomInput);
      expect(next).not.toHaveBeenCalled();
      expect(back).not.toHaveBeenCalled();
      expect(bubble).not.toHaveBeenCalled();
    } finally {
      lumine.config.set("image-editor.switchZoomAndNavigation", previous);
      view.element.removeEventListener("wheel", bubble);
    }
  });

  it("captures scale wheel events at zoom bounds and releases the listener on destruction", () => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    view.zoomToCenterPoint(view.zoomController.maxZoom);
    expect(wheel(button, -100).defaultPrevented).toBe(true);
    expect(view.zoom).toBe(view.zoomController.maxZoom);
    view.zoomToCenterPoint(view.zoomController.minZoom);
    expect(wheel(button, 100).defaultPrevented).toBe(true);
    expect(view.zoom).toBe(view.zoomController.minZoom);
    const zoom = spyOn(view, "zoomToCenterPoint").and.callThrough();
    item.destroy();
    item = null;
    expect(wheel(button, -100).defaultPrevented).toBe(false);
    expect(zoom).not.toHaveBeenCalled();
  });

  it("ignores scale wheel events without vertical movement, loading images and already handled events", () => {
    const view = item.view;
    const button = view.refs.zoomToFitButton;
    const zoom = spyOn(view, "zoomToCenterPoint").and.callThrough();
    expect(wheel(button, 0, { deltaX: 30 }).defaultPrevented).toBe(false);
    view.loaded = false;
    expect(wheel(button, -30).defaultPrevented).toBe(false);
    view.loaded = true;
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -30 });
    event.preventDefault();
    button.dispatchEvent(event);
    expect(zoom).not.toHaveBeenCalled();
  });

  it("ignores inactive counter wheel events and removes its listener when the view is destroyed", () => {
    const view = item.view;
    const input = view.refs.imagePositionInput;
    const count = view.refs.imagePositionCount;
    const next = spyOn(view, "nextImage");
    const previous = spyOn(view, "previousImage");
    expect(wheel(count, 0, { deltaX: 30 }).defaultPrevented).toBe(false);
    view.loaded = false;
    expect(wheel(count, 30).defaultPrevented).toBe(false);
    view.loaded = true;
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -30 });
    event.preventDefault();
    input.dispatchEvent(event);
    item.destroy();
    item = null;
    expect(wheel(count, 30).defaultPrevented).toBe(false);
    expect(next).not.toHaveBeenCalled();
    expect(previous).not.toHaveBeenCalled();
  });

  it("opens zoom presets through the shared menu and dispatches the selected scale", async () => {
    const view = item.view;
    const input = view.refs.zoomInput;
    view.resetZoom();
    const showPopup = spyOn(lumine.menu, "showPopup").and.callThrough();
    rightClick(input);
    const menu = view.zoomMenu;
    expect(menu).not.toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("true");
    const rows = [...menu.element.querySelectorAll('[role="menuitemradio"]')];
    const labels = rows.map((row) => row.querySelector(".menu-item-name").textContent.trim());
    expect(labels).toEqual([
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
    expect(hundred.getAttribute("aria-checked")).toBe("true");
    expect(hundred.querySelector(".menu-item-keystroke").textContent).toBe("0");
    const hundredPreset = showPopup.calls
      .mostRecent()
      .args[0].template.find((row) => row.label === "100%");
    expect(hundredPreset.command).toBe("image-editor:zoom-100");
    expect(hundredPreset.commandDetail).toBeUndefined();
    rows[labels.indexOf("150%")].click();
    await conditionPromise(() => menu.closed);
    expect(view.zoom).toBe(1.5);
    expect(view.auto).toBe(false);
    expect(view.zoomMenu).toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(view.element);

    rightClick(view.refs.zoomToFitButton);
    const hundredMenu = view.zoomMenu;
    const resetZoom = spyOn(view, "resetZoom").and.callThrough();
    [...hundredMenu.element.querySelectorAll('[role="menuitemradio"]')]
      .find((row) => row.querySelector(".menu-item-name").textContent.trim() === "100%")
      .click();
    await conditionPromise(() => hundredMenu.closed);
    expect(resetZoom).toHaveBeenCalledTimes(1);
    expect(view.zoom).toBe(1);
    expect(view.auto).toBe(false);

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
    expect(view.zoomMenu).not.toBeNull();
    view.zoomMenu.close({ cancelled: true });
    expect(document.activeElement).toBe(input);

    openFromKeyboard();
    const keyboardMenu = view.zoomMenu;
    [...keyboardMenu.element.querySelectorAll('[role="menuitemradio"]')]
      .find((row) => row.querySelector(".menu-item-name").textContent.trim() === "125%")
      .click();
    await conditionPromise(() => keyboardMenu.closed && input.value === "125%");
    expect(document.activeElement).toBe(input);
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
        expect(view.zoom).toBe(expected);
        expect(view.auto).toBe(true);
      }
      lumine.commands.dispatch(view.element, "image-editor:zoom-100");
      expect(view.zoom).toBe(1);
      expect(view.auto).toBe(false);
      lumine.commands.dispatch(view.element, "image-editor:set-zoom", { scale: -1 });
      expect(view.zoom).toBe(1);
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
    expect(view.zoomMode).toBe("auto");
    expect(view.zoom).toBe(1);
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
    expect(view.refs.image.src).toBe(originalSource);
    expect(view.historyManager.length).toBe(historyLength);
    expect(document.body.contains(backdrop)).toBe(false);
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
    expect(view.zoomMode).toBe("auto");
    expect(button.classList.contains("selected")).toBe(true);
    key("f");
    expect(view.zoomMode).toBe("fit-image");
    expect(view.zoom).toBe(1.5);
    expect(button.classList.contains("selected")).toBe(false);
    const fit = getComputedStyle(button).backgroundColor;
    height = 200;
    view.element.style.height = "750px";
    await conditionPromise(() => view.zoom === 1);
    expect(view.zoomMode).toBe("fit-image");
    rightClick(button);
    const checkedRows = [...view.zoomMenu.element.querySelectorAll('[aria-checked="true"]')];
    expect(
      checkedRows.map((row) => row.querySelector(".menu-item-name").textContent.trim()),
    ).toEqual(["Fit to View"]);
    view.zoomMenu.close({ cancelled: true });
    key("w");
    expect(view.zoomMode).toBe("fit-width");
    expect(view.zoom).toBe(4);
    const fitWidth = getComputedStyle(button).backgroundColor;
    expect(fitWidth).not.toBe(fit);
    expect(fitWidth).not.toBe(manual);
    expect(fit).not.toBe(manual);
    width = 250;
    view.element.style.width = "900px";
    await conditionPromise(() => view.zoom === 2.5);
    expect(view.zoomMode).toBe("fit-width");
    key("0");
    expect(view.zoomMode).toBeNull();
    expect(view.zoom).toBe(1);
    expect(getComputedStyle(button).backgroundColor).toBe(manual);
    expect(button.classList.contains("selected")).toBe(false);
    view.zoomToCenterPoint(1.25);
    key("numpad0");
    expect(view.zoom).toBe(1);
    expect(view.zoomMode).toBeNull();
  });

  it("routes modifier zoom shortcuts to Lumine's window while the image or its input has focus", () => {
    const view = item.view;
    const modifier = process.platform === "darwin" ? "cmd" : "ctrl";
    const ownerWindow = lumine.workspace.getWindowForElement(view.element);
    const zoomIn = spyOn(ownerWindow, "zoomIn");
    const zoomOut = spyOn(ownerWindow, "zoomOut");
    const resetZoom = spyOn(ownerWindow, "resetZoom");
    view.zoomToCenterPoint(1.25);

    for (const target of [view.element, view.refs.zoomInput]) {
      for (const value of ["+", "=", "-", "_", "0", "numpad0"]) {
        const event = lumine.keymaps.constructor.buildKeydownEvent(value, {
          target,
          [modifier]: true,
        });
        lumine.keymaps.handleKeyboardEvent(event);
        expect(event.defaultPrevented).toBe(true);
      }
    }
    expect(zoomIn).toHaveBeenCalledTimes(4);
    expect(zoomOut).toHaveBeenCalledTimes(4);
    expect(resetZoom).toHaveBeenCalledTimes(4);
    expect(view.zoom).toBe(1.25);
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
    expect(view.zoom).toBeCloseTo(1.1, 10);
    view.refs.zoomOutButton.click();
    expect(view.zoom).toBeCloseTo(1, 10);
    key("+");
    expect(view.zoom).toBeCloseTo(1.1, 10);
    key("-");
    expect(view.zoom).toBeCloseTo(1, 10);

    for (const expected of [1.25, 1.5, 2, 3, 4, 4]) {
      step("next");
      expect(view.zoom).toBe(expected);
    }
    await conditionPromise(() => view.renderedTransform?.zoom === 4);
    for (const expected of [3, 2, 1.5, 1.25, 1, 0.75, 0.5, 0.5]) {
      step("previous");
      expect(view.zoom).toBe(expected);
    }
    await conditionPromise(() => view.renderedTransform?.zoom === 0.5);
    view.zoomToCenterPoint(0.73);
    step("next");
    expect(view.zoom).toBe(0.75);
    view.zoomToCenterPoint(0.73);
    step("previous");
    expect(view.zoom).toBe(0.5);
    view.zoomToCenterPoint(1.25 + 1e-10);
    step("previous");
    expect(view.zoom).toBe(1);
    expect(view.auto).toBe(false);

    view.zoomToCenterPoint(1.23456);
    await conditionPromise(() => view.renderedTransform?.zoom === 1.23456);
    expect(view.refs.zoomInput.value).toBe("123%");
    expect(view.zoomController.getZoomPercentage()).toBe("123%");
    expect(view.zoom).toBe(1.23456);
  });

  it("removes the toolbar context listener when its view is destroyed", () => {
    const controls = item.view.refs.imageControls;
    const button = item.view.refs.zoomInButton;
    expect(rightClick(button).defaultPrevented).toBe(true);
    item.destroy();
    item = null;
    expect(rightClick(button).defaultPrevented).toBe(false);
    const bubble = jasmine.createSpy("detached controls bubble");
    controls.addEventListener("contextmenu", bubble);
    try {
      rightClick(button);
      expect(bubble).toHaveBeenCalledTimes(1);
    } finally {
      controls.removeEventListener("contextmenu", bubble);
    }
  });
});
