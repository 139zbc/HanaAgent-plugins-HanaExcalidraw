// Stop waiting even if the host ignores cancellation. Keep the timer active
// through response decoding and consume late failures from the adapter.
export function bounded(parent, ms, run, timeoutError = taskTimeout) {
  return new Promise((resolve, reject) => {
    if (parent?.aborted) return reject(parent.reason);
    if (!(ms > 0)) return reject(timeoutError());
    // Older preview hosts can still enforce a local deadline without AbortController.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let done = false;
    const settle = (finish, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      parent?.removeEventListener('abort', cancel);
      finish(value);
    };
    const stop = reason => {
      settle(reject, reason);
      controller?.abort(reason);
    };
    const cancel = () => stop(parent.reason);
    const timer = setTimeout(() => stop(timeoutError()), ms);
    parent?.addEventListener('abort', cancel, { once: true });
    try {
      Promise.resolve(run(controller?.signal)).then(
        value => settle(resolve, value), error => settle(reject, error),
      );
    } catch (error) {
      settle(reject, error);
    }
  });
}

function taskTimeout() {
  return new DOMException('任务等待超时', 'TimeoutError');
}
