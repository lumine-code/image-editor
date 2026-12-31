// The producer belongs to a document or another pane. Cancelling one caller
// releases its wait without cancelling the shared decode or history encode.
module.exports = function waitFor(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  const { promise: result, resolve, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  Promise.resolve(promise).then(resolve, reject);
  return result.finally(() => signal.removeEventListener("abort", abort));
};
