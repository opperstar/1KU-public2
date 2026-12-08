import type PQueue from 'p-queue';

export const MEDIA_COVER_DECODE_CONCURRENCY = 3;

/** Withdraw only this producer's capacity wait, even when the queue remains full. */
export async function waitForCoverQueueCapacity(
  queue: PQueue,
  limit: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (queue.size < limit) return;

  await new Promise<void>((resolve, reject) => {
    const release = () => {
      queue.off('next', available);
      queue.off('active', available);
      signal.removeEventListener('abort', abort);
    };
    const available = () => {
      if (queue.size >= limit) return;
      release();
      resolve();
    };
    const abort = () => {
      release();
      reject(signal.reason);
    };
    queue.on('next', available);
    queue.on('active', available);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** Remove waiting jobs on abort while keeping running jobs admitted through their cleanup. */
export function queueCoverDecode<T>(
  queue: PQueue,
  signal: AbortSignal | undefined,
  render: () => Promise<T>,
  priority = 0,
  id?: string,
): Promise<T> {
  signal?.throwIfAborted();
  const waiting = new AbortController();
  const withdraw = () => waiting.abort(signal?.reason);
  signal?.addEventListener('abort', withdraw, { once: true });
  return queue
    .add(
      async () => {
        signal?.removeEventListener('abort', withdraw);
        signal?.throwIfAborted();
        return render();
      },
      { signal: waiting.signal, priority, ...(id === undefined ? {} : { id }) },
    )
    .finally(() => signal?.removeEventListener('abort', withdraw));
}
