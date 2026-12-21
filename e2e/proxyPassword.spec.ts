import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { NetworkPreferences, ProxyConfig } from '../src/shared/types'
import type { Locator } from '@playwright/test'
import { BLOCK, expect, test, type PlexoApp } from './fixtures'

// A network's proxy password (main/settings.ts) is sealed with the keychain in app-settings.json,
// as the news server's is, and never sent to the window. Without a keychain (a Linux runner with
// no keyring) a password typed is kept only until Plexo quits.

const USERNAME = 'reader'
const SECRET = 'proxy-secret-4f1c'

/** An HTTP proxy that tunnels only for USERNAME:SECRET, answering 407 to anything else. */
async function authProxy(): Promise<{
  port: number
  accepted: () => number
  refused: () => number
  close: () => Promise<void>
}> {
  let accepted = 0
  let refused = 0
  const expected = `Basic ${Buffer.from(`${USERNAME}:${SECRET}`).toString('base64')}`
  const proxy = createServer()
  proxy.on('connect', (request, client, head) => {
    if (request.headers['proxy-authorization'] !== expected) {
      refused++
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    accepted++
    const [host, port] = request.url!.split(':')
    const target = connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) target.write(head)
      target.pipe(client)
      client.pipe(target)
    })
    target.on('error', () => client.destroy())
    client.on('error', () => target.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  return {
    port: (proxy.address() as AddressInfo).port,
    accepted: () => accepted,
    refused: () => refused,
    close: () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections()
        proxy.close(() => resolve())
      })
  }
}

/** Whether this session can seal a password: the same check main makes. */
function canSeal(plexo: PlexoApp): Promise<boolean> {
  return plexo.electronApp.evaluate(
    ({ safeStorage }) =>
      safeStorage.isEncryptionAvailable() &&
      !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
  )
}

const settingsFile = (plexo: PlexoApp): string => join(plexo.dirs.userData, 'app-settings.json')

/** The network preferences the window was given at launch. */
function windowPreferences(plexo: PlexoApp): Promise<NetworkPreferences> {
  return plexo.page.evaluate(() => window.plexo.initialState.networkPreferences)
}

const proxyAt = (port: number): ProxyConfig => ({
  enabled: true,
  type: 'http',
  host: '127.0.0.1',
  port,
  username: USERNAME
})

