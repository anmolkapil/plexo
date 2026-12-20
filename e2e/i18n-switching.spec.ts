import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { expect, type PlexoApp } from './fixtures'
import { test } from './i18n-fixtures'

async function chooseChinese(plexo: PlexoApp): Promise<Locator> {
  await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = plexo.page.getByRole('dialog', { name: 'Settings', exact: true })
  await dialog.getByRole('button', { name: 'Language', exact: true }).click()
  await plexo.page.getByRole('menuitemradio', { name: '简体中文 (test)', exact: true }).click()
  return dialog
}

async function savedLanguage(plexo: PlexoApp): Promise<string> {
  const settings = JSON.parse(
    await readFile(join(plexo.dirs.userData, 'app-settings.json'), 'utf8')
  ) as { language: string }
  return settings.language
}

/** Exercise the real updater's translated response on every OS; only native dialog display is
 * stubbed. The macOS menu additionally checks that the language-change callback rebuilt it. */
async function expectMainLanguage(plexo: PlexoApp, language: 'en' | 'zh-CN'): Promise<void> {
  if (process.platform === 'darwin') {
    const labels = await plexo.evaluateMain(
      ({ Menu }) => Menu.getApplicationMenu()?.items[0].submenu?.items.map((item) => item.label),
      null
    )
    expect(labels).toContain(language === 'en' ? 'Check for Updates…' : '检查更新 (test)')
  }
  await plexo.api.checkForUpdates()
  const message = await plexo.evaluateMain(({ app, dialog }) => {
    let shown: string | undefined
    const original = dialog.showMessageBox
    dialog.showMessageBox = ((options: Electron.MessageBoxOptions) => {
      shown = options.message
      return Promise.resolve({ response: 0, checkboxChecked: false })
    }) as typeof dialog.showMessageBox
    try {
      const requireApp = process
        .getBuiltinModule('node:module')
        .createRequire(app.getAppPath() + '/package.json')
      requireApp('electron-updater').autoUpdater.emit('update-not-available')
      return shown
    } finally {
      dialog.showMessageBox = original
    }
  }, null)
  expect(message).toBe(language === 'en' ? 'You’re up to date' : '已是最新版本 (test)')
}

test.describe('language switching @smoke', () => {
  // Share one isolated build rather than rebuilding it in each parallel worker.
  test.describe.configure({ mode: 'default' })

  test('Cancel discards a drafted language without changing either process or disk', async ({
    plexo
  }) => {
    const dialog = await chooseChinese(plexo)
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('en')
    expect(await savedLanguage(plexo)).toBe('en')
    await expectMainLanguage(plexo, 'en')
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('en')
    expect(await savedLanguage(plexo)).toBe('en')
    await expectMainLanguage(plexo, 'en')
    await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(dialog.getByRole('button', { name: 'Language', exact: true })).toHaveText(
      'English'
    )
  })

  test('Save applies translations in both processes and restores them after restart', async ({
    plexo
  }) => {
    const dialog = await chooseChinese(plexo)
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
    expect(await savedLanguage(plexo)).toBe('zh-CN')
    await expectMainLanguage(plexo, 'zh-CN')
    await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: '语言 (test)', exact: true })).toBeVisible()
    // This key is intentionally absent from the partial fixture locale.
    await expect(
      dialog.getByText('Applies on Save. Currently covers menus, update dialogs and notifications.')
    ).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()

    await plexo.relaunch()
    expect(await plexo.page.evaluate(() => window.plexo.initialState.language)).toBe('zh-CN')
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
    await expectMainLanguage(plexo, 'zh-CN')
    await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(plexo.page.getByRole('button', { name: '语言 (test)', exact: true })).toHaveText(
      '简体中文 (test)'
    )
  })

  test('failed Save preserves both languages and the draft can be retried', async ({ plexo }) => {
    const dialog = await chooseChinese(plexo)
    // Windows can launch Electron through a shell. Block the file the main process
    // actually stages, using its PID rather than the launcher's.
    const mainPid = await plexo.evaluateMain(() => process.pid, null)
    const temporaryPath = join(plexo.dirs.userData, `app-settings.json.${mainPid}.tmp`)
    await mkdir(temporaryPath)
    try {
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(dialog.getByRole('alert')).toBeVisible()
      await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
      expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('en')
      expect(await savedLanguage(plexo)).toBe('en')
      await expectMainLanguage(plexo, 'en')
      await expect(dialog.getByRole('button', { name: 'Language', exact: true })).toHaveText(
        '简体中文 (test)'
      )
    } finally {
      await rm(temporaryPath, { recursive: true, force: true })
    }

    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await savedLanguage(plexo)).toBe('zh-CN')
    expect(await plexo.page.evaluate(() => document.documentElement.lang)).toBe('zh-CN')
    await expectMainLanguage(plexo, 'zh-CN')
  })
})
