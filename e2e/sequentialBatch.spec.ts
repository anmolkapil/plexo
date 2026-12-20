import { DEFAULT_DOWNLOAD_SCHEDULE } from '../src/shared/downloadSchedule'
import { BLOCK, expect, test, type PlexoApp } from './fixtures'

async function startBatch(plexo: PlexoApp, urls: string[]): Promise<void> {
  const page = plexo.page
  await page.getByRole('button', { name: 'New download' }).first().click()
  await page.getByRole('button', { name: 'Batch import' }).click()
  await page.locator('#batch-links').fill(urls.join('\n'))
  await page.getByRole('button', { name: `Add (${urls.length})` }).click()
  await page.getByRole('button', { name: `Download all (${urls.length})`, exact: true }).click()
}

test('cancel during a stalled first probe leaves all links untouched', async ({ plexo, serve }) => {
  const first = await serve({ size: 4 * BLOCK })
  const second = await serve({ size: 4 * BLOCK })
  first.setRule(() => 'stallHeaders')
  await startBatch(plexo, [first.url(), second.url()])
  await expect.poll(() => first.log.length).toBeGreaterThan(0)
  const status = plexo.page.getByRole('region', { name: 'Sequential batch status' })
  await expect(status).toContainText('2 links remaining')
  expect((await plexo.api.sequentialBatchState())?.request.urls).toEqual([
    first.url(),
    second.url()
  ])
  expect(second.log).toHaveLength(0)
  expect(await plexo.api.listDownloads()).toHaveLength(0)
  await status.getByRole('button', { name: 'Cancel batch' }).click()
  await expect(status).toHaveCount(0)
  expect(await plexo.api.sequentialBatchState()).toBeNull()
  await plexo.page.waitForTimeout(2000)
  expect(await plexo.api.sequentialBatchState()).toBeNull()
  expect(await plexo.api.listDownloads()).toHaveLength(0)
  expect(first.log).toHaveLength(1)
  expect(second.log).toHaveLength(0)
})

test('cancel while the schedule is closed does not start links when it opens', async ({
  plexo,
  serve
}) => {
  const first = await serve({ size: 4 * BLOCK })
  const second = await serve({ size: 4 * BLOCK })
  await plexo.evaluateMain(() => {
    Date.now = () => new Date(2000, 0, 1, 8).getTime()
  }, undefined)
  const schedule = { ...DEFAULT_DOWNLOAD_SCHEDULE, enabled: true }
  await plexo.api.updateSettings({ downloadSchedule: schedule })
  await startBatch(plexo, [first.url(), second.url()])
  const status = plexo.page.getByRole('region', { name: 'Sequential batch status' })
  await expect(status).toContainText('2 links remaining')
  expect((await plexo.api.sequentialBatchState())?.request.urls).toEqual([
    first.url(),
    second.url()
  ])
  expect(first.log).toHaveLength(0)
  expect(second.log).toHaveLength(0)
  expect(await plexo.api.listDownloads()).toHaveLength(0)
  await status.getByRole('button', { name: 'Cancel batch' }).click()
  await expect(status).toHaveCount(0)
  await plexo.api.updateSettings({ downloadSchedule: { ...schedule, enabled: false } })
  await plexo.page.waitForTimeout(5500)
  expect(await plexo.api.sequentialBatchState()).toBeNull()
  expect(await plexo.api.listDownloads()).toHaveLength(0)
  expect(first.log).toHaveLength(0)
  expect(second.log).toHaveLength(0)
})
