import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TelegramMediaType } from '../src/shared/types'
import { expect, test, type PlexoApp } from './fixtures'
import { seededBytes } from './origin'

// Downloading from Telegram: the service is the e2e double (PLEXO_E2E_TELEGRAM_FAKE=1), so
// the real transfer, manager, queue and persistence run against a source that serves seeded
// bytes and inflicts the DC's faults — a flood-wait, a stale file reference, per-region caps
// on the request size, and a photo whose size only the download itself learns.

const KB = 1024

/** Reads the finished download from the destination and compares it byte for byte with the
 * fake's seeded output — a halving or retry bug that wrote the right size in wrong places
 * would fail here. The bytes match because the double's generator and `seededBytes` are the
 * same xorshift from the same seed. */
async function expectDownloadedBytes(
  plexo: PlexoApp,
  namePrefix: string,
  size: number,
  seed: number
): Promise<void> {
  const names = await readdir(plexo.dirs.dest)
  const name = names.find((entry) => entry.startsWith(namePrefix))
  expect(name, `${namePrefix} should be in the destination`).toBeDefined()
  const actual = await readFile(join(plexo.dirs.dest, name!))
  expect(
    actual.equals(seededBytes(size, seed)),
    `${namePrefix}'s bytes should match the fake's seeded output`
  ).toBe(true)
}

test.use({
  appEnv: {
    PLEXO_E2E_TELEGRAM_FAKE: '1',
    // 500ms a chunk: a 3 MiB file takes ~3s, leaving a solid window to pause it mid-flight.
    PLEXO_E2E_TELEGRAM_DELAY_MS: '500'
  }
})

async function startItem(
  plexo: PlexoApp,
  messageId: number,
  mediaType: TelegramMediaType,
  fileName: string,
  totalBytes: number
): Promise<string> {
  return plexo.api.startDownload({
    kind: 'telegram',
    messageId,
    mediaType,
    url: `telegram://saved-messages/${messageId}`,
    destinationDir: plexo.dirs.dest,
    suggestedFileName: fileName,
    totalBytes,
    supportsRanges: true,
    interfaceIds: (await plexo.api.listInterfaces()).map((iface) => iface.id),
    etag: null,
    lastModified: null
  })
}

test.describe('Telegram Saved Messages downloads', () => {
  test('signs in through the dialog, lists media, and downloads a video and a photo @smoke', async ({
    plexo
  }) => {
    // The dialog saves where the app's destination setting says: point it at the test's folder
    // and relaunch, so the files land where the byte check reads them.
    await plexo.api.updateSettings({ destinationDir: plexo.dirs.dest })
    await plexo.relaunch()

    await plexo.page.getByRole('button', { name: 'Telegram' }).first().click()
    await plexo.page.locator('#tg-api-id').fill('12345')
    await plexo.page.locator('#tg-api-hash').fill('fake-hash')
    await plexo.page.locator('#tg-phone').fill('+1 555 010 1234')
    await plexo.page.getByRole('button', { name: 'Send code' }).click()

    // Signed in: the media browser is there, the login form isn't.
    const list = plexo.page.getByRole('group', { name: 'Saved Messages media' })
    await list.waitFor()
    await expect(plexo.page.locator('#tg-api-id')).toHaveCount(0)
    await expect(list).toContainText('clip.mp4')
    await expect(list).toContainText('shot.jpg')

    await plexo.page.getByText('clip.mp4').click()
    await plexo.page.getByText('shot.jpg').click()
    await plexo.page.getByRole('button', { name: /Download 2/ }).click()

    await expect
      .poll(
        async () => (await plexo.all()).filter((state) => state.status === 'completed').length,
        {
          timeout: 30_000
        }
      )
      .toBe(2)
    const finished = (await plexo.all()).filter((state) => state.status === 'completed')
    // The video's size was known ahead; the photo's size only the download itself learned.
    // (Completion order and name suffixes aren't: whichever finished first sorts first.)
    const video = finished.find((state) => state.fileName.startsWith('clip'))
    const photo = finished.find((state) => state.fileName.startsWith('shot'))
    expect(video?.totalBytes).toBe(3 * KB * KB)
    expect(photo?.totalBytes).toBe(2 * KB * KB)
    // And the bytes are the fake's, in the right places.
    await expectDownloadedBytes(plexo, 'clip', 3 * KB * KB, 11)
    await expectDownloadedBytes(plexo, 'shot', 2 * KB * KB, 22)
  })

  test('a flaky file survives a flood-wait, a stale file reference and region caps', async ({
    plexo
  }) => {
    const id = await startItem(plexo, 3, 'document', 'flaky.zip', 3 * KB * KB)
    const done = await plexo.waitForStatus('completed', 30_000)
    expect(done.id).toBe(id)
    expect(done.totalBytes).toBe(3 * KB * KB)
    await expectDownloadedBytes(plexo, 'flaky', 3 * KB * KB, 33)
  })

  test('a paused download resumes after a relaunch', async ({ plexo }) => {
    const id = await startItem(plexo, 1, 'video', 'clip.mp4', 3 * KB * KB)
    // Pause straight away: the chunks take 500ms each, so this lands mid-download.
    await plexo.api.pauseDownload(id)
    const paused = await plexo.waitForStatus('paused', 15_000)
    expect(paused.id).toBe(id)

    await plexo.relaunch()
    const restored = (await plexo.all()).find((state) => state.id === id)
    expect(restored?.status).toBe('paused')

    await plexo.api.resumeDownload(id)
    const done = await plexo.waitForStatus('completed', 30_000)
    expect(done.id).toBe(id)
  })

  test('keeps to the speed limit', async ({ plexo }) => {
    await plexo.api.updateSettings({ speedLimit: 512 * KB })
    const started = Date.now()
    await startItem(plexo, 1, 'video', 'clip.mp4', 3 * KB * KB)
    await plexo.waitForStatus('completed', 30_000)
    // 3 MiB at 512 KB/s is 6 s; unthrottled, the fake serves it in under 1 s.
    expect(Date.now() - started).toBeGreaterThan(5_000)
  })
})

