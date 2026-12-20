/** Runs `task` over `items` with at most `limit` running at once: a large batch of checks
 * becomes a few requests at a time instead of one request per link all at once.
 *
 * One shared index feeds `limit` workers, so an item starts as soon as any worker is free.
 * Workers stop taking new items once `isCancelled()` is true — a task already running is left
 * to finish, because there is no way to recall it — and the returned promise still resolves.
 * `task` is never awaited beyond its own rejection: a failing task marks that item and leaves
 * the worker free for the next. */
export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
  isCancelled: () => boolean = () => false
): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (!isCancelled() && next < items.length) {
      const item = items[next]
      next += 1
      try {
        await task(item)
      } catch {
        // The task reports its own failure; a rejected one must not stop the worker.
      }
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker())
  await Promise.all(workers)
}