test.describe('proxy passwords', () => {
  test('are saved sealed, sign in through the proxy, and are kept on relaunch', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 8 * BLOCK })
    const proxy = await authProxy()
    try {
      const sealing = await canSeal(plexo)
      await plexo.api.updateSettings({
        networkPreferences: { a: { proxy: { ...proxyAt(proxy.port), password: SECRET } } }
      })
      expect(await readFile(settingsFile(plexo), 'utf-8')).not.toContain(SECRET)

      await plexo.start(origin.url(), origin.sha256)
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(0)
      expect(proxy.refused()).toBe(0)

      // As the window sends it when another field changes: no password, which keeps the saved one.
      await plexo.api.updateSettings({
        networkPreferences: { a: { customName: 'Office', proxy: proxyAt(proxy.port) } }
      })
      expect(await readFile(settingsFile(plexo), 'utf-8')).not.toContain(SECRET)

      await plexo.relaunch()
      const shown = (await windowPreferences(plexo)).a
      expect(shown.customName).toBe('Office')
      expect(shown.proxy?.password).toBeUndefined()
      if (!sealing) {
        // No keychain: it was kept only until Plexo quit.
        expect(shown.proxy?.hasPassword).toBeUndefined()
        return
      }
      expect(shown.proxy?.hasPassword).toBe(true)

      const acceptedBefore = proxy.accepted()
      await plexo.start(origin.url(), origin.sha256, { fileName: 'again.bin' })
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(acceptedBefore)
      expect(proxy.refused()).toBe(0)
    } finally {
      await proxy.close()
    }
  })

  test('saved in the clear by an older version, one is sealed at launch and still signs in', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 8 * BLOCK })
    const proxy = await authProxy()
    try {
      await plexo.quit()
      await writeFile(
        settingsFile(plexo),
        JSON.stringify({
          networkPreferences: { a: { proxy: { ...proxyAt(proxy.port), password: SECRET } } }
        })
      )
      await plexo.launch()
      const saved = await readFile(settingsFile(plexo), 'utf-8')
      if (await canSeal(plexo)) {
        expect(saved).not.toContain(SECRET)
        expect(JSON.parse(saved).networkPreferences.a.proxy.sealedPassword).toEqual(
          expect.any(String)
        )
      } else {
        // Nothing to seal it with: kept as it was rather than lost.
        expect(JSON.parse(saved).networkPreferences.a.proxy.password).toBe(SECRET)
      }
      const shown = (await windowPreferences(plexo)).a.proxy
      expect(shown?.password).toBeUndefined()
      expect(shown?.hasPassword).toBe(true)

      await plexo.start(origin.url(), origin.sha256)
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(0)
      expect(proxy.refused()).toBe(0)
    } finally {
      await proxy.close()
    }
  })

  test('a saved password goes only to the proxy and username it was saved for', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 8 * BLOCK })
    const first = await authProxy()
    const other = await authProxy()
    try {
      await plexo.api.updateSettings({
        networkPreferences: { a: { proxy: { ...proxyAt(first.port), password: SECRET } } }
      })
      // Pointed at another proxy with the password left empty, as the form sends it: dropped.
      await plexo.api.updateSettings({ networkPreferences: { a: { proxy: proxyAt(other.port) } } })
      const saved = JSON.parse(await readFile(settingsFile(plexo), 'utf-8'))
      expect(saved.networkPreferences.a.proxy).toMatchObject({ port: other.port })
      expect(saved.networkPreferences.a.proxy.password).toBeUndefined()
      expect(saved.networkPreferences.a.proxy.sealedPassword).toBeUndefined()

      // Turned away for want of a password, it keeps retrying: seen once is enough.
      const id = await plexo.start(origin.url(), origin.sha256)
      await expect.poll(() => other.refused(), { timeout: 15_000 }).toBeGreaterThan(0)
      await plexo.api.pauseDownload(id)
      expect(other.accepted()).toBe(0)
      expect(first.accepted()).toBe(0)

      // The same address written with or without IPv6 brackets is the same proxy.
      if (await canSeal(plexo)) {
        const at = (host: string): ProxyConfig => ({ ...proxyAt(first.port), host })
        await plexo.api.updateSettings({
          networkPreferences: { a: { proxy: { ...at('::1'), password: SECRET } } }
        })
        await plexo.api.updateSettings({ networkPreferences: { a: { proxy: at('[::1]') } } })
        const kept = JSON.parse(await readFile(settingsFile(plexo), 'utf-8'))
        expect(kept.networkPreferences.a.proxy.sealedPassword).toEqual(expect.any(String))
      }
    } finally {
      await first.close()
      await other.close()
    }
  })
})