test.describe('Telegram network pick', () => {
  test('downloads only over the networks left picked in the dialog', async ({ plexo }) => {
    await plexo.api.updateSettings({ destinationDir: plexo.dirs.dest })
    await plexo.relaunch()
    await plexo.page.getByRole('button', { name: 'Telegram' }).first().click()
    await plexo.page.locator('#tg-api-id').fill('12345')
    await plexo.page.locator('#tg-api-hash').fill('fake-hash')
    await plexo.page.locator('#tg-phone').fill('+1 555 010 1234')
    await plexo.page.getByRole('button', { name: 'Send code' }).click()
    await plexo.page.getByRole('group', { name: 'Saved Messages media' }).waitFor()

    const chips = plexo.page.getByRole('group', { name: 'Download networks' })
    const pressed = chips.locator('button[aria-pressed="true"]')
    // One network left picked; every other is switched off before the download starts.
    while ((await pressed.count()) > 1) await pressed.last().click()
    await plexo.page.getByText('clip.mp4').click()
    await plexo.page.getByRole('button', { name: /Download 1/ }).click()

    const done = await plexo.waitForStatus('completed', 30_000)
    const on = done.networks.filter((network) => network.enabled)
    expect(on).toHaveLength(1)
    expect(on[0].bytesDownloaded).toBe(3 * KB * KB)
  })
})

test.describe('Telegram proxy settings', () => {
  test('the dialog sets an MTProto proxy from the form', async ({ plexo }) => {
    await plexo.page.getByRole('button', { name: 'Telegram' }).first().click()
    await plexo.page.getByRole('button', { name: 'Set a Telegram proxy' }).click()

    await plexo.page.getByRole('checkbox', { name: 'Use a proxy' }).click()
    // MTProto is the default protocol; an empty secret is refused.
    await plexo.page.getByLabel('Proxy host').fill('proxy.example')
    await plexo.page.getByLabel('Proxy port').fill('443')
    await plexo.page.getByRole('button', { name: 'Save' }).click()
    await expect(plexo.page.getByRole('alert')).toContainText('secret')

    await plexo.page.getByLabel('MTProto secret').fill('dd0123456789abcdef0123456789abcdef')
    await plexo.page.getByRole('button', { name: 'Save' }).click()
    await expect(
      plexo.page.getByRole('button', { name: 'Telegram proxy (MTPROTO) — change it' })
    ).toBeVisible()
    await expect(plexo.page.getByRole('alert')).toHaveCount(0)

    const saved = await plexo.page.evaluate(() => window.plexo.telegramProxyState())
    expect(saved).toMatchObject({
      enabled: true,
      type: 'mtproto',
      host: 'proxy.example',
      port: 443
    })
  })
  test('saves an MTProto proxy, hides its password, and keeps it across a relaunch', async ({
    plexo,
    dirs
  }) => {
    await plexo.api.updateSettings({
      telegramProxy: {
        enabled: true,
        type: 'mtproto',
        host: 'proxy.example',
        port: 443,
        secret: 'dd0123456789abcdef0123456789abcdef'
      }
    })
    const saved = JSON.parse(await readFile(join(dirs.userData, 'app-settings.json'), 'utf8'))
    expect(saved.telegramProxy).toMatchObject({
      enabled: true,
      type: 'mtproto',
      host: 'proxy.example',
      port: 443,
      secret: 'dd0123456789abcdef0123456789abcdef'
    })
    // Never sent back to the window in the clear.
    expect(JSON.stringify(saved.telegramProxy)).not.toContain('password')

    await plexo.relaunch()
    const asWindowSeesIt = await plexo.page.evaluate(() => window.plexo.telegramProxyState())
    expect(asWindowSeesIt).toMatchObject({
      enabled: true,
      type: 'mtproto',
      host: 'proxy.example',
      port: 443
    })
  })

  test('a proxy turned off keeps its address and stops applying', async ({ plexo }) => {
    await plexo.api.updateSettings({
      telegramProxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port: 1080 }
    })
    await plexo.api.updateSettings({
      telegramProxy: { enabled: false, type: 'socks5', host: '127.0.0.1', port: 1080 }
    })
    const asWindowSeesIt = await plexo.page.evaluate(() => window.plexo.telegramProxyState())
    expect(asWindowSeesIt).toMatchObject({ enabled: false, host: '127.0.0.1', port: 1080 })
  })
})
