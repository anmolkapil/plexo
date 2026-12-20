import { test as unitTest, expect } from '@playwright/test'
import { runBounded } from '../src/renderer/src/utils/boundedQueue'

/** A task the test holds and releases by hand, tracking starts and how many are in flight. */
function heldTasks(): {
  task: () => Promise<void>
  started: number
  inFlight: number
  releaseOne: () => void
  releaseAll: () => void
} {
  let started = 0
  let inFlight = 0
  const release: Array<() => void> = []
  const task = (): Promise<void> => {
    started += 1
    inFlight += 1
    return new Promise((resolve) =>
      release.push(() => {
        inFlight -= 1
        resolve()
      })
    )
  }
  return {
    task,
    get started(): number {
      return started
    },
    get inFlight(): number {
      return inFlight
    },
    releaseOne(): void {
      release.shift()?.()
    },
    releaseAll(): void {
      while (release.length > 0) release.shift()?.()
    }
  }
}

/** Lets queued microtasks run, so workers take their next item before the test looks. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/** Frees every held task, then keeps freeing the ones workers take next, until `done` settles —
 * letting one wave finish at a time, as a caller that never holds anything back. */
const drain = async (held: ReturnType<typeof heldTasks>, done: Promise<void>): Promise<void> => {
  let finished = false
  void done.then(() => {
    finished = true
  })
  while (!finished) {
    held.releaseAll()
    await settle()
  }
}

unitTest('runs at most the limit of tasks at once', async () => {
  const held = heldTasks()
  const done = runBounded(
    Array.from({ length: 10 }, (_, i) => i),
    3,
    () => held.task()
  )
  await settle()
  expect(held.started).toBe(3)
  expect(held.inFlight).toBe(3)
  expect(done).toBeInstanceOf(Promise)

  held.releaseOne()
  await settle()
  expect(held.started).toBe(4)

  await drain(held, done)
  expect(held.started).toBe(10)
  expect(held.inFlight).toBe(0)
})

unitTest('a worker freed by a finished task takes the next item', async () => {
  const held = heldTasks()
  const done = runBounded([0, 1, 2, 3], 2, () => held.task())
  await settle()
  expect(held.started).toBe(2)

  held.releaseOne()
  await settle()
  expect(held.started).toBe(3)
  held.releaseOne()
  await settle()
  expect(held.started).toBe(4)

  held.releaseAll()
  await done
})

unitTest('cancellation stops new items; running ones finish and it resolves', async () => {
  const held = heldTasks()
  let cancelled = false
  const done = runBounded(
    Array.from({ length: 10 }, (_, i) => i),
    3,
    () => held.task(),
    () => cancelled
  )
  await settle()
  expect(held.started).toBe(3)

  cancelled = true
  held.releaseAll()
  await done
  expect(held.started).toBe(3)
})

unitTest('a rejecting task does not stop the other workers', async () => {
  const results: number[] = []
  await runBounded([0, 1, 2, 3, 4, 5], 2, async (item) => {
    await Promise.resolve()
    if (item === 1) throw new Error('one fails')
    results.push(item)
  })
  expect(results.sort()).toEqual([0, 2, 3, 4, 5])
})

unitTest('an empty list resolves without starting a task', async () => {
  let started = 0
  await runBounded([], 3, () => {
    started += 1
    return Promise.resolve()
  })
  expect(started).toBe(0)
})

unitTest('a limit larger than the list starts only the items there are', async () => {
  const held = heldTasks()
  const done = runBounded([0, 1], 8, () => held.task())
  await settle()
  expect(held.started).toBe(2)
  held.releaseAll()
  await done
})
