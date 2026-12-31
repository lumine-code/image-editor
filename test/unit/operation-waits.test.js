const { test } = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const OperationQueue = require("../../lib/operation-queue");
const waitFor = require("../../lib/wait-for");

test("cancelling an idle waiter releases its listener without cancelling the active edit", async () => {
  const queue = new OperationQueue();
  const work = Promise.withResolvers();
  const editing = queue.enqueue({ label: "edit", run: () => work.promise });
  const first = new AbortController();
  const second = new AbortController();
  const cancelled = queue.whenIdle(first.signal);
  const done = queue.whenIdle(second.signal);
  first.abort();
  await cancelled;
  assert.equal(getEventListeners(first.signal, "abort").length, 0);
  assert.equal(queue.running.signal.aborted, false);
  work.resolve(42);
  assert.equal(await editing, 42);
  await done;
  assert.equal(getEventListeners(second.signal, "abort").length, 0);
  assert.equal(queue.running, null);
});

test("a late shared failure reaches the remaining consumer after one wait is cancelled", async () => {
  const shared = Promise.withResolvers();
  const a = new AbortController();
  const b = new AbortController();
  const first = waitFor(shared.promise, a.signal);
  const second = waitFor(shared.promise, b.signal);
  a.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(getEventListeners(a.signal, "abort").length, 0);
  shared.reject(new Error("encode failed"));
  await assert.rejects(second, /encode failed/);
  assert.equal(getEventListeners(b.signal, "abort").length, 0);
});
