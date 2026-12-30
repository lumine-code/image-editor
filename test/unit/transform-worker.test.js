const { test } = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const TransformWorker = require("../../lib/transform-worker");
const { filterPixels, filterRegion, transformPixels } = require("../../lib/transform-worker-entry");
const filters = require("../../lib/filters");

test("full-frame filters use the same RGBA bytes and parameters as the renderer", () => {
  const width = 17;
  const height = 37;
  for (const [name, ...args] of [
    ["applySharpenKernel", width, height, 0.7],
    ["applyGrayscaleAmount", 43],
    ["invertColors"],
    ["applySepia"],
    ["applyBrightnessContrast", 12, -18],
    ["applySaturation", 31],
    ["applyHueShift", -75],
    ["applyPosterize", 6],
    ["autoAdjustColors"],
  ]) {
    const data = Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => (i * 43) % 219);
    const pixels = new Uint32Array(data.slice().buffer);
    filters[name]({ data, width, height }, ...args);
    filterPixels({ pixels, width, height }, [name, ...args]);
    assert.deepEqual(new Uint8ClampedArray(pixels.buffer), data, name);
  }
});

test("rectangular filters keep the source stride and isolate kernel and histogram inputs", () => {
  const width = 17;
  const height = 11;
  for (const area of [
    { left: 3, top: 2, width: 7, height: 6 },
    { left: 0, top: 3, width, height: 7 },
    { left: 16, top: 10, width: 1, height: 1 },
  ]) {
    for (const [name, ...args] of [
      ["applySharpenKernel", area.width, area.height, 0.7],
      ["invertColors"],
      ["autoAdjustColors"],
    ]) {
      const pixels = Uint32Array.from({ length: width * height }, (_, i) => i * 0x1345971);
      const expected = pixels.slice();
      const indices = Array.from(
        { length: area.width * area.height },
        (_, i) => (area.top + Math.floor(i / area.width)) * width + area.left + (i % area.width),
      );
      const region = Uint32Array.from(indices, (i) => pixels[i]);
      filters[name](
        { data: new Uint8ClampedArray(region.buffer), width: area.width, height: area.height },
        ...args,
      );
      indices.forEach((offset, i) => (expected[offset] = region[i]));
      const ctx = {
        getImageData(left, top, w, h) {
          assert.deepEqual({ left, top, width: w, height: h }, area);
          const input = Uint32Array.from(indices, (i) => pixels[i]);
          return { data: new Uint8ClampedArray(input.buffer) };
        },
        putImageData(image, left, top) {
          assert.equal(left, area.left);
          assert.equal(top, area.top);
          const output = new Uint32Array(image.data.buffer);
          indices.forEach((offset, i) => (pixels[offset] = output[i]));
        },
      };
      filterRegion(ctx, area, [name, ...args]);
      assert.deepEqual(pixels, expected, name);
    }
  }
});

test("the image worker rejects unknown filters and internal row helpers", () => {
  for (const name of ["constructor", "applySharpenKernelRows", "unknown"])
    assert.throws(() => filterPixels({}, [name]), /Unknown image filter/);
});

test("moves complete pixels across tile boundaries and partial rows", () => {
  for (const [width, height] of [
    [1, 1],
    [1, 33],
    [37, 1],
    [32, 64],
    [73, 35],
    [127, 7],
    [128, 8],
    [129, 9],
    [257, 17],
  ]) {
    const source = Uint32Array.from({ length: width * height }, (_, i) => 0x80a50000 + i);
    for (const [operation, degrees, coordinates] of [
      ["rotateImage", 90, (x, y) => [height - 1 - y, x]],
      ["rotateImage", -90, (x, y) => [y, width - 1 - x]],
      ["rotateImage", 180, (x, y) => [width - 1 - x, height - 1 - y]],
      ["rotateImage", 360, (x, y) => [x, y]],
      ["flipHorizontal", undefined, (x, y) => [width - 1 - x, y]],
      ["flipVertical", undefined, (x, y) => [x, height - 1 - y]],
    ]) {
      const output = transformPixels(source.slice(), width, height, operation, degrees);
      const swap = Math.abs(degrees) === 90;
      assert.equal(output.width, swap ? height : width);
      assert.equal(output.height, swap ? width : height);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const [u, v] = coordinates(x, y);
          assert.equal(output.pixels[v * output.width + u], source[y * width + x]);
        }
      }
    }
  }
});

