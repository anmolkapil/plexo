import { BLOCK, expect, test, type PlexoApp } from './fixtures'

async function stubDestinationDialog(plexo: PlexoApp, destination: string): Promise<void> {
  await plexo.evaluateMain(({ dialog }, dest) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dest] })) as never
  }, destination)
}

test.describe('OSINT link analysis @smoke', () => {
  test('IPC analyzeLink follows redirects and extracts OSINT metadata and spoofing risk', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({
      size: 4 * BLOCK,
      contentDisposition: 'attachment; filename="installer.exe"'
    })
    origin.setRule(({ path }) => (path === '/start' ? { redirect: '/files/report.pdf' } : 'ok'))

    const result = await plexo.api.analyzeLink(origin.url('/start'))

    expect(result.overallRisk).toBe('critical')
    expect(result.riskScore).toBeGreaterThanOrEqual(90)
    expect(result.finalUrl).toBe(origin.url('/files/report.pdf'))
    expect(result.redirects).toEqual([
      { url: origin.url('/start'), statusCode: 302 },
      { url: origin.url('/files/report.pdf'), statusCode: 200 }
    ])
    expect(result.resolvedIps).toContain('127.0.0.1')
    expect(result.urlMetadata.scheme).toBe('http')
    expect(result.urlMetadata.isIpAddress).toBe(true)
    expect(result.httpMetadata?.fileName).toBe('installer.exe')
    expect(result.httpMetadata?.etag).toBe('"v1"')
    expect(result.httpMetadata?.contentLength).toBe(4 * BLOCK)
    expect(result.indicators.some((i) => i.id === 'header-extension-spoofing')).toBe(true)
  })

  test('UI displays OSINT panel, intercepts critical spoofed link before download, and allows explicit override', async ({
    plexo,
    serve,
    dirs
  }) => {
    const origin = await serve({
      size: 6 * BLOCK,
      contentDisposition: 'attachment; filename="payload.exe"'
    })
    await stubDestinationDialog(plexo, dirs.dest)
    const page = plexo.page

    const link = await plexo.newDownload()
    await page.getByRole('button', { name: 'Change' }).click()
    await link.fill(origin.url('/invoice.pdf'))

    const panel = page.getByTestId('link-analysis-panel')
    await expect(panel).toBeVisible()
    await expect(panel).toHaveAttribute('data-risk', 'critical')
    await expect(page.getByText('Link Analysis: Critical')).toBeVisible()
    await expect(
      page.getByText('Filename mismatch: URL says .pdf, header serves .exe')
    ).toBeVisible()
    await expect(page.getByText('payload.exe', { exact: true }).first()).toBeVisible()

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
  })

  test('UI keeps low-risk local link unblocked and reveals redirect/HTTP/DNS metadata when expanded', async ({
    plexo,
    serve,
    dirs
  }) => {
    const origin = await serve({ size: 4 * BLOCK })
    origin.setRule(({ path }) => (path === '/go' ? { redirect: '/files/archive.bin' } : 'ok'))
    await stubDestinationDialog(plexo, dirs.dest)
    const page = plexo.page

    const link = await plexo.newDownload()
    await page.getByRole('button', { name: 'Change' }).click()
    await link.fill(origin.url('/go'))

    const panel = page.getByTestId('link-analysis-panel')
    await expect(panel).toBeVisible()
    await expect(panel).toHaveAttribute('data-risk', 'low')

    await page.getByRole('button', { name: /Link Analysis: Low Risk/ }).click()
    await expect(page.getByText('URL & File Metadata')).toBeVisible()
    await expect(page.getByText('HTTP & Server Metadata')).toBeVisible()
    await expect(page.getByText('DNS & Network Intelligence')).toBeVisible()
    await expect(page.getByText('Redirect Chain (1 hop)')).toBeVisible()

    await plexo.expectNextDownload(origin.sha256)
    await page.getByRole('button', { name: 'Download' }).click()
    await expect(page.getByRole('button', { name: /Show in (Finder|folder)/ })).toBeVisible()
  })
})
