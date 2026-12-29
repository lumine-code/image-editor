// One worker per busy document. The document's operation queue serializes
// requests across all its panes, including when the initiating pane closes.
function createWorker() {
  const entry = require.resolve("./transform-worker-entry");
  const source = `require(${JSON.stringify(entry)}).connect(self);`;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium worker in Electron.
    return new globalThis.Worker(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

module.exports = class TransformWorker {
  constructor({
    createWorker: factory = createWorker,
    startupTimeoutMs = 5000,
    timeoutMs = 30000,
    idleMs = 3000,
  } = {}) {
    this.createWorker = factory;
    this.startupTimeoutMs = startupTimeoutMs;
    this.timeoutMs = timeoutMs;
    this.idleMs = idleMs;
  }

  run(request, signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      if (this.disposed) throw new DOMException("Image document closed", "AbortError");
      if (this.active) throw new Error("Image transform is already running");
      clearTimeout(this.timer);
      if (!this.worker) this.start();
      const abort = () => this.retire(signal.reason);
      this.active = { resolve, reject, cleanup: () => signal.removeEventListener("abort", abort) };
      signal.addEventListener("abort", abort, { once: true });
      this.armTimeout();
      try {
        this.worker.postMessage(request, request.bitmap ? [request.bitmap] : []);
      } catch (error) {
        this.retire(error);
      }
    });
  }

  start() {
    const worker = (this.worker = this.createWorker());
    this.starting = true;
    worker.addEventListener("message", ({ data }) => {
      if (worker !== this.worker || !this.active) {
        data?.output?.close();
        data?.original?.close();
        return;
      }
      if (data === "ready") {
        if (!this.starting) return;
        this.starting = false;
        this.armTimeout();
        return;
      }
      if (!data?.output) {
        this.retire(new Error(data?.error || "Invalid image transform result"));
        return;
      }
      clearTimeout(this.timer);
      this.active.cleanup();
      this.active.resolve(data);
      this.active = null;
      this.timer = setTimeout(() => this.retire(), this.idleMs);
    });
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      if (worker === this.worker) this.retire(new Error(event.message || "Image transform failed"));
    });
    worker.addEventListener("messageerror", () => {
      if (worker === this.worker) this.retire(new Error("Unable to read image transform result"));
    });
  }

  armTimeout() {
    clearTimeout(this.timer);
    const { starting } = this;
    this.timer = setTimeout(
      () => {
        this.retire(
          new Error(starting ? "Image worker startup timed out" : "Image transform timed out"),
        );
      },
      starting ? this.startupTimeoutMs : this.timeoutMs,
    );
  }

  retire(error) {
    clearTimeout(this.timer);
    const { worker, active } = this;
    this.worker = this.active = null;
    active?.cleanup();
    active?.reject(error);
    worker?.terminate();
  }

  dispose() {
    this.disposed = true;
    this.retire(new DOMException("Image document closed", "AbortError"));
  }
};
