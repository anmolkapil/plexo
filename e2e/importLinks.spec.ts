import { join } from 'node:path'
import { test as unitTest, expect } from '@playwright/test'
import { test, BLOCK, shaOfPath } from './fixtures'
import { extractImportLinks } from '../src/renderer/src/utils/importLinks'

unitTest('extracts unique valid HTTP links from text', () => {
  expect(
    extractImportLinks(
      'https://example.com/a\nhttps://example.com/a\nText https://example.com/b?q=1\nhttps://'
    )
  ).toEqual(['https://example.com/a', 'https://example.com/b?q=1'])
})

test('dropping a text file onto the batch import field previews its links', async ({ plexo }) => {
  const page = plexo.page
  await page.getByRole('button', { name: 'New download' }).first().click()
  await page.getByRole('button', { name: 'Batch import' }).click()
  const data = await page.evaluateHandle(() => {
    const transfer = new DataTransfer()
    transfer.items.add(
      new File(['https://example.com/a\nhttps://example.com/b'], 'links.txt', {
        type: 'text/plain'
      })
    )
    return transfer
  })
  await page.locator('#batch-links').dispatchEvent('dragover', { dataTransfer: data })
  await page.locator('#batch-links').dispatchEvent('drop', { dataTransfer: data })
  await expect(
    page.getByRole('list', { name: 'Links to import' }).getByRole('listitem')
  ).toHaveCount(2)
})

/** The dialog's folder picker, stubbed to a fixed destination. */
async function stubFolderPicker(plexo: import('./fixtures').PlexoApp, dest: string): Promise<void> {
  await plexo.evaluateMain(({ dialog }, destination) => {
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [destination]
    })) as never
  }, dest)
}

/** From a blank window to the Batch import step: a destination is picked in the single form
 * first, so the batch's category folders land under the test's destination. */
async function openBatchImport(plexo: import('./fixtures').PlexoApp): Promise<void> {
  const page = plexo.page
  await plexo.newDownload()
  await page.getByRole('button', { name: 'Change' }).click()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByRole('button', { name: 'New download' }).first().click()
  await page.getByRole('button', { name: 'Batch import' }).click()
}

test('a text file import becomes one batch whose links all start together', async ({
  plexo,
  serve,
  dirs
}) => {
  const program = await serve({
    size: 1024,
    contentDisposition: 'attachment; filename="installer.bin"'
  })
  const document = await serve({
    size: 2048,
    contentDisposition: 'attachment; filename="report.pdf"'
  })
  await stubFolderPicker(plexo, dirs.dest)
  await openBatchImport(plexo)
  const page = plexo.page
  await page.locator('input[type=file]').setInputFiles({
    name: 'links.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(`${program.url()}\n${document.url()}`)
  })
  await page.getByRole('button', { name: 'Add (2)' }).click()

  // One scrollable review: both links, by the names the servers gave them.
  const list = page.getByRole('list', { name: 'Batch links' })
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(list).toContainText('installer.bin')
  await expect(list).toContainText('report.pdf')
  // Organizing is opt-in, so the batch asks for it like a one-by-one download would.
  await page.getByRole('checkbox', { name: /Organize direct downloads/ }).check()
  // The last link started is what the automatic checks verify; the first is checked by hand below.
  await plexo.expectNextDownload(document.sha256, join(dirs.dest, 'Plexo', 'Documents'))
  await page.getByRole('button', { name: 'Download all (2)' }).click()

  await expect
    .poll(async () => (await plexo.all()).filter((state) => state.status === 'completed'))
    .toHaveLength(2)
  // Each link stayed its own file in its own category folder — no merged download.
  expect((await plexo.all()).map((state) => state.destinationPath).sort()).toEqual(
    [
      join(dirs.dest, 'Plexo', 'Documents', 'report.pdf'),
      join(dirs.dest, 'Plexo', 'Programs', 'installer.bin')
    ].sort()
  )
  expect(await shaOfPath(join(dirs.dest, 'Plexo', 'Programs', 'installer.bin'))).toBe(
    program.sha256
  )
})