function setup(t, { timers = true } = {}) {
  if (timers) t.mock.timers.enable({ apis: ["setTimeout"] });
  const workers = [];
  const bitmap = () => ({ close: t.mock.fn() });
  const client = new TransformWorker({
    startupTimeoutMs: 100,
    timeoutMs: 20,
    idleMs: 50,
    createWorker() {
      const worker = new EventTarget();
      worker.postMessage = t.mock.fn();
      worker.terminate = t.mock.fn();
      worker.reply = (data) => worker.dispatchEvent(new MessageEvent("message", { data }));
      workers.push(worker);
      return worker;
    },
  });
  t.after(() => client.dispose());
  const run = (signal = new AbortController().signal) =>
    client.run({ bitmap: bitmap(), name: "flipHorizontal", args: [] }, signal);
  return { client, workers, bitmap, run, tick: (ms) => t.mock.timers.tick(ms) };
}

test("bounds idle pixels across documents and never evicts an active request", async (t) => {
  const first = setup(t);
  const second = setup(t, { timers: false });
  const third = setup(t, { timers: false });
  const cold = async (fixture, bytes) => {
    const job = fixture.run();
    const worker = fixture.workers.at(-1);
    worker.reply("ready");
    const limit = worker.postMessage.mock.calls[0].arguments[0].cacheLimit;
    assert.ok(bytes <= limit);
    worker.reply({ output: fixture.bitmap(), cachedBytes: bytes });
    await job;
    return worker;
  };
  const small = 3840 * 2160 * 4;
  const large = 7680 * 4320 * 4;
  const a = await cold(first, small);
  const b = await cold(second, small);
  const active = first.run();
  const c = await cold(third, large);
  assert.equal(a.terminate.mock.callCount(), 0);
  assert.equal(b.terminate.mock.callCount(), 1);
  a.reply({ output: first.bitmap(), cachedBytes: small });
  await active;
  assert.equal(c.terminate.mock.callCount(), 1);
  const next = await cold(second, large);
  assert.equal(a.terminate.mock.callCount(), 1);
  assert.ok(next !== b, "restart the evicted worker");
  first.tick(50);
  assert.equal(next.terminate.mock.callCount(), 1);
});

test("transfers a cold bitmap, reuses the worker and retires it only while idle", async (t) => {
  const { client, workers, bitmap, tick } = setup(t);
  const controller = new AbortController();
  const input = bitmap();
  const cold = client.run(
    { bitmap: input, name: "rotateImage", args: [90], initial: true },
    controller.signal,
  );
  const [worker] = workers;
  const [request, transfer] = worker.postMessage.mock.calls[0].arguments;
  assert.equal(request.bitmap, input);
  assert.deepEqual(transfer, [input]);
  tick(99);
  worker.reply("ready");
  tick(19);
  const result = { output: bitmap(), original: bitmap() };
  worker.reply(result);
  assert.deepEqual(await cold, result);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  tick(49);
  const blob = new Blob(["pixels"]);
  const warm = client.run({ blob, name: "flipVertical", args: [] }, new AbortController().signal);
  controller.abort();
  tick(19);
  assert.equal(workers.length, 1);
  assert.equal(worker.postMessage.mock.callCount(), 2);
  const [second, transfers] = worker.postMessage.mock.calls[1].arguments;
  assert.equal(second.blob, blob);
  assert.deepEqual(transfers, []);
  const output = bitmap();
  worker.reply({ output });
  assert.equal((await warm).output, output);
  assert.equal(output.close.mock.callCount(), 0);
  tick(49);
  assert.equal(worker.terminate.mock.callCount(), 0);
  tick(1);
  assert.equal(worker.terminate.mock.callCount(), 1);
});

test("starts the worker before capture and transfers the bitmap only when available", async (t) => {
  const { client, workers, bitmap, tick } = setup(t);
  const capture = Promise.withResolvers();
  const job = client.run(
    {
      capture() {
        assert.equal(workers.length, 1);
        return capture.promise;
      },
    },
    new AbortController().signal,
  );
  const [worker] = workers;
  assert.equal(worker.postMessage.mock.callCount(), 0);
  tick(90);
  worker.reply("ready");
  const input = bitmap();
  capture.resolve(input);
  await capture.promise;
  const [request, transfer] = worker.postMessage.mock.calls[0].arguments;
  assert.equal(request.capture, undefined);
  assert.ok(request.bitmap === input && transfer[0] === input);
  worker.reply({ output: bitmap() });
  await job;
});

