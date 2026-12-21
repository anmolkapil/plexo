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

test('Settings explains download proxy precedence and exclusions', async ({ plexo }) => {
  await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = plexo.page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: /^Proxy\b/ }).click()
  await expect(
    dialog.getByText(
      'HTTP and Usenet downloads use the per-download proxy first, then the global proxy, then the selected network’s proxy, or connect directly if none is configured. Link checks, torrents, and Telegram do not use the download proxy.',
      { exact: true }
    )
  ).toBeVisible()
})