test('a batch respects the downloads-at-once setting', async ({ plexo, serve, dirs }) => {
  // One download at a time: the rest of the batch waits in the queue, however it was started.
  await plexo.api.updateSettings({ downloadsAtOnce: 1 })
  const program = await serve({
    size: 4 * BLOCK,
    contentDisposition: 'attachment; filename="queue-a.bin"'
  })
  const document = await serve({
    size: 4 * BLOCK,
    contentDisposition: 'attachment; filename="queue-b.pdf"'
  })
  await stubFolderPicker(plexo, dirs.dest)
  await openBatchImport(plexo)
  const page = plexo.page
  await page.locator('#batch-links').fill(`${program.url()}\n${document.url()}`)
  await page.getByRole('button', { name: 'Add (2)' }).click()

  // Held mid-file, so the first download can be observed while it runs.
  const programHeld = program.hold(2 * BLOCK)
  const documentHeld = document.hold(2 * BLOCK)
  await page.getByRole('button', { name: 'Download all (2)' }).click()
  // One runs; the other waits its turn.
  await expect
    .poll(async () => (await plexo.all()).map((state) => state.status).sort())
    .toEqual(['downloading', 'queued'])
  program.release()
  await programHeld
  // A slot frees only as a download finishes: now the second one runs.
  await expect
    .poll(async () => (await plexo.all()).map((state) => state.status))
    .toEqual(['completed', 'downloading'])
  document.release()
  await documentHeld
  await expect
    .poll(async () => (await plexo.all()).map((state) => state.status))
    .toEqual(['completed', 'completed'])
})

test('a large batch checks a few links at a time, and Cancel leaves the rest untouched', async ({
  plexo,
  serve
}) => {
  // Every request hangs without answering, so a check only ever ends by timing out: what limits
  // how many links are asked about is the cap and closing the review, nothing else.
  const origin = await serve({ size: 1024 })
  origin.setRule(() => 'stallHeaders')
  const page = plexo.page
  await page.getByRole('button', { name: 'New download' }).first().click()
  await page.getByRole('button', { name: 'Batch import' }).click()
  await page
    .locator('#batch-links')
    .fill(Array.from({ length: 12 }, (_, i) => origin.url(`/file-${i}.bin`)).join('\n'))
  await page.getByRole('button', { name: 'Add (12)' }).click()

  // Four links are being checked at once; the other eight wait for a free checker.
  await expect.poll(() => origin.log.length).toBe(4)
  await page.waitForTimeout(500)
  expect(origin.log).toHaveLength(4)

  // Closing the review stops the queue. The four checks already in flight run out and are
  // ignored — longer than a check's whole timeout passes — and no waiting link is ever asked
  // about, let alone started. The click is dispatched rather than clicked: the app window is
  // hidden for the test, so a real click waits seconds for stable frames, and Cancel must land
  // while the first checks are still in flight.
  await page.getByRole('button', { name: 'Cancel', exact: true }).dispatchEvent('click')
  await page.waitForTimeout(3000)
  expect(origin.log).toHaveLength(4)
  expect(await plexo.api.listDownloads()).toHaveLength(0)
})

test('imports clipboard text as one batch for review, without starting anything', async ({
  plexo,
  serve
}) => {
  const first = await serve({ size: 1024 })
  const second = await serve({ size: 2048 })
  await plexo.evaluateMain(({ clipboard }, links) => {
    clipboard.writeText(links)
  }, `${first.url()}\n${second.url()}`)
  const page = plexo.page
  await page.getByRole('button', { name: 'New download' }).first().click()
  await page.getByRole('button', { name: 'Batch import' }).click()
  await page.getByRole('button', { name: 'Paste from clipboard' }).click()
  await expect(
    page.getByRole('list', { name: 'Links to import' }).getByRole('listitem')
  ).toHaveCount(2)
  await page.getByRole('button', { name: 'Add (2)' }).click()

  // Review lists both links; nothing downloads until Download all is clicked.
  await expect(page.getByRole('list', { name: 'Batch links' }).getByRole('listitem')).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Download all (2)' })).toBeEnabled()
  expect(await plexo.api.listDownloads()).toHaveLength(0)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
})

test('a failed link stays visible when valid links are submitted', async ({
  plexo,
  serve,
  dirs
}) => {
  const valid = await serve({ size: 1024 })
  const page = plexo.page
  await stubFolderPicker(plexo, dirs.dest)
  await openBatchImport(plexo)
  await page.locator('#batch-links').fill(`${valid.url()}\nhttp://127.0.0.1:1/unreachable`)
  await page.getByRole('button', { name: 'Add (2)' }).click()
  await page.getByRole('button', { name: 'Download 1 valid links' }).click()
  const list = page.getByRole('list', { name: 'Batch links' })
  await expect(list).toContainText('127.0.0.1:1/unreachable')
  await expect(list).toContainText('Added to downloads')
  await expect.poll(async () => (await plexo.all()).length).toBe(1)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
})
