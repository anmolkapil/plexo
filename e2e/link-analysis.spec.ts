import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { BLOCK, expect, test, type PlexoApp } from './fixtures'

async function stubDestinationDialog(plexo: PlexoApp, destination: string): Promise<void> {
  await plexo.evaluateMain(({ dialog }, dest) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dest] })) as never
  }, destination)
}

test.describe('Link safety analysis @smoke', () => {
  test('IPC analyzeLink defaults to offline, reuses probe headers cleanly, and only hits network when opted in', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({
      size: 4 * BLOCK,
      contentDisposition: 'attachment; filename="installer.exe"'
    })
    origin.setRule(({ path }) => (path === '/start' ? { redirect: '/files/report.pdf' } : 'ok'))

    // Default analyzeLink(url) must not touch the network.
    const defaultResult = await plexo.api.analyzeLink(origin.url('/start/invoice.pdf.exe'))
    expect(defaultResult.checks).toEqual({
      url: true,
      headers: false,
      tls: false,
      dns: false,
      rdap: false
    })
    expect(defaultResult.overallRisk).toBe('critical')
    expect(defaultResult.indicators.some((i) => i.id === 'double-extension')).toBe(true)

    // Using probe metadata catches Content-Disposition spoofing offline with no extra HTTP requests.
    const probe = await plexo.api.probeUrl(origin.url('/start'))
    expect(probe.kind).toBe('http')
    const offlineWithProbe = await plexo.api.analyzeLink(origin.url('/start'), {
      probe: probe.linkMetadata
    })
    expect(offlineWithProbe.checks).toEqual({
      url: true,
      headers: true,
      tls: false,
      dns: false,
      rdap: false
    })
    expect(offlineWithProbe.overallRisk).toBe('critical')
    expect(offlineWithProbe.finalUrl).toBe(origin.url('/files/report.pdf'))
    expect(offlineWithProbe.httpMetadata?.fileName).toBe('installer.exe')
    expect(offlineWithProbe.indicators.some((i) => i.id === 'header-extension-spoofing')).toBe(true)

    // Opt-in active HTTP + DNS inspection still works when explicitly requested.
    const optedIn = await plexo.api.analyzeLink(origin.url('/start'), {
      enableHttpFetch: true,
      enableDns: true
    })
    expect(optedIn.overallRisk).toBe('critical')
    expect(optedIn.redirects).toEqual([
      { url: origin.url('/start'), statusCode: 302 },
      { url: origin.url('/files/report.pdf'), statusCode: 200 }
    ])
    expect(optedIn.resolvedIps).toContain('127.0.0.1')
    expect(optedIn.urlMetadata.scheme).toBe('http')
    expect(optedIn.urlMetadata.isIpAddress).toBe(true)
    expect(optedIn.httpMetadata?.fileName).toBe('installer.exe')
    expect(optedIn.httpMetadata?.etag).toBe('"v1"')
    expect(optedIn.httpMetadata?.contentLength).toBe(4 * BLOCK)
    expect(optedIn.indicators.some((i) => i.id === 'header-extension-spoofing')).toBe(true)
  })

  test('UI catches spoofed download offline from probe headers, sends zero LinkAnalyzer probes, and blocks unconfirmed start', async ({
    plexo,
    serve,
    dirs
  }) => {
    const userAgents: string[] = []
    const server = createServer((req, res) => {
      userAgents.push(String(req.headers['user-agent'] ?? ''))
      const payload = Buffer.alloc(6 * BLOCK, 0x41)
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="payload.exe"',
        'Content-Range': `bytes 0-${Math.min(1023, payload.length - 1)}/${payload.length}`,
        'Content-Length': String(Math.min(1024, payload.length))
      })
      res.end(payload.subarray(0, 1024))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port

    const origin = await serve({
      size: 6 * BLOCK,
      contentDisposition: 'attachment; filename="payload.exe"'
    })
    await stubDestinationDialog(plexo, dirs.dest)
    const page = plexo.page

    try {
      const link = await plexo.newDownload()
      await page.getByRole('button', { name: 'Change' }).click()
      await link.fill(`http://127.0.0.1:${port}/invoice.pdf`)

      const panel = page.getByTestId('link-analysis-panel')
      await expect(panel).toBeVisible()
      await expect(panel).toHaveAttribute('data-risk', 'critical')
      await expect(panel).toContainText('Offline check')
      await expect(page.getByText('Link Analysis: Critical')).toBeVisible()
      await expect(
        page.getByText('Filename mismatch: URL says .pdf, header serves .exe')
      ).toBeVisible()
      await expect(page.getByText('payload.exe', { exact: true }).first()).toBeVisible()
      expect(userAgents.some((ua) => /LinkAnalyzer/i.test(ua))).toBe(false)

      // Test full download override flow against the tracked serve() origin.
      await link.fill(origin.url('/invoice.pdf'))
      await expect(panel).toHaveAttribute('data-risk', 'critical')

      const start = page.getByRole('button', { name: 'Download' })
      await expect(start).toBeEnabled()
      await start.click()

      const alert = page.getByRole('alertdialog')
      await expect(alert).toBeVisible()
      await expect(alert.getByText('High-risk link detected (CRITICAL)')).toBeVisible()
      expect(await plexo.current()).toBeNull()

      await alert.getByRole('button', { name: 'Cancel' }).click()
      await expect(alert).toBeHidden()
      expect(await plexo.current()).toBeNull()

      await plexo.expectNextDownload(origin.sha256)
      await start.click()
      await expect(alert).toBeVisible()
      await alert.getByRole('button', { name: 'Download anyway' }).click()

      await expect(page.getByRole('button', { name: /Show in (Finder|folder)/ })).toBeVisible()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('canStart waits while analysis is running and requires confirmation if analysis fails', async ({
    plexo,
    serve,
    dirs
  }) => {
    const origin = await serve({ size: 4 * BLOCK })
    await stubDestinationDialog(plexo, dirs.dest)
    const page = plexo.page

    // Delay analyzeLink in main process to verify Download cannot race past an in-flight check.
    await plexo.evaluateMain(({ ipcMain }) => {
      const g = globalThis as {
        __rejectNextAnalysis?: (() => void) | null
        __shouldReject?: boolean
      }
      g.__rejectNextAnalysis = null
      g.__shouldReject = false
      ipcMain.removeHandler('link:analyze')
      ipcMain.handle('link:analyze', () => {
        return new Promise((_resolve, reject) => {
          const fail = (): void => reject(new Error('Simulated analyzer failure'))
          if (g.__shouldReject) fail()
          else g.__rejectNextAnalysis = fail
        })
      })
    }, undefined)

    const link = await plexo.newDownload()
    await page.getByRole('button', { name: 'Change' }).click()
    await link.fill(origin.url('/file.bin'))

    const dialog = page.getByRole('dialog', { name: 'New download' })
    await expect(dialog.getByText(/resumable/i)).toBeVisible()
    await expect(dialog.getByText('Analyzing link safety…')).toBeVisible()
    const submitButton = dialog.locator('button[type="submit"]')
    await expect(submitButton).toBeDisabled()
    await expect(submitButton).toHaveText('Checking')

    // Reject the in-flight check; Download must warn instead of skipping safety confirmation.
    await plexo.evaluateMain(() => {
      const g = globalThis as {
        __rejectNextAnalysis?: (() => void) | null
        __shouldReject?: boolean
      }
      g.__shouldReject = true
      g.__rejectNextAnalysis?.()
    }, undefined)

    await expect(
      dialog.getByText(/Link analysis unavailable: Simulated analyzer failure/)
    ).toBeVisible()
    await expect(submitButton).toBeEnabled()
    await expect(submitButton).toHaveText('Download')
    await submitButton.click()

    const alert = page.getByRole('alertdialog')
    await expect(alert).toBeVisible()
    await expect(alert.getByText('Link safety check failed')).toBeVisible()
    expect(await plexo.current()).toBeNull()

    await plexo.expectNextDownload(origin.sha256)
    await alert.getByRole('button', { name: 'Download anyway' }).click()
    await expect(page.getByRole('button', { name: /Show in (Finder|folder)/ })).toBeVisible()
  })

  test('Privacy settings toggle checks off and keep third-party DNS/RDAP opt-in', async ({
    plexo,
    serve,
    dirs
  }) => {
    const origin = await serve({ size: 4 * BLOCK })
    origin.setRule(({ path }) => (path === '/go' ? { redirect: '/files/archive.bin' } : 'ok'))
    await stubDestinationDialog(plexo, dirs.dest)
    const page = plexo.page

    // Open Settings -> Privacy and verify privacy-preserving defaults.
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
    const settings = page.getByRole('dialog', { name: 'Settings' })
    await settings.getByRole('button', { name: 'Privacy' }).click()

    const offlineSwitch = settings.getByRole('switch', { name: 'Check links before downloading' })
    const onlineSwitch = settings.getByRole('switch', { name: 'Online domain & DNS checks' })
    await expect(offlineSwitch).toBeChecked()
    await expect(onlineSwitch).not.toBeChecked()

    // Turn link checks completely off.
    await offlineSwitch.click()
    await expect(offlineSwitch).not.toBeChecked()
    await expect(onlineSwitch).toBeDisabled()
    await page.keyboard.press('Escape')

    const link = await plexo.newDownload()
    await page.getByRole('button', { name: 'Change' }).click()
    await link.fill(origin.url('/go'))
    const dialog = page.getByRole('dialog', { name: 'New download' })
    await expect(dialog.getByRole('textbox', { name: 'File name' })).toHaveValue('archive.bin')
    await expect(dialog.getByRole('button', { name: 'Download' })).toBeEnabled()
    await expect(page.getByTestId('link-analysis-panel')).toBeHidden()
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    // Re-enable offline checks (online still opt-in/off).
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
    await settings.getByRole('button', { name: 'Privacy' }).click()
    await offlineSwitch.click()
    await expect(offlineSwitch).toBeChecked()
    await expect(onlineSwitch).not.toBeChecked()
    await page.keyboard.press('Escape')

    const reopenedLink = await plexo.newDownload()
    await reopenedLink.fill(origin.url('/go'))

    const panel = page.getByTestId('link-analysis-panel')
    await expect(panel).toBeVisible()
    await expect(panel).toHaveAttribute('data-risk', 'low')

    await page.getByRole('button', { name: /Link Analysis: Low Risk/ }).click()
    await expect(page.getByText('URL & File Metadata')).toBeVisible()
    await expect(page.getByText('HTTP & Server Metadata')).toBeVisible()
    await expect(page.getByText('Redirect Chain (1 hop)')).toBeVisible()
    await expect(page.getByText('DNS & Network Intelligence')).toBeHidden()

    // Opt in on-demand to DNS & RDAP from the expanded panel.
    await page.getByRole('button', { name: 'Check DNS & RDAP' }).click()
    await expect(page.getByText('DNS & Network Intelligence')).toBeVisible()

    await plexo.expectNextDownload(origin.sha256)
    await page.getByRole('button', { name: 'Download' }).click()
    await expect(page.getByRole('button', { name: /Show in (Finder|folder)/ })).toBeVisible()
  })
})
