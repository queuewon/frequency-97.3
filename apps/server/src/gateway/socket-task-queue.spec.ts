import { SocketTaskQueue } from './socket-task-queue';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Let every already-settled promise callback run.
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('SocketTaskQueue', () => {
  it('runs tasks for the same key one at a time in arrival order', async () => {
    const queue = new SocketTaskQueue();
    const order: string[] = [];
    const first = deferred();

    const a = queue.run('s1', async () => {
      order.push('a:start');
      await first.promise;
      order.push('a:end');
    });
    const b = queue.run('s1', () => {
      order.push('b');
      return Promise.resolve();
    });

    await flush();
    expect(order).toEqual(['a:start']);

    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(['a:start', 'a:end', 'b']);
  });

  it('runs the next task even if the previous one throws, and propagates the error', async () => {
    const queue = new SocketTaskQueue();

    const failing = queue.run('s1', () => Promise.reject(new Error('boom')));
    const next = queue.run('s1', () => Promise.resolve('ok'));

    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ok');
  });

  it('does not make different keys wait for each other', async () => {
    const queue = new SocketTaskQueue();
    const blocker = deferred();
    void queue.run('s1', () => blocker.promise);

    await expect(queue.run('s2', () => Promise.resolve('s2 done'))).resolves.toBe('s2 done');

    blocker.resolve();
  });

  it('removes a key once its queue drains', async () => {
    const queue = new SocketTaskQueue();
    const blocker = deferred();

    const a = queue.run('s1', () => blocker.promise);
    const b = queue.run('s1', () => Promise.resolve());
    expect(queue.size).toBe(1);

    blocker.resolve();
    await Promise.all([a, b]);
    await flush();
    expect(queue.size).toBe(0);
  });
});
