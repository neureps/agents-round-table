// Single HTTP reader, ticketed callers. Each caller waits for a read started after its request.
export function createRefreshController({ identity, load, apply, failed, revision = value => value?.state?.cursor }) {
  let running = false, requested = 0, generation = 0, waiters = [], appliedIdentity, appliedGeneration, appliedRevision;
  const settle = (through, error) => {
    const done = waiters.filter(waiter => waiter.ticket <= through);
    waiters = waiters.filter(waiter => waiter.ticket > through);
    for (const waiter of done) error ? waiter.reject(error) : waiter.resolve();
  };
  async function pump() {
    try {
      while (waiters.length) {
        const through = requested, auth = identity(), epoch = generation;
        let value, error;
        try { value = await load(); } catch (failure) { error = failure; }
        if (auth !== identity() || epoch !== generation) continue;
        if (error) {
          const successor = requested > through;
          if (!successor) { failed?.(error); settle(through,error); }
          else {
            // One queued follow-up may recover a failed read. Repeated failures cannot starve older callers either.
            const exhausted = waiters.filter(waiter => waiter.ticket <= through && waiter.retried);
            const exhaustedSet = new Set(exhausted);
            waiters = waiters.filter(waiter => !exhaustedSet.has(waiter));
            for (const waiter of exhausted) waiter.reject(error);
            for (const waiter of waiters) if (waiter.ticket <= through) waiter.retried = true;
          }
          continue;
        }
        const cursor = revision(value);
        const stale = auth === appliedIdentity && epoch === appliedGeneration
          && Number.isFinite(cursor) && Number.isFinite(appliedRevision) && cursor < appliedRevision;
        if (!stale) {
          try { apply(value); } catch (failure) { settle(through,failure); continue; }
          appliedIdentity = auth; appliedGeneration = epoch; appliedRevision = cursor;
        }
        // A valid intermediate snapshot is visible even under continuous SSE traffic.
        settle(through);
      }
    } catch (error) { settle(requested,error); }
    finally { running = false; }
  }
  return {
    refresh() {
      const ticket = ++requested;
      const promise = new Promise((resolve,reject) => { waiters.push({ticket,resolve,reject,retried:false}); });
      if (!running) { running = true; void Promise.resolve().then(pump); }
      return promise;
    },
    invalidate() { generation++; }
  };
}
