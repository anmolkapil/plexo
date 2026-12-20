import { DEFAULT_DOWNLOAD_SCHEDULE } from '../src/shared/downloadSchedule'
import { expect, test, type PlexoApp } from './fixtures'

// Observe the app's decision, then keep the test window alive for the next assertion.
async function staysInTray(plexo: PlexoApp): Promise<boolean> {
  return plexo.evaluateMain(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    let prevented = false
    win.once('close', (event) => {
      prevented = event.defaultPrevented
      event.preventDefault()
    })
    win.close()
    return prevented
  }, null)
}

test('quit on close respects the browser default, queued work and manual pause @smoke', async ({
  plexo,
  serve
}) => {
  if (process.platform === 'darwin') {
    await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(plexo.page.getByRole('switch', { name: 'Quit on close when idle' })).toHaveCount(0)
    return
  }

  await plexo.api.updateSettings({ browserExtensionUsed: true })
  await plexo.relaunch()
  expect(await staysInTray(plexo)).toBe(true)
  const toggle = async (): Promise<void> => {
    await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = plexo.page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('switch', { name: 'Quit on close when idle' }).click()
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()
  }
  await toggle()
  expect(await staysInTray(plexo)).toBe(false)
  await plexo.relaunch()
  expect(await staysInTray(plexo)).toBe(false)

  await plexo.evaluateMain(() => {
    const outsideSchedule = new Date(2000, 0, 1, 8).getTime()
    Date.now = () => outsideSchedule
  }, null)
  await plexo.api.updateSettings({
    downloadSchedule: { ...DEFAULT_DOWNLOAD_SCHEDULE, enabled: true }
  })
  const origin = await serve({ size: 1024 })
  const id = await plexo.start(origin.url(), origin.sha256)
  expect((await plexo.byId(id))?.status).toBe('queued')
  expect(await staysInTray(plexo)).toBe(true)
  await plexo.api.pauseDownload(id)
  expect((await plexo.byId(id))?.status).toBe('paused')
  expect(await staysInTray(plexo)).toBe(false)
  await toggle()
  expect(await staysInTray(plexo)).toBe(true)
})
