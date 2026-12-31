"use strict";

// Run against a fresh drive.js profile. See benchmark/README.md.
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { parseArgs } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

async function install(home, expected, createSession) {
  function check(ok, message) {
    if (!ok) throw new Error(message);
  }
  check(
    process.env.LUMINE_HOME === home && process.env.LUMINE_DISABLE_WINDOW_STATE_PERSISTENCE === "1",
    "Expected an isolated drive.js home",
  );
  const items = lumine.workspace.getCenter().getPaneItems();
  check(
    !window.imageBench &&
      items.every(
        (item) => !item.getPath?.() && (item.isEmpty?.() || item.constructor.name === "AboutView"),
      ),
    "Expected an empty window",
  );
  const pack = lumine.packages.getActivePackage("image-editor");
  const real = require("node:fs").realpathSync.native;
  check(pack && real(pack.path) === real(expected), "Wrong image-editor checkout");
  const frame = () => new Promise(requestAnimationFrame);
  const now = () => performance.now();
  const round = (n) => Number(n.toFixed(3));
  const stats = (values) => {
    check(values.length > 0, "No samples");
    const sorted = values.toSorted((a, b) => a - b);
    const q = (f) => round(sorted[Math.ceil(sorted.length * f) - 1]);
    return { count: values.length, median: q(0.5), p95: q(0.95), worst: q(1) };
  };
  async function until(predicate, label) {
    const start = now();
    while (!predicate()) {
      check(now() - start < 15000, label);
      await frame();
    }
  }
  const stamps = [];
  for (let i = 0; i < 41; i++) stamps.push(await frame());
  const cadence = stats(stamps.slice(1).map((t, i) => t - stamps[i])).median;
  const focused = () => document.hasFocus() && document.visibilityState === "visible";
  check(focused(), "Keep the benchmark window visible and focused");
  const files = require("node:fs").promises;
  let item, view, stop, fixturePath;
  async function close() {
    stop?.();
    const watched = item?.file;
    item?.destroy();
    item = view = stop = null;
    if (fixturePath) {
      await watched?.closed;
      await files.unlink(fixturePath);
      fixturePath = null;
    }
  }
  function fixture(width, seed = 0) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = (width * 9) / 16;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#123456";
    ctx.fillRect(0, 0, width, canvas.height);
    ctx.fillStyle = "#fcda71";
    for (let y = 0; y < canvas.height; y += 120)
      for (let x = 0; x < width; x += 120) ctx.fillRect(x + 12, y + 12, 88, 68);
    if (seed) {
      ctx.fillStyle = `rgb(${seed & 255}, ${seed >> 8}, 127)`;
      ctx.fillRect(0, 0, 8, 8);
    }
    const url = canvas.toDataURL();
    canvas.width = 0;
    return url;
  }
  async function open(width, source, measure = false) {
    await close();
    const url = fixture(width);
    const id = crypto.randomUUID();
    if (source === "file") {
      const file = require("node:path").join(home, `open-${id}.png`);
      await files.writeFile(file, Buffer.from(url.split(",")[1], "base64"), { flag: "wx" });
      fixturePath = file;
    }
    let paint, observer, timing, start;
    try {
      if (measure) {
        // Keep encoding and the fixture canvas's GPU resource release outside the sample.
        for (let i = 0; i < 20; i++) await frame();
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.identifier === id && entry.renderTime) paint ??= entry.renderTime;
          }
        });
        observer.observe({ type: "element" });
        timing = frames(await frame());
        stop = timing.cancel;
        start = now();
      }
      item = fixturePath
        ? await lumine.workspace.open(fixturePath)
        : await pack.mainModule.openFromDataUrl(url, "Image benchmark");
      view = item.view;
      if (measure) view.refs.image.setAttribute("elementtiming", id);
      await until(() => view.loaded && view.refs.image.complete, "image load");
      check(view.refs.image.naturalWidth === width, "wrong fixture size");
      if (!measure) {
        await frame();
        return;
      }
      const readyMs = round(now() - start);
      // The first composite can stall animation callbacks after the image is ready.
      const readyFrame = timing.count();
      for (let i = 0; i < 20; i++) await frame();
      const result = timing.result();
      const tail = timing.result(readyFrame);
      await until(() => paint, "image presentation");
      check(focused() && lumine.workspace.getActivePaneItem() === item, "Lost focus or item");
      return { op: "open", source, readyMs, paintMs: round(paint - start), ...result, tail };
    } finally {
      observer?.disconnect();
      if (measure) await close();
    }
  }
  function frames(first) {
    const gaps = [];
    let last = first;
    let id = requestAnimationFrame(tick);
    function tick(time) {
      gaps.push(time - last);
      last = time;
      id = requestAnimationFrame(tick);
    }
    const cancel = () => cancelAnimationFrame(id);
    return {
      cancel,
      count: () => gaps.length,
      result(from = 0) {
        cancel();
        const samples = gaps.slice(from);
        return {
          frameMs: stats(samples),
          missed: samples.reduce((sum, n) => sum + Math.max(0, Math.round(n / cadence) - 1), 0),
        };
      },
    };
  }
  let finish;
  async function begin(op) {
    view.hideSelection();
    view.zoomToFit({ immediate: true });
    const { imageContainer, image } = view.refs;
    const rect = imageContainer.getBoundingClientRect();
    check(rect.width > 240 && rect.height > 200 && focused(), "Image must be visible");
    const center = {
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
    };
    const pan = op === "pan";
    const start = view.renderedTransform;
    const pending = [];
    const latency = [];
    let anchor, initial, last, lastRender, lastInput;
    let drift = 0;
    let updates = 0;
    const track = (event) => {
      lastInput = event.timeStamp;
      pending.push(lastInput);
    };
    const ctrl = new AbortController();
    const on = (name, fn) =>
      imageContainer.addEventListener(name, fn, { capture: true, signal: ctrl.signal });
    if (pan) {
      on("mousedown", (e) => {
        if (e.button === 2 && e.isTrusted) initial = e;
      });
      const move = (e) => {
        if (!initial || !e.isTrusted || (e.type === "mousemove" && !(e.buttons & 2))) return;
        last = e;
        if (Math.abs(e.clientX - initial.clientX) + Math.abs(e.clientY - initial.clientY) > 5)
          track(e);
      };
      on("mousemove", move);
      on("mouseup", move);
    } else {
      on("wheel", (e) => {
        if (!e.isTrusted) return;
        const { translateX, translateY, zoom } = view.renderedTransform;
        const x = e.clientX - rect.left,
          y = e.clientY - rect.top;
        anchor = { x, y, u: (x - translateX) / zoom, v: (y - translateY) / zoom };
        track(e);
      });
    }
    // Read the published inline transform without forcing layout in the timed loop.
    const changes = new MutationObserver(() => {
      lastRender = now();
      for (const sent of pending) latency.push(lastRender - sent);
      pending.length = 0;
      updates++;
      if (anchor) {
        const m = new DOMMatrix(image.style.transform);
        drift = Math.max(
          drift,
          Math.hypot(m.e + anchor.u * m.a - anchor.x, m.f + anchor.v * m.d - anchor.y),
        );
      }
    });
    changes.observe(image, { attributes: true, attributeFilter: ["style"] });
    const timing = frames(await frame());
    stop = () => {
      ctrl.abort();
      changes.disconnect();
      timing.cancel();
    };
    finish = async () => {
      await frame();
      await until(() => !view.transformFrame.pending, "gesture did not settle");
      await frame();
      stop();
      check(
        focused() && lumine.workspace.getActivePaneItem() === item,
        "Lost active window or item",
      );
      const matrix = new DOMMatrix(getComputedStyle(image).transform);
      check(
        Math.abs(matrix.a - view.zoom) < 0.0001 &&
          Math.abs(matrix.e - view.translateX) < 0.05 &&
          Math.abs(matrix.f - view.translateY) < 0.05,
        "Stale transform",
      );
      if (pan) {
        check(last?.type === "mouseup" && !view.mouseHandler.drag, "Pan did not end");
        drift = Math.hypot(
          view.translateX - start.translateX - (last.clientX - initial.clientX),
          view.translateY - start.translateY - (last.clientY - initial.clientY),
        );
      } else {
        check(latency.length + pending.length === 24, "Lost wheel input");
        check(Math.abs(view.zoom - start.zoom) < 1e-6, "Unbalanced zoom reversal");
      }
      return {
        op,
        ...timing.result(),
        updates,
        inputToTransformMs: stats(latency),
        lastInputToRestMs: round(lastRender - lastInput),
        unanswered: pending.length,
        errorPx: round(drift),
        zoom: round(view.zoom),
      };
    };
    return {
      ...center,
      dx: Math.floor(rect.width * 0.23),
      dy: Math.floor(rect.height * 0.17),
      modifiers: lumine.config.get("image-editor.switchZoomAndNavigation") ? 2 : 0,
    };
  }
  async function filters(partial) {
    const results = [];
    if (partial) {
      view.selectionStartImg = { x: 8, y: 8 };
      view.selectionEndImg = { x: 1032, y: 1032 };
      view.setSelectionVisibility(true);
      view.updateSelectionBox();
    } else await view.selectAll();
    const pixel = document.createElement("canvas");
    pixel.width = pixel.height = 1;
    const ctx = pixel.getContext("2d", { willReadFrequently: true });
    for (const [name, expectedPixel, ...args] of [
      ["invertColors", "237,203,169,255"],
      ["invertColors", "18,52,86,255"],
      ["applySaturation", "11,54,96,255", 25],
      ["sharpenImage", "0,0,102,255", 0.7],
    ]) {
      const revision = item.document.pixelRevision;
      const timing = frames(await frame());
      stop = timing.cancel;
      const t = now();
      const done = view[name](...args);
      const syncMs = round(now() - t);
      await done;
      const displayMs = round(now() - t);
      await frame();
      const sample = timing.result();
      check(
        item.document.pixelRevision === revision + 1 &&
          view.refs.image.complete &&
          view.selectionVisible &&
          focused(),
        "Missing filter result",
      );
      // The pixel immediately left of a yellow square changes during sharpening.
      ctx.drawImage(view.refs.image, 11, 12, 1, 1, 0, 0, 1, 1);
      check(ctx.getImageData(0, 0, 1, 1).data.join() === expectedPixel, "Incorrect filter pixels");
      if (partial) {
        ctx.drawImage(view.refs.image, 7, 12, 1, 1, 0, 0, 1, 1);
        check(ctx.getImageData(0, 0, 1, 1).data.join() === "18,52,86,255", "Outside selection");
      }
      results.push({ name, syncMs, displayMs, ...sample });
    }
    const t = now();
    await Promise.all(view.historyManager.history.map((e) => e.ready));
    const historyTailMs = round(now() - t);
    const history = view.historyManager.history.map(({ blob }) => ({
      bytes: blob.size,
      type: blob.type,
      shared: blob === item.document.pixelBlob,
    }));
    return { op: "filters", partial, results, historyTailMs, history };
  }
  window.imageBench = {
    session: createSession?.({ pack, frame, fixture, until, check, focused }),
    open,
    begin,
    finish: () => finish(),
    filters,
    async dispose() {
      this.session?.closeBatch();
      delete window.imageBench;
      await close();
    },
  };
  return {
    electron: process.versions.electron,
    packages: lumine.packages.getActivePackages().length,
    theme: lumine.themes.getActiveThemeNames(),
    viewport: [innerWidth, innerHeight],
    scale: devicePixelRatio,
    softWrap: lumine.config.get("editor.softWrap"),
    focused: focused(),
    cadenceMs: cadence,
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
  };
}