test.describe('the network’s proxy form', () => {
  test.beforeEach(async ({ plexo }) => {
    test.skip(!(await canSeal(plexo)), 'needs a keychain to keep the password across a launch')
    await plexo.api.updateSettings({
      networkPreferences: { a: { proxy: { ...proxyAt(8080), password: SECRET } } }
    })
    await plexo.relaunch()
    expect(await savedProxy(plexo)).toMatchObject({ sealedPassword: expect.any(String) })
    await plexo.newDownload()
  })

  test('keeps the saved password when another field changes, and Clear removes it', async ({
    plexo
  }) => {
    const { sealedPassword } = await savedProxy(plexo)
    const form = await openProxyForm(plexo)
    const password = form.getByLabel(/^Password/)
    await expect(password).toHaveValue('')
    await expect(password).toHaveAttribute('placeholder', 'Saved')
    await form.getByLabel('Name').fill('Office')
    await form.getByRole('button', { name: 'Done' }).click()
    await expect(form).toBeHidden()
    await expect.poll(() => savedProxy(plexo)).toMatchObject({ sealedPassword })
    const preferences = JSON.parse(await readFile(settingsFile(plexo), 'utf-8')).networkPreferences
    expect(preferences.a.customName).toBe('Office')

    await openProxyForm(plexo)
    await form.getByRole('button', { name: 'Clear saved password' }).click()
    await expect(form.getByLabel(/^Password/)).not.toHaveAttribute('placeholder', 'Saved')
    await form.getByRole('button', { name: 'Done' }).click()
    await expect(form).toBeHidden()
    await expect.poll(() => savedProxy(plexo)).toEqual({ ...proxyAt(8080) })
  })

  test('drops the saved password when the host changes and none is typed', async ({ plexo }) => {
    const form = await openProxyForm(plexo)
    await form.getByLabel('Host / IP').fill('proxy.example.test')
    const password = form.getByLabel(/^Password/)
    await expect(password).not.toHaveAttribute('placeholder', 'Saved')
    await expect(
      form.getByText(/only goes to the proxy and username it was saved for/)
    ).toBeVisible()
    await form.getByRole('button', { name: 'Done' }).click()
    await expect(form).toBeHidden()
    await expect
      .poll(() => savedProxy(plexo))
      .toEqual({ ...proxyAt(8080), host: 'proxy.example.test' })
    expect(await readFile(settingsFile(plexo), 'utf-8')).not.toContain(SECRET)
  })
})

/** Network a's proxy as app-settings.json has it. */
async function savedProxy(plexo: PlexoApp): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(settingsFile(plexo), 'utf-8')).networkPreferences.a.proxy
}

/** Opens network a's edit form from New download. */
async function openProxyForm(plexo: PlexoApp): Promise<Locator> {
  await plexo.page
    .getByRole('button', { name: /^Configure proxy/ })
    .first()
    .click()
  const form = plexo.page.getByRole('dialog', { name: /^Edit / })
  await expect(form).toBeVisible()
  return form
}

/** The download proxy as the window was given it at launch. */
function windowDownloadProxy(plexo: PlexoApp): Promise<ProxyConfig | undefined> {
  return plexo.page.evaluate(() => window.plexo.initialState.downloadProxy)
}

/** The download proxy as app-settings.json has it, or undefined when none is saved. */
async function savedDownloadProxy(plexo: PlexoApp): Promise<Record<string, unknown> | undefined> {
  return JSON.parse(await readFile(settingsFile(plexo), 'utf-8')).downloadProxy
}

test.describe('the download proxy', () => {
  test('stands in for the networks’ own proxies while on, and hands back when turned off', async ({
    plexo,
    serve
  }) => {
    const throughDownload = await serve({ size: 4 * BLOCK })
    const throughNetwork = await serve({ size: 4 * BLOCK })
    const download = await authProxy()
    const network = await authProxy()
    try {
      // Either proxy would tunnel these downloads: only the download proxy may take the first.
      await plexo.api.updateSettings({
        downloadProxy: { ...proxyAt(download.port), password: SECRET },
        networkPreferences: { a: { proxy: { ...proxyAt(network.port), password: SECRET } } }
      })
      await plexo.start(throughDownload.url(), throughDownload.sha256)
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(download.accepted()).toBeGreaterThan(0)
      expect(download.refused()).toBe(0)
      expect(network.accepted()).toBe(0)

      // Off again: the next download goes over the network's own proxy instead.
      await plexo.api.updateSettings({
        downloadProxy: { ...proxyAt(download.port), enabled: false }
      })
      await plexo.start(throughNetwork.url(), throughNetwork.sha256)
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(network.accepted()).toBeGreaterThan(0)
      expect(network.refused()).toBe(0)
    } finally {
      await download.close()
      await network.close()
    }
  })

  test('its password is sealed, never sent to the window, and kept across a launch', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 8 * BLOCK })
    const proxy = await authProxy()
    try {
      const sealing = await canSeal(plexo)
      await plexo.api.updateSettings({
        downloadProxy: { ...proxyAt(proxy.port), password: SECRET }
      })
      expect(await readFile(settingsFile(plexo), 'utf-8')).not.toContain(SECRET)

      await plexo.start(origin.url(), origin.sha256)
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(0)
      expect(proxy.refused()).toBe(0)

      // As the window sends it when another field changes: no password, which keeps the saved one.
      await plexo.api.updateSettings({ downloadProxy: proxyAt(proxy.port) })
      expect(await readFile(settingsFile(plexo), 'utf-8')).not.toContain(SECRET)

      await plexo.relaunch()
      const shown = await windowDownloadProxy(plexo)
      expect(shown?.password).toBeUndefined()
      if (!sealing) {
        // No keychain: it was kept only until Plexo quit.
        expect(shown?.hasPassword).toBeUndefined()
        return
      }
      expect(shown?.hasPassword).toBe(true)

      const acceptedBefore = proxy.accepted()
      await plexo.start(origin.url(), origin.sha256, { fileName: 'again.bin' })
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(acceptedBefore)
      expect(proxy.refused()).toBe(0)
    } finally {
      await proxy.close()
    }
  })
})

