import { expect, test } from './fixtures'

test('proxy options are available before entering a single link', async ({ plexo }) => {
  await plexo.newDownload()
  const dialog = plexo.page.getByRole('dialog', { name: 'New download' })
  const enable = dialog.getByRole('checkbox', { name: 'Enable proxy' })
  await expect(dialog.getByLabel('Host / IP')).toHaveCount(0)
  await enable.check()
  await expect(dialog.getByLabel('Host / IP')).toBeVisible()
  await enable.uncheck()
  await expect(dialog.getByLabel('Host / IP')).toHaveCount(0)
})

test('batch proxy options are available at import and carried to review', async ({
  plexo,
  serve
}) => {
  const origin = await serve({ size: 1024 })
  const page = plexo.page
  await page.getByRole('button', { name: 'New download' }).first().click()
  await page.getByRole('button', { name: 'Batch import' }).click()
  const dialog = page.getByRole('dialog', { name: 'Batch import' })
  await dialog.getByRole('checkbox', { name: 'Enable proxy' }).check()
  await dialog.getByLabel('Host / IP').pressSequentially('127.0.0.1')
  await dialog.getByLabel(/^Password/).fill('batch-secret')
  await page.locator('#batch-links').fill(origin.url())
  await page.getByRole('button', { name: 'Add (1)' }).click()
  await expect(page.getByRole('checkbox', { name: 'Enable proxy' })).toBeChecked()
  await expect(page.getByLabel('Host / IP')).toHaveValue('127.0.0.1')
  await expect(page.getByLabel(/^Password/)).toHaveValue('batch-secret')
})
