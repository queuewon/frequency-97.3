const noop = () => undefined;

// Per-key FIFO task runner. Tasks that share a key (a socketId) run one at a time
// in arrival order; tasks with different keys run concurrently.
//
// Why: two overlapping radio:tune calls from one socket can apply their room moves
// out of order, and a disconnect whose radio.leave finishes before an in-flight
// tune lets the late tune re-add the closed socket to the Redis listener set.
export class SocketTaskQueue {
  // key → promise that settles when the last queued task for that key settles.
  // Tails never reject, so a failing task does not block the ones behind it.
  private readonly tails = new Map<string, Promise<void>>();

  // Number of keys with queued or running tasks (for tests and diagnostics).
  get size(): number {
    return this.tails.size;
  }

  // Queue task behind every earlier task for key. Resolves or rejects with the
  // task's own outcome.
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task);
    const tail = result.then(noop, noop);
    this.tails.set(key, tail);
    // Drop the entry once the queue for this key drains, so finished sockets
    // (disconnect is always their last task) do not leak map entries.
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}