test.describe('the download proxy form', () => {
  test.beforeEach(async ({ plexo }) => {
    test.skip(!(await canSeal(plexo)), 'needs a keychain to keep the password across a launch')
    await plexo.api.updateSettings({ downloadProxy: { ...proxyAt(8080), password: SECRET } })
    await plexo.relaunch()
    expect(await savedDownloadProxy(plexo)).toMatchObject({ sealedPassword: expect.any(String) })
  })

  test('shows the saved password without giving it away, and drops it when the host changes', async ({
    plexo
  }) => {
    const { sealedPassword } = (await savedDownloadProxy(plexo))!
    const page = plexo.page
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('button', { name: /^Proxy/ }).click()
    await expect(dialog.getByRole('heading', { name: 'Download proxy' })).toBeVisible()

    // Enabled, the fields show the saved password as there, never as text.
    await dialog.getByRole('switch').click()
    const password = dialog.getByLabel(/^Password/)
    await expect(password).toHaveValue('')
    await expect(password).toHaveAttribute('placeholder', 'Saved')
    await expect(dialog.getByLabel('Host / IP')).toHaveValue('127.0.0.1')

    // A changed host with no password typed drops the saved one, as the network's form does.
    await dialog.getByLabel('Host / IP').fill('proxy.example.test')
    await expect(
      dialog.getByText(/only goes to the proxy and username it was saved for/)
    ).toBeVisible()
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
    await expect
      .poll(() => savedDownloadProxy(plexo))
      .toEqual({ ...proxyAt(8080), host: 'proxy.example.test' })
    expect(await readFile(settingsFile(plexo), 'utf-8')).not.toContain(SECRET)
    expect(sealedPassword).toEqual(expect.any(String))
  })

  test('keeps the saved password when only the switch changes, and the sidebar says where it points', async ({
    plexo
  }) => {
    const { sealedPassword } = (await savedDownloadProxy(plexo))!
    const page = plexo.page
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('button', { name: /^Proxy/ }).click()
    await expect(dialog.getByRole('button', { name: /^Proxy/ })).toHaveAttribute(
      'aria-current',
      'page'
    )

    // Off and back on without retyping anything: the saved password stays.
    const proxySection = dialog.locator('section', { hasText: 'Proxy server' })
    const enabled = proxySection.getByRole('switch')
    await enabled.click()
    await enabled.click()
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(() => savedDownloadProxy(plexo)).toMatchObject({ sealedPassword })
  })
})

