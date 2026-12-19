import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { expect, test } from '@playwright/test'

// Windows answers mkdir of a drive root with EPERM although the root is there, recursive or not.
// A single-file torrent saved straight to D:\ has the root as its file's folder, and both layers
// of webtorrent's storage (fs-chunk-store, then random-access-file) make that folder before they
// open the file: see the two patches in patches/.

test('a torrent’s file is stored straight in a drive root', async () => {
  test.skip(process.platform !== 'win32', 'Windows drive roots only')
  const root = parse(tmpdir()).root
  const name = `plexo-e2e-${randomUUID()}.bin`
  const path = join(root, name)
  // It has to be a real volume's root: a drive letter mapped onto a folder (subst, net use) takes
  // mkdir of its root without complaint, and the test would pass with the patches gone. Should
  // this fail on a real root, Node no longer passes the error on and the patches can go.
  await expect(mkdir(root, { recursive: true })).rejects.toMatchObject({ code: 'EPERM' })
  const writable = await open(path, 'wx').then(
    (handle) => handle.close().then(() => true),
    () => false
  )
  // Not every account may create files there (C:\ without elevation). A CI runner can, and a
  // skip there would leave the job green with nothing checked.
  if (!writable) expect(process.env.CI, `${root} can’t be written to on CI`).toBeFalsy()
  test.skip(!writable, `${root} can’t be written to`)
  await rm(path)

  const { default: FsChunkStore } = await import('fs-chunk-store')
  const store = new FsChunkStore(4, { path: root, files: [{ path: name, length: 8, offset: 0 }] })
  const call = (run: (done: (error?: Error | null) => void) => void): Promise<void> =>
    new Promise((resolve, reject) => run((error) => (error ? reject(error) : resolve())))
  try {
    await call((done) => store.put(0, Buffer.from('plex'), done))
    await call((done) => store.put(1, Buffer.from('o.io'), done))
    expect(await readFile(path, 'utf-8')).toBe('plexo.io')
  } finally {
    await call((done) => store.close(done)).catch(() => {})
    await rm(path, { force: true })
  }
})
