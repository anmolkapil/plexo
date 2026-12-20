import { open, readFile, rename, rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

const writeChains = new Map<string, Promise<unknown>>()

/** Parsed contents, or undefined when the file is missing (first run) or corrupt. Any other
 * failure (a lock, too many open files) throws, so a save never overwrites what it couldn't read.
 * Waits for queued writes first, so a read right after a save (e.g. a reload) sees it. */
export async function readJson(path: string): Promise<unknown> {
  await writeChains.get(path)?.catch(() => {})
  return readJsonNow(path)
}

async function readJsonNow(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf-8'))
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

/** On Windows, antivirus/indexers/sync clients briefly hold files open, which fails a rename
 * over them — worth a few short retries before giving up on the save. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error
      await sleep(50 * (attempt + 1))
    }
  }
}

/** Writes `text` to `path` and flushes it before returning, for a file about to be renamed over
 * a good one. Without the flush, a crash or power cut soon after the rename can leave that name
 * on bytes that never reached the disk (zeros, on NTFS), which reads back as corrupt. Flushed
 * first, the name holds either the old contents or the new ones. Which of the two is not
 * promised: the rename itself may not have reached the disk yet. */
export async function writeDurably(path: string, text: string): Promise<void> {
  const handle = await open(path, 'w')
  try {
    await handle.writeFile(text, 'utf-8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Read-modify-write, queued per file so two quick saves can't drop each other's change, and
 * written via a temp file + rename so a crash mid-write can't leave a half-written file (which
 * would read back as corrupt and wipe every saved value). The temp name is per process, so a
 * second running instance can't truncate it mid-rename. */
export function updateJson<T>(
  path: string,
  update: (current: unknown) => T,
  prepare?: (next: T, current: unknown) => Promise<() => Promise<void>>
): Promise<void> {
  const next = (writeChains.get(path) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const current = await readJsonNow(path)
      const value = update(current)
      const temporaryPath = `${path}.${process.pid}.tmp`
      // Stage first: disk failures must not change OS startup registration. The optional
      // hook runs inside this file's queue, and undoes its side effect if the commit fails.
      await writeDurably(temporaryPath, JSON.stringify(value, null, 2))
      let rollback: (() => Promise<void>) | undefined
      try {
        rollback = await prepare?.(value, current)
        await renameWithRetry(temporaryPath, path)
      } catch (error) {
        try {
          await rollback?.()
        } catch (undoError) {
          throw new AggregateError(
            [error, undoError],
            'Could not save settings or restore startup registration. Check your system startup settings.'
          )
        }
        throw error
      } finally {
        await rm(temporaryPath, { force: true }).catch(() => {})
      }
    })
  writeChains.set(path, next)
  return next
}