test("releases late pixels and ignores old capture errors after cancellation", async (t) => {
  const { client, workers, bitmap, run } = setup(t);
  for (const fail of [false, true]) {
    const capture = Promise.withResolvers();
    const controller = new AbortController();
    const job = client.run({ capture: () => capture.promise }, controller.signal);
    const old = workers.at(-1);
    const sent = old.postMessage.mock.callCount();
    controller.abort();
    await assert.rejects(job, { name: "AbortError" });
    const next = run();
    const worker = workers.at(-1);
    const late = bitmap();
    if (fail) capture.reject(new Error("Late failure"));
    else capture.resolve(late);
    await Promise.allSettled([capture.promise]);
    assert.equal(late.close.mock.callCount(), fail ? 0 : 1);
    assert.equal(old.postMessage.mock.callCount(), sent);
    assert.equal(worker.postMessage.mock.callCount(), 1);
    assert.equal(worker.terminate.mock.callCount(), 0);
    worker.reply("ready");
    worker.reply({ output: bitmap() });
    await next;
  }
});

test("retires a failed capture or transfer without leaving an unowned bitmap", async (t) => {
  const { client, workers, bitmap } = setup(t);
  const input = bitmap();
  const signal = new AbortController().signal;
  await assert.rejects(
    client.run(
      {
        capture: async () => {
          throw new Error("Capture failed");
        },
      },
      signal,
    ),
    /Capture failed/,
  );
  const job = client.run({ capture: async () => input }, signal);
  workers[1].postMessage.mock.mockImplementation(() => {
    throw new Error("Transfer failed");
  });
  await assert.rejects(job, /Transfer failed/);
  assert.equal(input.close.mock.callCount(), 1);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  for (const worker of workers) assert.equal(worker.terminate.mock.callCount(), 1);
});

test("a cancelled worker cannot signal readiness or supply a replacement's pixels", async (t) => {
  const { workers, bitmap, run, tick } = setup(t);
  await assert.rejects(run(AbortSignal.abort()), { name: "AbortError" });
  assert.equal(workers.length, 0);
  const controller = new AbortController();
  const cancelled = run(controller.signal);
  const [retired] = workers;
  const [late] = getEventListeners(retired, "message");
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(retired.terminate.mock.callCount(), 1);
  const next = run();
  late.call(retired, new MessageEvent("message", { data: "ready" }));
  const stale = { output: bitmap(), original: bitmap() };
  late.call(retired, new MessageEvent("message", { data: stale }));
  tick(99);
  assert.equal(workers[1].terminate.mock.callCount(), 0);
  workers[1].reply("ready");
  const output = bitmap();
  workers[1].reply({ output });
  assert.equal((await next).output, output);
  assert.equal(stale.output.close.mock.callCount(), 1);
  assert.equal(stale.original.close.mock.callCount(), 1);
});

test("bounds startup and computation independently and restarts after either timeout", async (t) => {
  const { workers, run, tick } = setup(t);
  const cold = run();
  tick(100);
  await assert.rejects(cold, /startup timed out/);
  const calculating = run();
  tick(99);
  workers[1].reply("ready");
  tick(19);
  workers[1].reply("ready");
  tick(1);
  await assert.rejects(calculating, /transform timed out/);
  for (const worker of workers) assert.equal(worker.terminate.mock.callCount(), 1);
  const warmup = run();
  workers[2].reply("ready");
  workers[2].reply({ output: { close() {} } });
  await warmup;
  const warm = run();
  tick(20);
  await assert.rejects(warm, /transform timed out/);
  assert.equal(workers[2].terminate.mock.callCount(), 1);
});

test("releases a failed job and permanently refuses new work after disposal", async (t) => {
  const { client, workers, run, tick } = setup(t);
  for (const fail of [
    (worker) => worker.reply({ error: "Could not rotate" }),
    (worker) => worker.dispatchEvent(new Event("error", { cancelable: true })),
    (worker) => worker.dispatchEvent(new Event("messageerror")),
    () => client.dispose(),
  ]) {
    const controller = new AbortController();
    const job = run(controller.signal);
    const worker = workers.at(-1);
    worker.reply("ready");
    fail(worker);
    await assert.rejects(job);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    tick(200);
    assert.equal(worker.terminate.mock.callCount(), 1);
  }
  client.dispose();
  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(workers.length, 4);
});
