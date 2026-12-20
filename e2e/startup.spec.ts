import type { Locator } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readLinuxDesktopEntry,
  refreshLinuxDesktopEntry,
  writeLinuxDesktopEntry
} from '../src/main/autostartDesktop'
import { expect, test, type PlexoApp } from './fixtures'

// Issue #258: Start Plexo minimized in system tray and launch at startup.
// Settings under General: "Launch on startup" and "Start minimized".

const MAGNET = `magnet:?xt=urn:btih:${'ab'.repeat(20)}&dn=startup.test`

async function openSettingsDialog(plexo: PlexoApp): Promise<Locator> {
  await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
  return plexo.page.getByRole('dialog', { name: 'Settings' })
}

test.describe('startup and minimized settings @smoke', () => {
  test('start minimized and launch on startup settings persist across app relaunches', async ({
    plexo,
    dirs
  }) => {
    const initial = await plexo.page.evaluate(() => window.plexo.initialState)
    expect(initial.openAtLogin ?? false).toBe(false)
    expect(initial.startMinimized ?? false).toBe(false)

    await plexo.api.updateSettings({ openAtLogin: true, startMinimized: true })

    const settingsFile = join(dirs.userData, 'app-settings.json')
    const saved = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(saved.openAtLogin).toBe(true)
    expect(saved.startMinimized).toBe(true)

    if (process.platform === 'linux') {
      const desktopPath = join(dirs.userData, 'autostart', 'plexo.desktop')
      expect(existsSync(desktopPath)).toBe(true)
      const desktop = await readFile(desktopPath, 'utf8')
      expect(desktop).toContain('Exec="')
      expect(desktop).toContain('" --minimized')
    }

    await plexo.relaunch()

    const relaunched = await plexo.page.evaluate(() => window.plexo.initialState)
    expect(relaunched.openAtLogin).toBe(true)
    expect(relaunched.startMinimized).toBe(true)

    await plexo.api.updateSettings({ openAtLogin: false, startMinimized: false })
    if (process.platform === 'linux') {
      expect(existsSync(join(dirs.userData, 'autostart', 'plexo.desktop'))).toBe(false)
    }
    await plexo.relaunch()

    const restored = await plexo.page.evaluate(() => window.plexo.initialState)
    expect(restored.openAtLogin).toBe(false)
    expect(restored.startMinimized).toBe(false)
  })

  test('toggling startup and start minimized in settings UI saves and is kept by download reset', async ({
    plexo,
    dirs
  }) => {
    const dialog = await openSettingsDialog(plexo)
    const launchSwitch = dialog.getByRole('switch', { name: 'Launch on startup', exact: true })
    const minimizedSwitch = dialog.getByRole('switch', { name: 'Start minimized', exact: true })

    await expect(launchSwitch).not.toBeChecked()
    await expect(minimizedSwitch).toBeDisabled()

    await launchSwitch.check()
    await expect(minimizedSwitch).toBeEnabled()
    await minimizedSwitch.check()

    await expect(launchSwitch).toBeChecked()
    await expect(minimizedSwitch).toBeChecked()

    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()

    const settingsFile = join(dirs.userData, 'app-settings.json')
    const saved = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(saved.openAtLogin).toBe(true)
    expect(saved.startMinimized).toBe(true)

    // Reopen dialog to verify UI reflects saved settings
    const reopened = await openSettingsDialog(plexo)
    await expect(
      reopened.getByRole('switch', { name: 'Launch on startup', exact: true })
    ).toBeChecked()
    await expect(
      reopened.getByRole('switch', { name: 'Start minimized', exact: true })
    ).toBeChecked()

    // Change a download setting so "Reset to defaults" is enabled, then verify startup toggles stay on.
    await reopened
      .getByRole('button', { name: 'Increase simultaneous downloads', exact: true })
      .click()
    await expect(reopened.getByLabel('Downloads at once')).toHaveText('3')

    await reopened.getByRole('button', { name: 'Reset to defaults', exact: true }).click()
    const confirmDialog = plexo.page.getByRole('alertdialog', {
      name: 'Reset all downloads to defaults?'
    })
    await confirmDialog.getByRole('button', { name: 'Reset to defaults', exact: true }).click()

    await expect(reopened.getByLabel('Downloads at once')).toHaveText('2')
    await expect(
      reopened.getByRole('switch', { name: 'Launch on startup', exact: true })
    ).toBeChecked()
    await expect(
      reopened.getByRole('switch', { name: 'Start minimized', exact: true })
    ).toBeChecked()

    await reopened.getByRole('switch', { name: 'Start minimized', exact: true }).uncheck()
    await reopened.getByRole('switch', { name: 'Launch on startup', exact: true }).uncheck()
    await expect(
      reopened.getByRole('switch', { name: 'Start minimized', exact: true })
    ).toBeDisabled()
    await reopened.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(reopened).toBeHidden()

    const resetSaved = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(resetSaved.openAtLogin).toBe(false)
    expect(resetSaved.startMinimized).toBe(false)
  })

  test('launching with --minimized keeps the window hidden unless a link is passed', async ({
    plexo
  }) => {
    await plexo.quit()
    await plexo.launch({ PLEXO_E2E_HIDE_WINDOW: '0' }, ['--minimized'])
    expect(plexo.alive).toBe(true)

    const hiddenVisible = await plexo.evaluateMain(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible(),
      null
    )
    expect(hiddenVisible).toBe(false)

    await plexo.quit()
    await plexo.launch({ PLEXO_E2E_HIDE_WINDOW: '0' }, ['--minimized', MAGNET])
    await expect
      .poll(() =>
        plexo.evaluateMain(
          ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible(),
          null
        )
      )
      .toBe(true)
    await expect(plexo.page.getByRole('textbox', { name: 'Link' })).toHaveValue(MAGNET)
  })

  test('saved startMinimized setting does not hide a manual launch', async ({ plexo }) => {
    await plexo.api.updateSettings({ startMinimized: true })
    await plexo.quit()
    await plexo.launch({ PLEXO_E2E_HIDE_WINDOW: '0' })

    await expect
      .poll(() =>
        plexo.evaluateMain(
          ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible(),
          null
        )
      )
      .toBe(true)
  })

  test('Linux preserves existing autostart entry when toggling only Start minimized', async ({
    plexo,
    dirs
  }) => {
    test.skip(process.platform !== 'linux', 'Linux XDG autostart only')
    await plexo.quit()

    const autostartDir = join(dirs.userData, 'autostart')
    const desktopPath = join(autostartDir, 'plexo.desktop')
    await mkdir(autostartDir, { recursive: true })
    await writeFile(
      desktopPath,
      '[Desktop Entry]\nType=Application\nName=Plexo\nExec="/usr/bin/plexo"\n',
      'utf8'
    )

    await plexo.launch()
    const initial = await plexo.page.evaluate(() => window.plexo.initialState)
    expect(initial.openAtLogin).toBe(true)
    expect(initial.startMinimized).toBe(false)

    const dialog = await openSettingsDialog(plexo)
    const launchSwitch = dialog.getByRole('switch', { name: 'Launch on startup', exact: true })
    const minimizedSwitch = dialog.getByRole('switch', { name: 'Start minimized', exact: true })
    await expect(launchSwitch).toBeChecked()
    await expect(minimizedSwitch).not.toBeChecked()

    await minimizedSwitch.check()
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()

    expect(existsSync(desktopPath)).toBe(true)
    const updatedDesktop = await readFile(desktopPath, 'utf8')
    expect(updatedDesktop).toContain('" --minimized')
  })

  test('Linux autostart failure does not commit the dialog or leak its other settings', async ({
    plexo,
    dirs
  }) => {
    test.skip(process.platform !== 'linux', 'Linux XDG autostart only')
    const settingsFile = join(dirs.userData, 'app-settings.json')
    const before = JSON.parse(await readFile(settingsFile, 'utf8'))
    // A file where the directory belongs reliably fails even when tests run as root.
    await writeFile(join(dirs.userData, 'autostart'), 'not a directory')
    const dialog = await openSettingsDialog(plexo)
    await dialog.getByRole('switch', { name: 'Launch on startup', exact: true }).check()
    await dialog
      .getByRole('button', { name: 'Increase simultaneous downloads', exact: true })
      .click()
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
    await expect(dialog).toBeVisible()
    expect(JSON.parse(await readFile(settingsFile, 'utf8'))).toEqual(before)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await plexo.api.updateSettings({ speedUnit: 'bits' })
    expect(JSON.parse(await readFile(settingsFile, 'utf8'))).toEqual({
      ...before,
      speedUnit: 'bits'
    })
    await plexo.relaunch()
    const initial = await plexo.page.evaluate(() => window.plexo.initialState)
    expect(initial.openAtLogin).toBe(false)
    expect(initial.downloadsAtOnce).toBe(2)
    expect(initial.speedUnit).toBe('bits')
    expect(initial.downloadsDir).not.toBe('')
    await rm(join(dirs.userData, 'autostart'))
  })

  test('Linux startup refreshes stale AppImage path in autostart entry', async ({
    plexo,
    dirs
  }) => {
    test.skip(process.platform !== 'linux', 'Linux XDG autostart only')
    await plexo.quit()

    const autostartDir = join(dirs.userData, 'autostart')
    const desktopPath = join(autostartDir, 'plexo.desktop')
    await mkdir(autostartDir, { recursive: true })
    await writeFile(
      desktopPath,
      '[Desktop Entry]\nType=Application\nName=Plexo\nExec="/old/Plexo-1.0.0.AppImage" --minimized\n',
      'utf8'
    )

    await plexo.launch({ APPIMAGE: '/new/Plexo-1.0.1.AppImage' })
    const desktop = await readFile(desktopPath, 'utf8')
    expect(desktop).toContain('Exec="/new/Plexo-1.0.1.AppImage" --minimized')
  })

  test('Linux desktop entry helpers refresh AppImage paths, preserve flags, and respect disabled entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'plexo-autostart-'))
    const desktopPath = join(dir, 'autostart', 'plexo.desktop')
    try {
      await writeLinuxDesktopEntry(desktopPath, '/old/Plexo 100%.AppImage', true)
      const initial = await readFile(desktopPath, 'utf8')
      expect(initial).toContain('Exec="/old/Plexo 100%%.AppImage" --minimized')

      // Refreshes stale AppImage path while preserving --minimized when saved setting is unset.
      const updated = await refreshLinuxDesktopEntry(desktopPath, '/new/Plexo-1.0.1.AppImage')
      expect(updated).toBe(true)
      const refreshed = await readFile(desktopPath, 'utf8')
      expect(refreshed).toContain('Exec="/new/Plexo-1.0.1.AppImage" --minimized')

      // No-op when path and minimized flag already match.
      expect(await refreshLinuxDesktopEntry(desktopPath, '/new/Plexo-1.0.1.AppImage')).toBe(false)

      // Respects desktop-environment disabled entries (Hidden=true / X-GNOME-Autostart-enabled=false).
      await writeFile(
        desktopPath,
        '[Desktop Entry]\nType=Application\nExec="/old/Plexo.AppImage"\nHidden=true\n',
        'utf8'
      )
      expect(readLinuxDesktopEntry(desktopPath)?.enabled).toBe(false)
      expect(await refreshLinuxDesktopEntry(desktopPath, '/new/Plexo.AppImage')).toBe(false)

      await writeFile(
        desktopPath,
        '[Desktop Entry]\nType=Application\nExec="/old/Plexo.AppImage"\nX-GNOME-Autostart-enabled=false\n',
        'utf8'
      )
      expect(readLinuxDesktopEntry(desktopPath)?.enabled).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
