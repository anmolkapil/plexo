import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { expect, test } from './fixtures'
import { test as unitTest } from '@playwright/test'
import { categoryDirectory, downloadCategory } from '../src/shared/downloadCategories'

unitTest('category matching uses the final extension, ignoring case', () => {
  expect(downloadCategory('report.PDF')).toBe('Documents')
  expect(downloadCategory('archive.tar.gz')).toBe('Compressed')
  expect(downloadCategory('movie.mp4')).toBe('Videos')
  expect(downloadCategory('unknown.xyz')).toBeUndefined()
  expect(downloadCategory('pdf')).toBeUndefined()
  expect(categoryDirectory('C:\\Downloads\\', 'Music', 'win32')).toBe('C:\\Downloads\\Plexo\\Music')
  expect(categoryDirectory('/downloads/', 'Music', 'linux')).toBe('/downloads/Plexo/Music')
})

test('a direct download creates its category folder', async ({ plexo, serve, dirs }) => {
  const origin = await serve({
    size: 1024,
    contentDisposition: 'attachment; filename="report.PDF"'
  })
  await plexo.evaluateMain(({ dialog }, dest) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dest] })) as never
  }, dirs.dest)
  const page = plexo.page
  await plexo.newDownload()
  await page.getByRole('button', { name: 'Change' }).click()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await (await plexo.newDownload()).fill(origin.url())
  await expect(page.getByLabel('File name')).toHaveValue('report.PDF')
  await expect(page.getByText(/· Documents/)).toBeVisible()
  await plexo.expectNextDownload(origin.sha256, join(dirs.dest, 'Plexo', 'Documents'))
  await page.getByRole('button', { name: 'Download', exact: true }).click()
  expect((await plexo.waitForStatus('completed')).destinationPath).toBe(
    join(dirs.dest, 'Plexo', 'Documents', 'report.PDF')
  )
})

test('a manually selected folder wins over the suggested category', async ({
  plexo,
  serve,
  dirs
}) => {
  const origin = await serve({ size: 1024, contentDisposition: 'attachment; filename="photo.jpg"' })
  await plexo.evaluateMain(({ dialog }, dest) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dest] })) as never
  }, dirs.dest)
  const page = plexo.page
  await (await plexo.newDownload()).fill(origin.url())
  await expect(page.getByLabel('File name')).toHaveValue('photo.jpg')
  await page.getByRole('button', { name: 'Change' }).click()
  await page.getByLabel('File name').fill('renamed.pdf')
  await plexo.expectNextDownload(origin.sha256)
  await page.getByRole('button', { name: 'Download', exact: true }).click()
  expect((await plexo.waitForStatus('completed')).destinationPath).toBe(
    join(dirs.dest, 'renamed.pdf')
  )
})

test('the category preference persists after restart', async ({ plexo, serve, dirs }) => {
  const origin = await serve({ size: 1024, contentDisposition: 'attachment; filename="photo.jpg"' })
  await (await plexo.newDownload()).fill(origin.url())
  const toggle = plexo.page.getByRole('checkbox', { name: /Organize direct downloads/ })
  await expect(toggle).toBeChecked()
  await toggle.uncheck()
  await expect
    .poll(
      async () =>
        JSON.parse(await readFile(join(dirs.userData, 'app-settings.json'), 'utf8'))
          .categorizeDownloads
    )
    .toBe(false)
  await plexo.relaunch()
  await (await plexo.newDownload()).fill(origin.url())
  await expect(
    plexo.page.getByRole('checkbox', { name: /Organize direct downloads/ })
  ).not.toBeChecked()
})
