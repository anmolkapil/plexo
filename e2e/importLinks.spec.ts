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

test('a text file import downloads each link to its category folder', async ({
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

  const list = page.getByRole('list', { name: 'Batch links' })
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(list).toContainText(program.url())
  await expect(list).toContainText(document.url())
  expect(program.log).toHaveLength(0)
  expect(document.log).toHaveLength(0)
  // Organizing is opt-in, so the batch asks for it like a one-by-one download would.
  await page.getByRole('checkbox', { name: /Organize direct downloads/ }).check()
  await page.getByRole('button', { name: 'Download all (2)', exact: true }).click()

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

test('a batch probes links sequentially even when multiple downloads are allowed', async ({
  plexo,
  serve,
  dirs
}) => {
  await plexo.api.updateSettings({ downloadsAtOnce: 3 })
  const first = await serve({ size: 4 * BLOCK })
  const second = await serve({ size: 4 * BLOCK })
  await stubFolderPicker(plexo, dirs.dest)
  await openBatchImport(plexo)
  const page = plexo.page
  await page.locator('#batch-links').fill(`${first.url()}\n${second.url()}`)
  await page.getByRole('button', { name: 'Add (2)' }).click()
  await expect(page.getByRole('list', { name: 'Batch links' }).getByRole('listitem')).toHaveCount(2)
  expect(first.log).toHaveLength(0)
  expect(second.log).toHaveLength(0)

  const firstHeld = first.hold(2 * BLOCK)
  const secondHeld = second.hold(2 * BLOCK)
  try {
    await page.getByRole('button', { name: 'Download all (2)', exact: true }).click()
    await firstHeld
    await expect
      .poll(async () => (await plexo.all()).some((item) => item.status === 'downloading'))
      .toBe(true)
    await page.waitForTimeout(500)
    expect(first.log.length).toBeGreaterThan(0)
    expect(second.log).toHaveLength(0)
    first.release()
    await secondHeld
    expect(second.log.length).toBeGreaterThan(0)
    await expect
      .poll(async () => (await plexo.all()).some((item) => item.status === 'completed'))
      .toBe(true)
    second.release()
    await expect
      .poll(async () => (await plexo.all()).filter((item) => item.status === 'completed'))
      .toHaveLength(2)
  } finally {
    first.release()
    second.release()
  }
})

test('imports clipboard text as one batch for review, without starting anything', async ({
  plexo,
  serve
}) => {
  const first = await serve({ size: 1024 })
  const second = await serve({ size: 2048 })
  await plexo.evaluateMain(({ clipboard }) => clipboard.clear(), undefined)
  const page = plexo.page
  await page.getByRole('button', { name: 'New download' }).first().click()
  await page.getByRole('button', { name: 'Batch import' }).click()
  await plexo.evaluateMain(({ clipboard }, links) => {
    clipboard.writeText(links)
  }, `${first.url()}\n${second.url()}`)
  await page.getByRole('button', { name: 'Paste from clipboard' }).click()
  await expect(
    page.getByRole('list', { name: 'Links to import' }).getByRole('listitem')
  ).toHaveCount(2)
  await page.getByRole('button', { name: 'Add (2)' }).click()

  await expect(page.getByRole('list', { name: 'Batch links' }).getByRole('listitem')).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Download all (2)', exact: true })).toBeEnabled()
  expect(first.log).toHaveLength(0)
  expect(second.log).toHaveLength(0)
  expect(await plexo.api.listDownloads()).toHaveLength(0)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.waitForTimeout(500)
  expect(first.log).toHaveLength(0)
  expect(second.log).toHaveLength(0)
  expect(await plexo.api.listDownloads()).toHaveLength(0)
})

test('a failed batch probe can be retried before advancing to the next link', async ({
  plexo,
  serve,
  dirs
}) => {
  const first = await serve({
    size: 4 * BLOCK,
    contentDisposition: 'attachment; filename="first.bin"'
  })
  const second = await serve({
    size: 4 * BLOCK,
    contentDisposition: 'attachment; filename="second.bin"'
  })
  first.setRule(() => ({ status: 503 }))
  await stubFolderPicker(plexo, dirs.dest)
  await openBatchImport(plexo)
  const page = plexo.page
  await page.locator('#batch-links').fill(`${first.url()}\n${second.url()}`)
  await page.getByRole('button', { name: 'Add (2)' }).click()
  await page.getByRole('button', { name: 'Download all (2)', exact: true }).click()

  const status = page.getByRole('region', { name: 'Sequential batch status' })
  await expect(status).toContainText('Batch needs attention')
  await expect(status).toContainText('2 links remaining')
  await expect(status.getByRole('button', { name: 'Retry batch' })).toBeVisible()
  expect(first.log.length).toBeGreaterThan(0)
  expect(second.log).toHaveLength(0)
  expect(await plexo.api.listDownloads()).toHaveLength(0)
  const failed = await page.evaluate(() => window.plexo.sequentialBatchState())
  expect(failed?.phase).toBe('error')
  expect(failed?.request.urls).toEqual([first.url(), second.url()])

  first.setRule(() => 'ok')
  const firstHeld = first.hold(2 * BLOCK)
  const secondHeld = second.hold(2 * BLOCK)
  try {
    await status.getByRole('button', { name: 'Retry batch' }).click()
    await firstHeld
    await expect(status).toContainText('Waiting for the current download')
    expect(second.log).toHaveLength(0)
    first.release()
    await secondHeld
    expect(second.log.length).toBeGreaterThan(0)
    await expect(status).toContainText('1 link remaining')
    second.release()
    await expect
      .poll(async () => (await plexo.all()).filter((item) => item.status === 'completed'))
      .toHaveLength(2)
    await expect(status).toHaveCount(0)
  } finally {
    first.release()
    second.release()
  }
})

test('canceling a running batch leaves its current download and never probes the next', async ({
  plexo,
  serve,
  dirs
}) => {
  const first = await serve({ size: 4 * BLOCK })
  const second = await serve({ size: 4 * BLOCK })
  await stubFolderPicker(plexo, dirs.dest)
  await openBatchImport(plexo)
  const page = plexo.page
  await page.locator('#batch-links').fill(`${first.url()}\n${second.url()}`)
  await page.getByRole('button', { name: 'Add (2)' }).click()
  const firstHeld = first.hold(2 * BLOCK)
  try {
    await page.getByRole('button', { name: 'Download all (2)', exact: true }).click()
    await firstHeld
    const status = page.getByRole('region', { name: 'Sequential batch status' })
    await expect(status).toContainText('Waiting for the current download')
    expect(second.log).toHaveLength(0)
    await status.getByRole('button', { name: 'Cancel batch' }).click()
    await expect(status).toHaveCount(0)
    expect(await page.evaluate(() => window.plexo.sequentialBatchState())).toBeNull()
    first.release()
    await expect
      .poll(async () => (await plexo.all()).filter((item) => item.status === 'completed'))
      .toHaveLength(1)
    await page.waitForTimeout(500)
    expect(second.log).toHaveLength(0)
    expect(await plexo.all()).toHaveLength(1)
  } finally {
    first.release()
  }
})