function cpuSample() {
  let idle = 0,
    total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    for (const n of Object.values(times)) total += n;
  }
  return { idle, total };
}

async function main() {
  const { values } = parseArgs({
    options: {
      home: { type: "string" },
      port: { type: "string" },
      package: { type: "string" },
      filters: { type: "boolean" },
      stress: { type: "boolean" },
      "retain-items": { type: "boolean" },
      rounds: { type: "string" },
      tabs: { type: "string" },
      partial: { type: "boolean" },
      open: { type: "boolean" },
      source: { type: "string" },
      "deep-zoom": { type: "boolean" },
      "8k": { type: "boolean" },
      layout: { type: "boolean" },
      check: { type: "boolean" },
    },
  });
  const port = Number(values.port);
  const rounds = Number(values.rounds ?? 6);
  const tabs = Number(values.tabs ?? 12);
  if (
    !Number.isInteger(rounds) ||
    rounds < 1 ||
    rounds > 100 ||
    !Number.isInteger(tabs) ||
    tabs < 2 ||
    tabs > 32
  )
    throw new Error("Use 1–100 rounds and 2–32 tabs");
  if (!values.stress && (values.rounds || values.tabs || values["retain-items"]))
    throw new Error("--rounds, --tabs and --retain-items require --stress");
  if (
    values.stress &&
    (values.filters ||
      values.open ||
      values.layout ||
      values.check ||
      values.source ||
      values["deep-zoom"])
  )
    throw new Error("Run --stress separately from timed workloads");
  if (values.partial && !values.filters) throw new Error("--partial requires --filters");
  if (values.source != null && !["file", "data"].includes(values.source))
    throw new Error("Use --source file or --source data");
  if (values["deep-zoom"] && (values.open || values.filters))
    throw new Error("--deep-zoom requires the gesture pass");
  if (values.open && (values.filters || values.check || values.layout))
    throw new Error("Run --open separately from gestures and filters");
  if (!values.home || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Specify --home and --port for an isolated drive.js window");
  const home = path.resolve(values.home);
  const root = path.resolve(values.package ?? path.join(__dirname, ".."));
  const core = path.resolve(
    process.env.LUMINE_RESOURCE_PATH ?? path.resolve(__dirname, "../../lumine"),
  );
  const hash = createHash("sha256");
  for (const dir of ["lib", "styles"]) {
    for (const name of fs.readdirSync(path.join(root, dir)).sort()) {
      if (/\.(css|js)$/.test(name))
        hash.update(name).update(fs.readFileSync(path.join(root, dir, name)));
    }
  }
  const { connect } = require(path.join(core, "script/drive"));
  const client = await connect({ port, requireLoadedPage: true });
  const call = (name, ...args) =>
    client.evaluate(`window.imageBench.${name}(...${JSON.stringify(args)})`);
  let installed = false;
  try {
    const stress = values.stress && require("./stress");
    const metadata = await client.evaluate(
      `(${install})(...${JSON.stringify([home, root])}, ${stress ? stress.createSession : "null"})`,
    );
    installed = true;
    const reverseEvery = values["deep-zoom"] ? 12 : 4;
    console.log(
      JSON.stringify({ ...metadata, reverseEvery, source: hash.digest("hex").slice(0, 16) }),
    );
    const before = cpuSample();
    if (stress)
      return await stress.run(
        client,
        rounds,
        tabs,
        values["8k"] ? 7680 : 3840,
        !!values["retain-items"],
      );
    if (values.layout) await client.send("Performance.enable");
    const metrics = async () => {
      const { metrics } = await client.send("Performance.getMetrics");
      return Object.fromEntries(metrics.map((m) => [m.name, m.value]));
    };
    const widths = values["8k"] ? [7680] : values.filters ? [3840] : [3840, 7680];
    for (const width of widths) {
      if (values.open) {
        for (const source of values.source ? [values.source] : ["file", "data"])
          console.log(JSON.stringify({ width, ...(await call("open", width, source, true)) }));
        continue;
      }
      const source = values.source ?? "data";
      await call("open", width, source);
      if (values.filters) {
        console.log(
          JSON.stringify({ width, source, ...(await call("filters", !!values.partial)) }),
        );
        continue;
      }
      for (const op of ["zoom", "pan"]) {
        const start = values.layout && (await metrics());
        const { x, y, dx, dy, modifiers } = await call("begin", op);
        const mouse = (type, opts = {}) =>
          client.send("Input.dispatchMouseEvent", { type, x, y, ...opts });
        await mouse("mouseMoved");
        if (op === "zoom") {
          for (let i = 0; i < 24; i++) {
            const sign = Math.floor(i / reverseEvery) % 2 === 0 ? -1 : 1;
            await mouse("mouseWheel", {
              x: x + Math.round(dx * Math.sin(i / 3)),
              y: y + Math.round(dy * Math.cos(i / 3)),
              modifiers,
              deltaX: 0,
              deltaY: sign * 100,
            });
            await delay(12);
          }
        } else {
          await mouse("mousePressed", { button: "right", buttons: 2, clickCount: 1 });
          try {
            await mouse("mouseMoved", { x: x + 2, buttons: 2, button: "right" });
            for (let i = 1; i <= 24; i++) {
              await delay(12);
              await mouse("mouseMoved", {
                x: x + Math.round(dx * Math.sin(i / 4)),
                y: y + Math.round(dy * Math.sin(i / 6)),
                buttons: 2,
                button: "right",
              });
            }
          } finally {
            await mouse("mouseReleased", {
              x: x + 9,
              y: y - 12,
              buttons: 0,
              button: "right",
              clickCount: 1,
            });
          }
        }
        const result = await call("finish");
        if (start) {
          const end = await metrics();
          result.layouts = end.LayoutCount - start.LayoutCount;
          result.layoutMs = Number(((end.LayoutDuration - start.LayoutDuration) * 1000).toFixed(2));
          result.styleMs = Number(
            ((end.RecalcStyleDuration - start.RecalcStyleDuration) * 1000).toFixed(2),
          );
        }
        console.log(JSON.stringify({ width, source, ...result }));
        if (values.check && (result.errorPx > 0.05 || result.unanswered))
          throw new Error(
            `${op} drift ${result.errorPx}px, ${result.unanswered} unanswered events`,
          );
      }
    }
    const after = cpuSample();
    const busy = 1 - (after.idle - before.idle) / (after.total - before.total);
    console.log(JSON.stringify({ systemCpuPercent: Math.round(busy * 1000) / 10 }));
  } finally {
    try {
      if (installed) await call("dispose");
    } finally {
      client.close();
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