test.describe('the download’s own proxy', () => {
  const manifestOf = (plexo: PlexoApp, id: string): Promise<string> =>
    readFile(join(plexo.dirs.userData, 'downloads', id, 'manifest.json'), 'utf-8')

  test('stands in for the download proxy and the networks’ own, for that download only', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 4 * BLOCK })
    const later = await serve({ size: 4 * BLOCK })
    const own = await authProxy()
    const global = await authProxy()
    const network = await authProxy()
    try {
      // Every level is set, each to its own proxy: only the download's own may take this one.
      await plexo.api.updateSettings({
        downloadProxy: { ...proxyAt(global.port), password: SECRET },
        networkPreferences: { a: { proxy: { ...proxyAt(network.port), password: SECRET } } }
      })
      await plexo.start(origin.url(), origin.sha256, {
        proxy: { ...proxyAt(own.port), password: SECRET }
      })
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(own.accepted()).toBeGreaterThan(0)
      expect(own.refused()).toBe(0)
      expect(global.accepted()).toBe(0)
      expect(network.accepted()).toBe(0)

      // The next download takes none of that: it starts on Auto, over the download proxy.
      await plexo.start(later.url(), later.sha256)
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(global.accepted()).toBeGreaterThan(0)
      expect(network.accepted()).toBe(0)
    } finally {
      await own.close()
      await global.close()
      await network.close()
    }
  })

  test('its password is sealed in the download’s manifest, and a relaunch resumes through it', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 32 * BLOCK })
    const proxy = await authProxy()
    try {
      const sealing = await canSeal(plexo)
      const id = await plexo.start(origin.url(), origin.sha256, {
        proxy: { ...proxyAt(proxy.port), password: SECRET }
      })
      await expect.poll(() => proxy.accepted(), { timeout: 15_000 }).toBeGreaterThan(0)
      await plexo.api.pauseDownload(id)

      // Never in the clear, with or without a keychain; and not in the request either.
      const manifest = JSON.parse(await manifestOf(plexo, id))
      expect(await manifestOf(plexo, id)).not.toContain(SECRET)
      expect(manifest.requestPayload.proxy).toBeUndefined()
      if (sealing) {
        expect(manifest.sealedProxy).toEqual(expect.any(String))
      } else {
        expect(manifest.sealedProxy).toBeUndefined()
        return
      }

      const acceptedBefore = proxy.accepted()
      await plexo.relaunch()
      await plexo.api.resumeDownload(id)
      await plexo.waitForHttpStatus('completed', 30_000)
      if (sealing) {
        // The whole rest of the file came over the same proxy, its password unsealed.
        expect(proxy.accepted()).toBeGreaterThan(acceptedBefore)
        expect(proxy.refused()).toBe(0)
      }
    } finally {
      await proxy.close()
    }
  })

  for (const unavailable of ['no keychain', 'decryption error', 'disabled sealed proxy'] as const) {
    test(`fails closed when its proxy is unavailable after restart: ${unavailable}`, async ({
      plexo,
      serve
    }) => {
      const origin = await serve({ size: 32 * BLOCK })
      const own = await authProxy()
      const global = await authProxy()
      const network = await authProxy()
      try {
        if (unavailable !== 'no keychain') {
          test.skip(!(await canSeal(plexo)), 'needs a keychain to restore a sealed proxy')
        }
        if (unavailable === 'no keychain') {
          await plexo.evaluateMain(({ safeStorage }) => {
            safeStorage.isEncryptionAvailable = () => false
          }, undefined)
        }
        await plexo.api.updateSettings({
          downloadProxy: { ...proxyAt(global.port), password: SECRET },
          networkPreferences: { a: { proxy: { ...proxyAt(network.port), password: SECRET } } }
        })
        const reached = origin.hold(8 * BLOCK)
        const id = await plexo.start(origin.url(), origin.sha256, {
          proxy: { ...proxyAt(own.port), password: SECRET }
        })
        await reached
        await plexo.waitUntil((state) => state.bytesDownloaded > 0)
        await plexo.api.pauseDownload(id)
        await plexo.waitForHttpStatus('paused')
        const partial = `${(await plexo.currentHttp())!.destinationPath}.plexo`
        const disabledSealed =
          unavailable === 'disabled sealed proxy'
            ? await plexo.evaluateMain(
                ({ safeStorage }, proxy) =>
                  safeStorage.encryptString(JSON.stringify(proxy)).toString('base64'),
                { ...proxyAt(own.port), enabled: false, password: SECRET }
              )
            : undefined
        await plexo.quit()
        origin.release()
        const before = await readFile(partial)
        const manifestPath = join(plexo.dirs.userData, 'downloads', id, 'manifest.json')
        const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'))
        expect(manifest.proxyRequired).toBe(true)
        if (unavailable === 'no keychain') {
          expect(manifest.sealedProxy).toBeUndefined()
        } else {
          manifest.sealedProxy =
            disabledSealed ?? Buffer.from('invalid encrypted proxy').toString('base64')
          await writeFile(manifestPath, JSON.stringify(manifest))
        }
        const requests = origin.log.length
        const ownRequests = own.accepted() + own.refused()
        await plexo.launch()
        const restored = await plexo.currentHttp()
        expect(restored?.id).toBe(id)
        expect(restored?.bytesDownloaded).toBeGreaterThan(0)
        expect(restored?.error).toMatch(/proxy.*restor/i)
        expect(restored?.error).toMatch(/keychain.*restart|start.*again/i)
        await plexo.api.resumeDownload(id).catch(() => undefined)
        await plexo.page.waitForTimeout(1500)
        expect((await plexo.currentHttp())?.status).not.toBe('completed')
        expect(origin.log.length).toBe(requests)
        expect(own.accepted() + own.refused()).toBe(ownRequests)
        expect(global.accepted() + global.refused()).toBe(0)
        expect(network.accepted() + network.refused()).toBe(0)
        expect(await readFile(partial)).toEqual(before)
      } finally {
        origin.release()
        await own.close()
        await global.close()
        await network.close()
      }
    })
  }

  test('an unrelated non-resumable error remains non-resumable after restart', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 32 * BLOCK })
    const reached = origin.hold(8 * BLOCK)
    try {
      const id = await plexo.start(origin.url(), origin.sha256)
      await reached
      await plexo.api.pauseDownload(id)
      await plexo.waitForHttpStatus('paused')
      await plexo.quit()
      origin.release()
      const path = join(plexo.dirs.userData, 'downloads', id, 'manifest.json')
      const manifest = JSON.parse(await readFile(path, 'utf-8'))
      manifest.state.status = 'error'
      manifest.state.error = 'The source file changed and cannot be resumed.'
      manifest.state.resumable = false
      await writeFile(path, JSON.stringify(manifest))
      const requests = origin.log.length
      await plexo.launch()
      expect(await plexo.currentHttp()).toMatchObject({
        id,
        status: 'error',
        error: 'The source file changed and cannot be resumed.',
        resumable: false
      })
      await plexo.api.resumeDownload(id)
      await plexo.page.waitForTimeout(1500)
      expect(origin.log.length).toBe(requests)
      expect(await plexo.currentHttp()).toMatchObject({ status: 'error', resumable: false })
    } finally {
      origin.release()
    }
  })

  test('the New download form sets one, its password going with the start', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 4 * BLOCK })
    const proxy = await authProxy()
    try {
      // Started from the UI, this lands where the form's Save to says: the OS folder picker,
      // stubbed here to the test's folder (see stubNativeUi in ui.spec).
      await plexo.evaluateMain(({ dialog }, dest) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dest] })) as never
      }, plexo.dirs.dest)
      await plexo.newDownload()
      const form = plexo.page.getByRole('dialog', { name: 'New download' })
      await form.getByRole('textbox', { name: 'Link' }).fill(origin.url())
      await expect(form.getByText('resumable')).toBeVisible()
      await form.getByRole('button', { name: 'Change', exact: true }).click()

      await form.getByRole('checkbox', { name: 'Enable proxy' }).check()
      await form.getByLabel('Host / IP').fill('127.0.0.1')
      await form.getByLabel('Port').fill(String(proxy.port))
      await form.getByLabel(/^User/).fill(USERNAME)
      await form.getByLabel(/^Password/).fill(SECRET)

      await plexo.expectNextDownload(origin.sha256)
      await form.getByRole('button', { name: 'Download', exact: true }).click()
      await expect(form).toBeHidden()
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(0)
      expect(proxy.refused()).toBe(0)
    } finally {
      await proxy.close()
    }
  })
})
