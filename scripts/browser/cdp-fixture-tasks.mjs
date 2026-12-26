// EventTarget does not await async CDP handlers. Own each admitted fixture
// response until it settles; stop admitting events before closing Chromium.
export function createCdpFixtureTasks() {
  const pending = new Set();
  let accepting = true;
  let failure;
  let failed = false;
  return {
    run(handler) {
      if (!accepting) return;
      const task = Promise.resolve().then(handler).then(
        () => { pending.delete(task); },
        error => {
          pending.delete(task);
          if (!failed) { failed = true; failure = error; }
        },
      );
      pending.add(task);
    },
    async drain() {
      accepting = false;
      await Promise.all([...pending]);
      if (failed) throw failure;
    },
  };
}
