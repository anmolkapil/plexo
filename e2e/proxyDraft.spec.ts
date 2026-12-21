import { expect, test } from './fixtures'

test('keeps an unsaved global proxy password when navigating settings pages', async ({ plexo }) => {
  await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = plexo.page.getByRole('dialog', { name: 'Settings' })
  const proxy = dialog.getByRole('button', { name: /^Proxy\b/ })
  await proxy.click()
  await dialog.locator('section', { hasText: 'Proxy server' }).getByRole('switch').click()
  await dialog.getByLabel('Host / IP').fill('proxy.example.test')
  const password = dialog.getByLabel(/^Password/)
  await password.fill('unsaved-password-123')

  await dialog.getByRole('button', { name: /^All downloads\b/ }).click()
  await proxy.click()
  await expect(dialog.getByLabel('Host / IP')).toHaveValue('proxy.example.test')
  await expect(password).toHaveValue('unsaved-password-123')

  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})
