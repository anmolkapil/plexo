import { execFileSync, spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import {
  connect as netConnect,
  createServer as createTcpServer,
  type AddressInfo,
  type Socket
} from 'node:net'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { crc32 } from 'node:zlib'
import { join } from 'node:path'
import type { NzbDownloadState, UsenetServerInput } from '../src/shared/types'
import type { Locator } from '@playwright/test'
import {
  expect,
  expectNzb,
  LAN_ADDRESS,
  PROJECT_ROOT,
  test,
  treeSha,
  type PlexoApp
} from './fixtures'
import { NewsServer, type NewsFile, type NewsServerOptions } from './newsServer'
import { seededBytes } from './origin'

// Downloading from Usenet: an NZB's articles fetched from a local news server (newsServer.ts),
// decoded and written into their files byte for byte, over every network in use, through the
// faults a real server has. The checks fixture verifies each finished download's folder.

const KB = 1024

// Neither archives nor .par2 files: what these download is checked as it was posted, whatever
// tools the computer has (repairing and unpacking are tested on their own, at the end).
const RELEASE = [
  { name: 'Test.Release.part1.bin', data: seededBytes(200 * KB, 41) },
  { name: 'Test.Release.part2.bin', data: seededBytes(90 * KB + 7, 42) },
  { name: 'Test.Release.txt', data: seededBytes(3 * KB + 1, 43) }
]

let servers: NewsServer[] = []
let folder: string
test.beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'plexo-nzb-'))
})
test.afterEach(async () => {
  await Promise.all(servers.map((server) => server.stop()))
  servers = []
  await rm(folder, { recursive: true, force: true })
})

async function newsServer(options: Partial<NewsServerOptions> = {}): Promise<NewsServer> {
  const server = await new NewsServer({ files: RELEASE, ...options }).start()
  servers.push(server)
  return server
}

/** The server's NZB, saved where a browser would have put it. */
async function nzbOnDisk(server: NewsServer, name = 'Test.Release.nzb'): Promise<string> {
  const path = join(folder, name)
  await writeFile(path, server.nzb())
  return path
}

async function useServer(
  plexo: PlexoApp,
  server: NewsServer,
  settings: Partial<UsenetServerInput> = {}
): Promise<void> {
  await plexo.api.saveUsenetServer({
    host: '127.0.0.1',
    port: server.port,
    tls: false,
    username: '',
    password: '',
    connections: 4,
    ...settings
  })
}

/** A SOCKS5 proxy without auth, IPv4 targets only (greeting, then CONNECT), noting each target.
 * With `refuse`, it notes the target and turns it down: "not allowed by ruleset". */
async function socksProxy({ refuse = false } = {}): Promise<{
  targets: string[]
  port: number
  close: () => Promise<void>
}> {
  const targets: string[] = []
  const proxy = createTcpServer((client) => {
    client.once('data', () => {
      client.write(Buffer.from([0x05, 0x00]))
      client.once('data', (request: Buffer) => {
        const host = [...request.subarray(4, 8)].join('.')
        const port = request.readUInt16BE(8)
        targets.push(`${host}:${port}`)
        if (refuse) {
          client.end(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          return
        }
        const upstream = netConnect(port, host, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          upstream.pipe(client)
          client.pipe(upstream)
        })
        upstream.on('error', () => client.destroy())
        client.on('error', () => upstream.destroy())
      })
    })
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const { port } = proxy.address() as AddressInfo
  return {
    targets,
    port,
    close: () => new Promise<void>((resolve) => proxy.close(() => resolve()))
  }
}

/** An HTTP proxy that only tunnels (CONNECT), noting each target. */
async function httpProxy(): Promise<{
  targets: string[]
  port: number
  close: () => Promise<void>
}> {
  const targets: string[] = []
  const proxy = createServer().on('connect', (request, client: Socket, head: Buffer) => {
    targets.push(request.url ?? '')
    const [host, port] = (request.url ?? '').split(':')
    const upstream = netConnect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
    })
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const { port } = proxy.address() as AddressInfo
  return {
    targets,
    port,
    close: () => new Promise<void>((resolve) => proxy.close(() => resolve()))
  }
}

test.describe('NZB downloads', () => {
  test('an NZB’s files, decoded byte for byte into their folder @smoke', async ({ plexo }) => {
    const server = await newsServer()
    await useServer(plexo, server)

    const id = await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.id).toBe(id)
    expect(done.fileName).toBe('Test.Release')
    expect(done.server).toBe('127.0.0.1')
    expect(done.totalBlocks).toBe(server.articleCount)
    expect(done.missingBytes).toBe(0)
    // Every file cut to its real size, which only the articles knew.
    expect(done.nzbFiles.map((file) => [file.name, file.size])).toEqual(
      RELEASE.map((file) => [file.name, file.data.length])
    )
    expect(new Set(server.served.map((article) => article.messageId)).size).toBe(
      server.articleCount
    )
  })

  test('an indexer’s NZB link is downloaded and named from its headers @smoke', async ({
    plexo
  }) => {
    const server = await newsServer()
    await useServer(plexo, server)
    const indexer: Server = createServer((_request, response) => {
      response.writeHead(200, {
        'Content-Type': 'application/x-nzb',
        'Content-Disposition': 'attachment; filename="Indexer.Release.nzb"'
      })
      response.end(server.nzb())
    })
    await new Promise<void>((resolve) => indexer.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = indexer.address() as AddressInfo
      const link = `http://127.0.0.1:${port}/api?t=get&id=1&apikey=secret`
      const probe = await plexo.api.probeUrl(link)
      expect(probe.kind).toBe('nzb')
      expect(probe.suggestedFileName).toBe('Indexer.Release')

      await plexo.start(link, server.expectedSha())
      const done = await plexo.waitForNzbStatus('completed', 30_000)
      expect(done.fileName).toBe('Indexer.Release')
    } finally {
      indexer.close()
    }
  })

  test('an indexer’s answer in plain XML: an NZB is taken, its error is shown', async ({
    plexo
  }) => {
    const server = await newsServer()
    await useServer(plexo, server)
    const indexer: Server = createServer((request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' })
      response.end(
        request.url?.includes('id=limit')
          ? '<?xml version="1.0" encoding="UTF-8"?>\n<error code="500" description="Request limit reached"/>'
          : server.nzb()
      )
    })
    await new Promise<void>((resolve) => indexer.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = indexer.address() as AddressInfo
      await expect(
        plexo.api.probeUrl(`http://127.0.0.1:${port}/api?t=get&id=limit&apikey=secret`)
      ).rejects.toThrow(/The indexer refused this link: Request limit reached \(error 500\)/)
      const probe = await plexo.api.probeUrl(
        `http://127.0.0.1:${port}/api?t=get&id=1&apikey=secret`
      )
      expect(probe.kind).toBe('nzb')
    } finally {
      indexer.close()
    }
  })

  test('articles the server doesn’t have are left as gaps, and counted', async ({ plexo }) => {
    const server = await newsServer({
      missing: (article) => article.file === 0 && (article.number === 3 || article.number === 7)
    })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.nzbFiles[0].missing).toBe(2)
    expect(done.missingBytes).toBeGreaterThan(0)
    expect(done.blocks.filter((block) => block.status === 'missing')).toHaveLength(2)
    // Asked for once: a missing article doesn't turn up by asking again.
    const asked = server.served.filter((article) => article.fault === 'missing')
    expect(asked).toHaveLength(2)
  })

  test('a server with none of the articles fails the download, leaving nothing', async ({
    plexo
  }) => {
    const server = await newsServer({ missing: () => true })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const failed = await plexo.waitForNzbStatus('error', 30_000)
    expect(failed.error).toMatch(/none of this NZB’s articles/)
    expect(failed.resumable).toBe(false)
  })

  test('a damaged article is fetched again; one damaged every time counts as missing', async ({
    plexo
  }) => {
    const server = await newsServer({
      fault: (article, request) =>
        article.file === 1 && article.number === 2 && request === 1
          ? 'corrupt'
          : article.file === 0 && article.number === 5
            ? 'corrupt'
            : 'ok'
    })
    await useServer(plexo, server)

    // The article damaged every time is a gap in its file.
    const expected = server.expectedSha((article) => article.file === 0 && article.number === 5)
    await plexo.start(await nzbOnDisk(server), expected)
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.nzbFiles[1].missing).toBe(0)
    expect(done.nzbFiles[0].missing).toBe(1)
    const fetches = (file: number, number: number): number =>
      server.served.filter(
        (article) =>
          article.messageId.startsWith(`part${number}of`) && article.messageId.includes(`.${file}.`)
      ).length
    expect(fetches(1, 2)).toBe(2)
    expect(fetches(0, 5)).toBe(2)
  })

  test('connections dropped or stalled mid-article are opened again', async ({ plexo }) => {
    const server = await newsServer({
      fault: (article, request) =>
        request > 1 ? 'ok' : article.number === 2 ? 'cut' : article.number === 4 ? 'stall' : 'ok'
    })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.missingBytes).toBe(0)
    expect(done.networks[0].retries).toBeGreaterThan(0)
  })

  test('signs in, and says so when the password is wrong', async ({ plexo }) => {
    const server = await newsServer({ username: 'reader', password: 'right' })
    await useServer(plexo, server, { username: 'reader', password: 'wrong' })
    await expect(
      plexo.api.testUsenetServer({
        host: '127.0.0.1',
        port: server.port,
        tls: false,
        username: 'reader',
        connections: 4
      })
    ).rejects.toThrow(/username or password/)

    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const failed = await plexo.waitForNzbStatus('error', 30_000)
    expect(failed.error).toMatch(/username or password/)
    expect(failed.resumable).toBe(true)

    // Fixed in the settings, the same download resumes and finishes.
    await useServer(plexo, server, { username: 'reader', password: 'right' })
    await plexo.api.resumeDownload(failed.id)
    await plexo.waitForNzbStatus('completed', 30_000)
  })

  test('a wrong password is put right from the failed download, then it starts again', async ({
    plexo,
    dirs
  }) => {
    const server = await newsServer({ username: 'reader', password: 'right' })
    await useServer(plexo, server, { username: 'reader', password: 'wrong' })
    const nzb = await nzbOnDisk(server)
    await plexo.start(nzb, server.expectedSha())
    const failed = await plexo.waitForNzbStatus('error', 30_000)
    plexo.tracked.delete(failed.id)

    const { page } = plexo
    await page.getByText('Test.Release', { exact: true }).first().click()
    await page.getByRole('button', { name: /^Usenet server 127\.0\.0\.1/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Usenet server' })
    await expect(dialog.getByLabel('Password')).toHaveAttribute('placeholder', 'Saved')
    await dialog.getByLabel('Password').fill('right')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()

    // Nothing of it came in, so it starts over from its NZB, as any such download does.
    await page.getByRole('button', { name: 'Download again' }).click()
    await expect(page.getByRole('textbox', { name: 'Link' })).toHaveValue(nzb)
    // Saved where the test looks, as the folder picker would choose it.
    await plexo.evaluateMain(({ dialog }, dest) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dest] })) as never
    }, dirs.dest)
    await page
      .getByText('Save to', { exact: true })
      .locator('..')
      .getByRole('button', { name: 'Change' })
      .click()
    // The failed one is gone by now: the new one is what the folder gains.
    await plexo.expectNextDownload(server.expectedSha())
    await expect(page.getByText('127.0.0.1', { exact: false }).first()).toBeVisible()
    await page.getByRole('button', { name: 'Download', exact: true }).click()
    await plexo.waitForNzbStatus('completed', 30_000)
  })

  test('a server that turns every connection away is unreachable, not a strike', async ({
    plexo
  }) => {
    const server = await newsServer()
    const { port } = server
    await server.stop()
    servers = []
    await useServer(plexo, server, { port })

    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    // Shown as it is for an HTTP server out of reach: one connection keeps trying, backing off.
    await plexo.waitUntil(
      (state) =>
        state.kind === 'nzb' &&
        state.networks.find((network) => network.id === 'a')?.status === 'unreachable',
      15_000
    )
  })

  test('never more connections than the account allows', async ({ plexo }) => {
    const server = await newsServer({ maxConnections: 2, delayMs: 5 })
    // Set to more than the account has: the server turns the rest away.
    await useServer(plexo, server, { connections: 6 })

    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(server.refused).toBeGreaterThan(0)
    expect(done.missingBytes).toBe(0)
  })

  test('without a news server set up, it says so before starting', async ({ plexo }) => {
    const server = await newsServer()
    const probe = await plexo.api.probeUrl(await nzbOnDisk(server))
    expect(probe.kind).toBe('nzb')
    expect(await plexo.api.usenetServer()).toBeNull()
    await expect(plexo.start(await nzbOnDisk(server), server.expectedSha())).rejects.toThrow(
      /Set up a news server/
    )
  })

  test('pause, quit, relaunch and resume: articles already in aren’t fetched again', async ({
    plexo
  }) => {
    const server = await newsServer({ delayMs: 40 })
    await useServer(plexo, server, { connections: 2 })

    const id = await plexo.start(await nzbOnDisk(server), server.expectedSha())
    await plexo.waitUntil((state) => state.kind === 'nzb' && countDone(state) >= 4)
    await plexo.api.pauseDownload(id)
    const paused = await plexo.waitForNzbStatus('paused')
    const doneBefore = paused.blocks.filter((block) => block.status === 'completed').length

    await plexo.relaunch()
    // No keychain on a test runner: an account without a password is what survives a relaunch.
    expect((await plexo.api.usenetServer())?.host).toBe('127.0.0.1')
    const servedBefore = server.served.length
    await plexo.api.resumeDownload(id)
    await plexo.waitForNzbStatus('completed', 30_000)
    expect(server.served.length - servedBefore).toBeLessThanOrEqual(
      server.articleCount - doneBefore + 2
    )
  })

  test('goes through the proxy set on the network', async ({ plexo }) => {
    const server = await newsServer()
    await useServer(plexo, server, { connections: 2 })
    const { targets, port, close } = await socksProxy()
    try {
      await plexo.api.updateSettings({
        networkPreferences: {
          a: { proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port } }
        }
      })
      await plexo.start(await nzbOnDisk(server), server.expectedSha())
      await plexo.waitForNzbStatus('completed', 30_000)
      expect(targets.length).toBeGreaterThan(0)
      expect(new Set(targets)).toEqual(new Set([`127.0.0.1:${server.port}`]))
    } finally {
      await close()
    }
  })

  test('goes through the proxy set on the download, in place of the network’s own', async ({
    plexo
  }) => {
    const server = await newsServer()
    await useServer(plexo, server, { connections: 2 })
    const own = await socksProxy()
    const network = await socksProxy()
    try {
      // Both set, each to its own proxy: only the download's own may take it.
      await plexo.api.updateSettings({
        networkPreferences: {
          a: { proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port: network.port } }
        }
      })
      await plexo.start(await nzbOnDisk(server), server.expectedSha(), {
        proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port: own.port }
      })
      await plexo.waitForNzbStatus('completed', 30_000)
      expect(own.targets.length).toBeGreaterThan(0)
      expect(new Set(own.targets)).toEqual(new Set([`127.0.0.1:${server.port}`]))
      expect(network.targets).toEqual([])
    } finally {
      await own.close()
      await network.close()
    }
  })

  test('the server test goes through the proxy set on the network, as downloads do', async ({
    plexo
  }) => {
    const server = await newsServer()
    await useServer(plexo, server, { connections: 2 })
    const { targets, port, close } = await socksProxy()
    try {
      await plexo.api.updateSettings({
        networkPreferences: {
          a: { proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port } }
        }
      })
      const input = { host: '127.0.0.1', port: server.port, tls: false, username: '' }
      await plexo.api.testUsenetServer({ ...input, connections: 2 })
      expect(targets).toEqual([`127.0.0.1:${server.port}`])

      // The Test button in the server's settings, the same way.
      const dialog = await openUsenetPage(plexo)
      await dialog.getByRole('button', { name: 'Change server' }).click()
      const form = plexo.page.getByRole('dialog', { name: 'Usenet server' })
      await form.getByRole('button', { name: 'Test' }).click()
      await expect(form.getByText('Connected and signed in.')).toBeVisible()
      expect(targets).toEqual([`127.0.0.1:${server.port}`, `127.0.0.1:${server.port}`])
    } finally {
      await close()
    }
  })

  test('the server test goes through an HTTP proxy too', async ({ plexo }) => {
    const server = await newsServer()
    await useServer(plexo, server, { connections: 2 })
    const { targets, port, close } = await httpProxy()
    try {
      await plexo.api.updateSettings({
        networkPreferences: {
          a: { proxy: { enabled: true, type: 'http', host: '127.0.0.1', port } }
        }
      })
      await plexo.api.testUsenetServer({
        host: '127.0.0.1',
        port: server.port,
        tls: false,
        username: '',
        connections: 2
      })
      expect(targets).toEqual([`127.0.0.1:${server.port}`])
    } finally {
      await close()
    }
  })

  test('a proxy that turns the server away fails the server test, with what it said', async ({
    plexo
  }) => {
    const server = await newsServer()
    await useServer(plexo, server, { connections: 2 })
    const { targets, port, close } = await socksProxy({ refuse: true })
    try {
      await plexo.api.updateSettings({
        networkPreferences: {
          a: { proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port } }
        }
      })
      await expect(
        plexo.api.testUsenetServer({
          host: '127.0.0.1',
          port: server.port,
          tls: false,
          username: '',
          connections: 2
        })
      ).rejects.toThrow(
        /Couldn’t reach 127\.0\.0\.1 through the proxy set on a\. \(SOCKS5 .*Connection not allowed by ruleset\)/
      )
      expect(targets).toEqual([`127.0.0.1:${server.port}`])
    } finally {
      await close()
    }
  })

  test('the server test skips a network left out of new downloads, and its proxy', async ({
    plexo
  }) => {
    test.skip(!LAN_ADDRESS, 'needs a second local address')
    const server = await newsServer()
    const { targets, port, close } = await socksProxy()
    try {
      await plexo.api.updateSettings({
        networkPreferences: {
          a: { off: true, proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port } }
        }
      })
      await plexo.api.testUsenetServer({
        host: '127.0.0.1',
        port: server.port,
        tls: false,
        username: '',
        connections: 2
      })
      expect(targets).toEqual([])
    } finally {
      await close()
    }
  })

  test('the server test says when nothing is listening on the port', async ({ plexo }) => {
    const closed = createTcpServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const { port } = closed.address() as AddressInfo
    await new Promise<void>((resolve) => closed.close(() => resolve()))
    await expect(
      plexo.api.testUsenetServer({
        host: '127.0.0.1',
        port,
        tls: false,
        username: '',
        connections: 2
      })
    ).rejects.toThrow(`127.0.0.1 isn’t accepting connections on port ${port}.`)
  })

  test('the server test says when the address can’t be found', async ({ plexo }) => {
    await expect(
      plexo.api.testUsenetServer({
        host: 'news.plexo-test.invalid',
        port: 119,
        tls: false,
        username: '',
        connections: 2
      })
    ).rejects.toThrow('Couldn’t find news.plexo-test.invalid. Check the address.')
  })

  test('shares the connections across both networks', async ({ plexo }) => {
    test.skip(!LAN_ADDRESS, 'needs a second local address')
    const server = await newsServer({ delayMs: 5 })
    await useServer(plexo, server, { connections: 4 })

    await plexo.start(await nzbOnDisk(server), server.expectedSha(), { networks: ['a', 'b'] })
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    const from = new Set(server.served.map((article) => article.from))
    expect(from).toEqual(new Set(['127.0.0.1', LAN_ADDRESS]))
    for (const network of done.networks.filter((network) => network.enabled)) {
      expect(network.bytesDownloaded).toBeGreaterThan(0)
    }
  })
})

async function useBackup(
  plexo: PlexoApp,
  server: NewsServer,
  settings: Partial<UsenetServerInput> = {}
): Promise<void> {
  await plexo.api.saveUsenetBackup({
    host: '127.0.0.1',
    port: server.port,
    tls: false,
    username: '',
    password: '',
    connections: 2,
    ...settings
  })
}

/** The articles a server was asked for, by message ID. */
const askedFor = (server: NewsServer): Set<string> =>
  new Set(server.served.map((article) => article.messageId))

test.describe('Backup news server', () => {
  const lacking = (article: { file: number; number: number }): boolean =>
    article.file === 0 && (article.number === 3 || article.number === 7)

  test('articles the news server doesn’t have come from the backup server', async ({ plexo }) => {
    const main = await newsServer({ missing: lacking })
    const backup = await newsServer()
    await useServer(plexo, main)
    await useBackup(plexo, backup)

    // Nothing missing in the end: the backup server filled the gaps.
    await plexo.start(
      await nzbOnDisk(main),
      main.expectedSha(() => false)
    )
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.missingBytes).toBe(0)
    expect(done.fromBackup).toBe(2)
    expect(done.backupError).toBeUndefined()
    // Only what the news server lacked was asked of the backup.
    expect(backup.served.every((article) => article.fault === 'ok')).toBe(true)
    expect(askedFor(backup).size).toBe(2)
    // The complete screen says so too, not only the downloading one.
    await plexo.page.getByText('Test.Release', { exact: true }).first().click()
    await expect(plexo.page.getByText('2 articles came from the backup server.')).toBeVisible()
  })

  test('an article neither server has counts as missing', async ({ plexo }) => {
    const main = await newsServer({ missing: lacking })
    const backup = await newsServer({
      missing: (article) => article.file === 0 && article.number === 7
    })
    await useServer(plexo, main)
    await useBackup(plexo, backup)

    const expected = main.expectedSha((article) => article.file === 0 && article.number === 7)
    await plexo.start(await nzbOnDisk(main), expected)
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.nzbFiles[0].missing).toBe(1)
    expect(done.fromBackup).toBe(1)
    expect(done.blocks.filter((block) => block.status === 'missing')).toHaveLength(1)
  })

  test('the backup server isn’t connected to while nothing is missing', async ({ plexo }) => {
    const main = await newsServer()
    const backup = await newsServer()
    await useServer(plexo, main)
    await useBackup(plexo, backup)

    await plexo.start(await nzbOnDisk(main), main.expectedSha())
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.fromBackup).toBeUndefined()
    expect(backup.connections).toBe(0)
  })

  test('a backup server out of reach is waited for, and the download finishes once it answers', async ({
    plexo
  }) => {
    const main = await newsServer({ missing: lacking })
    const backup = await newsServer()
    const { port } = backup
    await backup.stop()
    await useServer(plexo, main)
    await useBackup(plexo, backup, { port })

    await plexo.start(
      await nzbOnDisk(main),
      main.expectedSha(() => false)
    )
    // Not given up on: it keeps trying, and the download waits for it.
    const waiting = await plexo.waitUntil(
      (state) => state.kind === 'nzb' && /can’t be reached/.test(state.backupError ?? ''),
      15_000
    )
    expect(waiting.status).toBe('downloading')
    expect(waiting.kind === 'nzb' && waiting.missingBytes).toBe(0)

    await backup.start(port)
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.missingBytes).toBe(0)
    expect(done.fromBackup).toBe(2)
    expect(done.backupError).toBeUndefined()
  })

  test('a backup server that turns the sign-in down leaves the articles missing', async ({
    plexo
  }) => {
    const main = await newsServer({ missing: lacking })
    const backup = await newsServer({ username: 'reader', password: 'right' })
    await useServer(plexo, main)
    await useBackup(plexo, backup, { username: 'reader', password: 'right' })
    // Tested with the backup's saved password, not the news server's.
    const input = { host: '127.0.0.1', port: backup.port, tls: false, username: 'reader' }
    await plexo.api.testUsenetServer({ ...input, connections: 2 }, true)
    await expect(plexo.api.testUsenetServer({ ...input, connections: 2 })).rejects.toThrow(
      /username or password/
    )

    await useBackup(plexo, backup, { username: 'reader', password: 'wrong' })
    await plexo.start(await nzbOnDisk(main), main.expectedSha())
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.nzbFiles[0].missing).toBe(2)
    expect(done.backupError).toMatch(/didn’t accept the username or password/)
  })

  test('fixed after it turned the sign-in down, the backup server sends what was missing on a resume', async ({
    plexo
  }) => {
    // The first articles, so they're missing well before the download is done.
    const main = await newsServer({
      missing: (article) => article.file === 0 && article.number <= 2,
      delayMs: 200
    })
    const backup = await newsServer({ username: 'reader', password: 'right' })
    await useServer(plexo, main, { connections: 2 })
    await useBackup(plexo, backup, { username: 'reader', password: 'wrong' })

    const id = await plexo.start(
      await nzbOnDisk(main),
      main.expectedSha(() => false)
    )
    await plexo.waitUntil((state) => state.kind === 'nzb' && state.nzbFiles[0].missing === 2)
    await plexo.api.pauseDownload(id)
    const paused = await plexo.waitForNzbStatus('paused')
    expect(paused.backupError).toMatch(/didn’t accept the username or password/)

    await useBackup(plexo, backup, { username: 'reader', password: 'right' })
    await plexo.api.resumeDownload(id)
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.missingBytes).toBe(0)
    expect(done.nzbFiles[0].missing).toBe(0)
    expect(done.fromBackup).toBe(2)
    expect(done.backupError).toBeUndefined()
  })

  test('through the proxy set on the network, the backup server is connected to as well', async ({
    plexo
  }) => {
    const main = await newsServer({ missing: lacking })
    const backup = await newsServer()
    await useServer(plexo, main, { connections: 2 })
    await useBackup(plexo, backup)
    const { targets, port, close } = await socksProxy()
    try {
      await plexo.api.updateSettings({
        networkPreferences: {
          a: { proxy: { enabled: true, type: 'socks5', host: '127.0.0.1', port } }
        }
      })
      await plexo.start(
        await nzbOnDisk(main),
        main.expectedSha(() => false)
      )
      const done = await plexo.waitForNzbStatus('completed', 30_000)
      expect(done.missingBytes).toBe(0)
      expect(done.fromBackup).toBe(2)
      // Every connection the backup server took came through the proxy, none past it.
      expect(backup.connections).toBeGreaterThan(0)
      const toBackup = targets.filter((target) => target === `127.0.0.1:${backup.port}`)
      expect(toBackup).toHaveLength(backup.connections)
      expect(new Set(targets)).toEqual(
        new Set([`127.0.0.1:${main.port}`, `127.0.0.1:${backup.port}`])
      )
    } finally {
      await close()
    }
  })

  test('an article damaged every time on the news server comes from the backup, counted once', async ({
    plexo
  }) => {
    const damaged = (article: { file: number; number: number }): boolean =>
      article.file === 0 && (article.number === 2 || article.number === 5)
    const main = await newsServer({ fault: (article) => (damaged(article) ? 'corrupt' : 'ok') })
    const backup = await newsServer()
    await useServer(plexo, main)
    await useBackup(plexo, backup)

    await plexo.start(
      await nzbOnDisk(main),
      main.expectedSha(() => false)
    )
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.missingBytes).toBe(0)
    expect(done.nzbFiles.every((file) => file.missing === 0)).toBe(true)
    expect(done.fromBackup).toBe(2)
    expect(askedFor(backup).size).toBe(2)
    // The damaged copies' bytes aren't counted on top of the backup's: each byte once.
    expect(done.bytesDownloaded).toBe(done.totalBytes)
    const perNetwork = done.networks.reduce((sum, network) => sum + network.bytesDownloaded, 0)
    expect(perNetwork).toBe(done.totalBytes)
  })

  test.describe('a network with no route to the backup server', () => {
    // a reaches both servers over IPv4; c, IPv6 only, reaches only the news server ("localhost").
    test.use({ appEnv: { PLEXO_E2E_INTERFACES: 'a=127.0.0.1,c=::1' } })

    test('leaves the backup server to the networks that have one', async ({ plexo }) => {
      const main = await newsServer({ missing: lacking, dualStack: true })
      const backup = await newsServer()
      await useServer(plexo, main, { host: 'localhost' })
      await useBackup(plexo, backup)

      await plexo.start(
        await nzbOnDisk(main),
        main.expectedSha(() => false),
        { networks: ['a', 'c'] }
      )
      const done = await plexo.waitForNzbStatus('completed', 30_000)
      expect(done.missingBytes).toBe(0)
      expect(done.fromBackup).toBe(2)
      expect(done.backupError).toBeUndefined()
      expect(new Set(main.served.map((article) => article.from))).toEqual(
        new Set(['127.0.0.1', '::1'])
      )
    })
  })

  test.describe('a news server answering only 430 for a while', () => {
    test.use({ appEnv: { PLEXO_E2E_SILENT_MS: '1500' } })

    test('is still reachable when a connection drops, so the backup keeps its share', async ({
      plexo
    }) => {
      // One connection: the 430s come one after another for 3 s, longer than SILENT_MS, then the
      // connection drops three times on the next article before it comes.
      const main = await newsServer({
        articleBytes: 4 * KB,
        missing: (article) => article.file === 0 && article.number <= 30,
        fault: (article, request) =>
          article.file === 0 && article.number === 31 && request <= 3 ? 'drop' : 'ok',
        delayMs: 100
      })
      const backup = await newsServer({ articleBytes: 4 * KB })
      await useServer(plexo, main, { connections: 1 })
      await useBackup(plexo, backup)

      await plexo.start(
        await nzbOnDisk(main),
        main.expectedSha(() => false),
        { networks: ['a'] }
      )
      const done = await plexo.waitForNzbStatus('completed', 30_000)
      expect(done.fromBackup).toBe(30)
      // Out of reach would have cut the backup to one connection (see shareConnections).
      const unreachable = plexo.sessions
        .flat()
        .some((state) => state.networks.some((network) => network.status === 'unreachable'))
      expect(unreachable).toBe(false)
    })
  })

  test('a backup server connection waits for the next missing article, not a new sign-in', async ({
    plexo
  }) => {
    // Gaps scattered through the NZB, a few articles apart.
    const main = await newsServer({ missing: (article) => article.number % 4 === 0, delayMs: 100 })
    const backup = await newsServer()
    await useServer(plexo, main, { connections: 2 })
    await useBackup(plexo, backup, { connections: 2 })

    await plexo.start(
      await nzbOnDisk(main),
      main.expectedSha(() => false),
      { networks: ['a'] }
    )
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.fromBackup).toBe(main.missingCount)
    expect(backup.connections).toBeLessThanOrEqual(2)
  })
})

/** Speed & data limits, on its Usenet page. */
async function openUsenetPage(plexo: PlexoApp): Promise<Locator> {
  await plexo.page.getByRole('button', { name: /^\d+ networks?/ }).click()
  await plexo.page.getByRole('button', { name: 'Speed & data limits', exact: true }).click()
  const dialog = plexo.page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: /^Usenet/ }).click()
  return dialog
}

/** An indexer answering every request with `server`'s NZB, as an NZB. */
async function indexerFor(server: NewsServer): Promise<{ link: string; close: () => void }> {
  const indexer: Server = createServer((_request, response) => {
    response.writeHead(200, {
      'Content-Type': 'application/x-nzb',
      'Content-Disposition': 'attachment; filename="Indexer.Release.nzb"'
    })
    response.end(server.nzb())
  })
  await new Promise<void>((resolve) => indexer.listen(0, '127.0.0.1', resolve))
  const { port } = indexer.address() as AddressInfo
  return { link: `http://127.0.0.1:${port}/api?t=get&id=1`, close: () => indexer.close() }
}

test.describe('Usenet settings', () => {
  test('the switch in Speed & data limits is saved with the server and kept on restart', async ({
    plexo
  }) => {
    const server = await newsServer()
    const file = join(plexo.dirs.userData, 'usenet-server.json')
    // Saved before there was a switch: on. Its password sealed by a keychain this session can't
    // open (another login's, say).
    const password = Buffer.from('sealed elsewhere').toString('base64')
    await writeFile(
      file,
      JSON.stringify({ host: '127.0.0.1', port: server.port, tls: false, connections: 3, password })
    )
    await plexo.relaunch()
    expect((await plexo.api.usenetServer())?.enabled).toBe(true)

    let dialog = await openUsenetPage(plexo)
    await expect(dialog.getByText(`127.0.0.1:${server.port}`)).toBeVisible()
    await dialog.getByRole('switch', { name: 'Usenet downloads' }).click()
    // Nothing changes until Save.
    expect((await plexo.api.usenetServer())?.enabled).toBe(true)
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(await plexo.api.usenetServer()).toMatchObject({ enabled: false, connections: 3 })
    // Kept for a session that can unseal it.
    expect(JSON.parse(await readFile(file, 'utf-8')).password).toBe(password)

    await plexo.relaunch()
    expect((await plexo.api.usenetServer())?.enabled).toBe(false)
    dialog = await openUsenetPage(plexo)
    await expect(dialog.getByRole('switch', { name: 'Usenet downloads' })).not.toBeChecked()
    // Saving the server from its own form leaves the switch as it is.
    await dialog.getByRole('button', { name: 'Change server' }).click()
    const form = plexo.page.getByRole('dialog', { name: 'Usenet server' })
    await form.getByLabel('Connections').fill('5')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(form).toBeHidden()
    expect(await plexo.api.usenetServer()).toMatchObject({ enabled: false, connections: 5 })
    // Its password field left blank, which can't show a password this session can't unseal.
    expect(JSON.parse(await readFile(file, 'utf-8')).password).toBe(password)
  })

  test('off, an NZB is no Usenet download, and a running one stops connecting and waits', async ({
    plexo
  }) => {
    const server = await newsServer({ delayMs: 40 })
    await useServer(plexo, server, { connections: 2 })
    const nzb = await nzbOnDisk(server)
    const id = await plexo.start(nzb, server.expectedSha())
    await plexo.waitUntil((state) => state.kind === 'nzb' && countDone(state) >= 2)

    await useServer(plexo, server, { connections: 2, enabled: false })
    await expect
      .poll(async () => (await plexo.byId(id))?.status, { timeout: 10_000 })
      .toBe('queued')
    await new Promise((resolve) => setTimeout(resolve, 200))
    const served = server.served.length
    // Paused and resumed while off, it fails before it connects.
    await plexo.api.pauseDownload(id)
    await plexo.api.resumeDownload(id)
    await expect.poll(async () => (await plexo.byId(id))?.status, { timeout: 10_000 }).toBe('error')
    expect((await plexo.byId(id))?.error).toMatch(/Usenet downloads are off/)
    expect(server.served.length).toBe(served)

    // An NZB file can't be downloaded; one by link is a plain file, for another newsreader.
    await expect(plexo.api.probeUrl(nzb)).rejects.toThrow(/Usenet downloads are off/)
    const indexer = await indexerFor(server)
    try {
      const probe = await plexo.api.probeUrl(indexer.link)
      expect(probe.kind).toBe('http')
      expect(probe.suggestedFileName).toBe('Indexer.Release.nzb')
    } finally {
      indexer.close()
    }

    // Back on, the download picks up where it stopped.
    await useServer(plexo, server, { connections: 2, enabled: true })
    await plexo.api.resumeDownload(id)
    await plexo.waitForNzbStatus('completed', 30_000)
  })

  test('off, running and queued NZBs wait rather than fail, and start once it’s back on', async ({
    plexo
  }) => {
    await plexo.api.updateSettings({ downloadsAtOnce: 1 })
    const server = await newsServer({ delayMs: 40 })
    await useServer(plexo, server, { connections: 2 })
    const running = await plexo.start(
      await nzbOnDisk(server, 'First.Release.nzb'),
      server.expectedSha()
    )
    await plexo.waitUntil((state) => state.id === running && countDone(expectNzb(state)) >= 2)
    const queued = await plexo.start(
      await nzbOnDisk(server, 'Second.Release.nzb'),
      server.expectedSha()
    )
    expect((await plexo.byId(queued))?.status).toBe('queued')

    await useServer(plexo, server, { connections: 2, enabled: false })
    // The running one goes back in the queue, which makes room (see pause): the queued one still
    // waits.
    await expect
      .poll(async () => (await plexo.byId(running))?.status, { timeout: 10_000 })
      .toBe('queued')
    await new Promise((resolve) => setTimeout(resolve, 200))
    const waiting = expectNzb((await plexo.byId(queued))!)
    expect(waiting.status).toBe('queued')
    expect(countDone(waiting)).toBe(0)
    expect(waiting.streams).toHaveLength(0)
    expect((await plexo.byId(running))?.status).toBe('queued')

    // Back on, both start without being asked.
    await useServer(plexo, server, { connections: 2, enabled: true })
    for (const id of [running, queued]) {
      await expect
        .poll(async () => (await plexo.byId(id))?.status, { timeout: 30_000 })
        .toBe('completed')
    }
  })

  test('the news server is set up from Speed & data limits', async ({ plexo }) => {
    const server = await newsServer()
    const dialog = await openUsenetPage(plexo)
    await expect(dialog.getByText('No news server set up')).toBeVisible()
    await expect(dialog.getByRole('switch', { name: 'Usenet downloads' })).toBeDisabled()
    await dialog.getByRole('button', { name: 'Set up server' }).click()

    const form = plexo.page.getByRole('dialog', { name: 'Usenet server' })
    await form.getByLabel('Server').fill('127.0.0.1')
    await form.getByRole('switch', { name: 'SSL' }).click()
    await form.getByLabel('Port').fill(String(server.port))
    await form.getByLabel('Connections').fill('2')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(form).toBeHidden()

    await expect(dialog.getByText(`127.0.0.1:${server.port}`)).toBeVisible()
    await expect(dialog.getByRole('switch', { name: 'Usenet downloads' })).toBeChecked()
    // Saved already: the server's own Save is what counts, not Cancel here.
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    expect(await plexo.api.usenetServer()).toMatchObject({
      enabled: true,
      host: '127.0.0.1',
      port: server.port,
      tls: false,
      connections: 2
    })
    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    await plexo.waitForNzbStatus('completed', 30_000)
  })

  test('a saved password goes only to the server and username it was saved for', async ({
    plexo
  }) => {
    const server = await newsServer({ username: 'reader', password: 'right' })
    const elsewhere = { host: 'old.example.com', username: 'reader', password: 'old-secret' }
    await useServer(plexo, server, elsewhere)
    await useBackup(plexo, server, elsewhere)
    // Moved to this server without the password typed again: neither role sends the old one here.
    const moved = { host: '127.0.0.1', port: server.port, tls: false, username: 'reader' }
    for (const backup of [false, true]) {
      await expect(
        plexo.api.testUsenetServer({ ...moved, connections: 2 }, backup)
      ).rejects.toThrow(/username or password/)
    }

    let dialog = await openUsenetPage(plexo)
    await dialog.getByRole('button', { name: 'Change server' }).click()
    const form = plexo.page.getByRole('dialog', { name: 'Usenet server' })
    await expect(form.getByLabel('Password')).toHaveAttribute('placeholder', 'Saved')
    await form.getByLabel('Server').fill('127.0.0.1')
    await expect(form.getByLabel('Password')).toHaveAttribute('placeholder', '')
    await expect(form.getByText(/^Enter the password/)).toBeVisible()
    await form.getByRole('button', { name: 'Test' }).click()
    await expect(form.getByText(/username or password/)).toBeVisible()
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(form).toBeHidden()
    expect(server.passwords).not.toContain('old-secret')
    expect((await plexo.api.usenetServer())?.hasPassword).toBe(false)
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    // The same server and username: the saved password is still used.
    await useServer(plexo, server, { username: 'reader', password: 'right' })
    await plexo.api.testUsenetServer({ ...moved, connections: 2 })
    dialog = await openUsenetPage(plexo)
    await dialog.getByRole('button', { name: 'Change server' }).click()
    await expect(form.getByLabel('Password')).toHaveAttribute('placeholder', 'Saved')
    await expect(form.getByText(/^Enter the password/)).toBeHidden()
    await form.getByRole('button', { name: 'Test' }).click()
    await expect(form.getByText('Connected and signed in.')).toBeVisible()
  })
})

test.describe('Backup server settings', () => {
  test('set up from the Usenet page, kept on restart, and an older file still loads', async ({
    plexo
  }) => {
    const main = await newsServer()
    const backup = await newsServer()
    const file = join(plexo.dirs.userData, 'usenet-server.json')
    // Saved before there was a backup server.
    await writeFile(
      file,
      JSON.stringify({ host: '127.0.0.1', port: main.port, tls: false, connections: 3 })
    )
    await plexo.relaunch()
    expect(await plexo.api.usenetServer()).toMatchObject({ host: '127.0.0.1', connections: 3 })
    expect((await plexo.api.usenetServer())?.backup).toBeUndefined()

    const dialog = await openUsenetPage(plexo)
    await dialog.getByRole('button', { name: 'Set up backup server' }).click()
    const form = plexo.page.getByRole('dialog', { name: 'Backup server' })
    await form.getByLabel('Server').fill('127.0.0.1')
    await form.getByRole('switch').click()
    await form.getByLabel('Port').fill(String(backup.port))
    await form.getByLabel('Connections').fill('2')
    await form.getByRole('button', { name: 'Test' }).click()
    await expect(form.getByText('Connected and signed in.')).toBeVisible()
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(form).toBeHidden()
    await expect(dialog.getByText(`127.0.0.1:${backup.port}`)).toBeVisible()

    // Saving the news server from its own form keeps the backup.
    await dialog.getByRole('button', { name: 'Change server' }).click()
    const mainForm = plexo.page.getByRole('dialog', { name: 'Usenet server' })
    await mainForm.getByLabel('Connections').fill('5')
    await mainForm.getByRole('button', { name: 'Save' }).click()
    await expect(mainForm).toBeHidden()
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    await plexo.relaunch()
    expect(await plexo.api.usenetServer()).toMatchObject({
      enabled: true,
      port: main.port,
      connections: 5,
      backup: { host: '127.0.0.1', port: backup.port, tls: false, connections: 2 }
    })
  })

  test('the backup server is removed from the Usenet page', async ({ plexo }) => {
    const main = await newsServer()
    const backup = await newsServer()
    await useServer(plexo, main)
    await useBackup(plexo, backup)

    const dialog = await openUsenetPage(plexo)
    await expect(dialog.getByText(`127.0.0.1:${backup.port}`)).toBeVisible()
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click()
    await plexo.page
      .getByRole('alertdialog', { name: 'Remove the backup server?' })
      .getByRole('button', { name: 'Remove' })
      .click()
    await expect(dialog.getByText(`127.0.0.1:${backup.port}`)).toBeHidden()
    await expect(dialog.getByRole('button', { name: 'Set up backup server' })).toBeVisible()
    expect((await plexo.api.usenetServer())?.backup).toBeUndefined()
    expect(await plexo.api.usenetServer()).toMatchObject({ port: main.port })
  })

  test('passwords sealed by a keychain this session can’t open stay saved, for either server', async ({
    plexo
  }) => {
    const main = await newsServer()
    const backup = await newsServer()
    const file = join(plexo.dirs.userData, 'usenet-server.json')
    const mainPassword = Buffer.from('main, sealed elsewhere').toString('base64')
    const backupPassword = Buffer.from('backup, sealed elsewhere').toString('base64')
    const at = (port: number): object => ({ host: '127.0.0.1', port, tls: false, connections: 2 })
    await writeFile(
      file,
      JSON.stringify({
        ...at(main.port),
        password: mainPassword,
        backup: { ...at(backup.port), password: backupPassword }
      })
    )
    await plexo.relaunch()
    expect(await plexo.api.usenetServer()).toMatchObject({
      hasPassword: true,
      passwordUnread: true,
      backup: { hasPassword: true, passwordUnread: true }
    })

    // Saving either server without a password typed keeps both as they were.
    const dialog = await openUsenetPage(plexo)
    for (const [button, name] of [
      ['Change backup server', 'Backup server'],
      ['Change server', 'Usenet server']
    ]) {
      await dialog.getByRole('button', { name: button }).click()
      const form = plexo.page.getByRole('dialog', { name })
      await expect(form.getByText(/keychain can’t open it/)).toBeVisible()
      await form.getByLabel('Connections').fill('3')
      await form.getByRole('button', { name: 'Save' }).click()
      await expect(form).toBeHidden()
      const saved = JSON.parse(await readFile(file, 'utf-8'))
      expect([saved.password, saved.backup.password]).toEqual([mainPassword, backupPassword])
    }
  })
})

function countDone(state: NzbDownloadState): number {
  return state.blocks.filter((block) => block.status === 'completed').length
}

// Repairing and unpacking, with the tools installed where the tests run: each test skips itself
// without the ones it needs (GitHub's Linux runners have 7-Zip, not par2).

const installed = (tool: string): boolean =>
  spawnSync(tool, ['--help'], { stdio: 'ignore' }).error === undefined
const SEVEN_ZIP = ['7zz', '7z'].find(installed)
const PAR2 = installed('par2')

const CONTENT = [
  { path: 'movie.mkv', data: seededBytes(150 * KB + 3, 51) },
  { path: 'info.txt', data: seededBytes(2 * KB, 52) }
]

/** What a poster uploads: CONTENT, packed (and given .par2 files) by `make` in a folder of its
 * own, every file there. */
async function posted(
  make: (run: (tool: string, args: string[]) => void) => void
): Promise<NewsFile[]> {
  const dir = join(folder, 'posted')
  await mkdir(dir)
  for (const file of CONTENT) await writeFile(join(dir, file.path), file.data)
  make((tool, args) => execFileSync(tool, args, { cwd: dir, stdio: 'ignore' }))
  for (const file of CONTENT) await rm(join(dir, file.path))
  const names = await readdir(dir)
  return Promise.all(names.map(async (name) => ({ name, data: await readFile(join(dir, name)) })))
}

/** A zip of `entries` as they are, stored: `link` makes one a symbolic link to `data`, which no
 * zip tool on every runner can be asked to keep as it is. */
function zipOf(entries: { name: string; data: string; link?: boolean }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const data = Buffer.from(entry.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(10, 4) // version needed
    local.writeUInt16LE(0x21, 12) // 1980-01-01
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x0314, 4) // made on Unix: the mode below counts
    local.copy(central, 6, 4, 30)
    central.writeUInt32LE(((entry.link ? 0o120777 : 0o100644) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, data)
    centrals.push(central, name)
    offset += local.length + name.length + data.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

const twoGaps = (article: { file: number; number: number }): boolean =>
  article.file === 0 && (article.number === 2 || article.number === 5)

test.describe('NZB repair and unpacking', () => {
  test('gaps are repaired with the .par2 files, then the archive is unpacked and tidied away', async ({
    plexo
  }) => {
    test.skip(!PAR2 || !SEVEN_ZIP, 'needs par2 and 7-Zip')
    const files = await posted((run) => {
      run(SEVEN_ZIP!, ['a', '-mx0', 'Test.Release.7z', 'movie.mkv', 'info.txt'])
      run('par2', ['c', '-s16384', '-r40', '-n2', 'Test.Release.par2', 'Test.Release.7z'])
    })
    // The archive first, so the gaps are in it.
    files.sort((a, b) => Number(a.name.endsWith('.par2')) - Number(b.name.endsWith('.par2')))
    const server = await newsServer({ files, missing: twoGaps })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), treeSha(CONTENT))
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.nzbFiles[0].missing).toBe(2)
    expect(done.postProcess).toMatchObject({ repaired: true, unpacked: true })
    expect(done.postProcess?.unpackedFiles?.sort()).toEqual(['info.txt', 'movie.mkv'])

    await plexo.page.getByText('Test.Release', { exact: true }).first().click()
    await expect(
      plexo.page.getByText('2 missing articles repaired with the .par2 files, then unpacked.')
    ).toBeVisible()
  })

  test('more gaps than the .par2 files can repair fail the download, saying so', async ({
    plexo
  }) => {
    test.skip(!PAR2, 'needs par2')
    const files = [
      { name: 'Test.Release.mkv', data: CONTENT[0].data },
      ...(await posted((run) =>
        run('par2', ['c', '-s16384', '-c1', '-n1', 'Test.Release.par2', 'movie.mkv'])
      ))
    ]
    const server = await newsServer({ files, missing: twoGaps })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const failed = await plexo.waitForNzbStatus('error', 30_000)
    expect(failed.error).toBe(
      '2 articles weren’t on the news server, more than the download’s .par2 files can repair.'
    )
  })

  test('a 7-Zip archive in volumes is unpacked, its volumes tidied away', async ({ plexo }) => {
    test.skip(!SEVEN_ZIP, 'needs 7-Zip')
    const files = await posted((run) =>
      run(SEVEN_ZIP!, ['a', '-mx0', '-v60k', 'Test.Release.7z', 'movie.mkv', 'info.txt'])
    )
    expect(files.map((file) => file.name).sort()).toEqual([
      'Test.Release.7z.001',
      'Test.Release.7z.002',
      'Test.Release.7z.003'
    ])
    const server = await newsServer({ files })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), treeSha(CONTENT))
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess).toMatchObject({ unpacked: true })
  })

  test('what an archive holds goes in beside what was posted, overwriting none of it', async ({
    plexo
  }) => {
    test.skip(!SEVEN_ZIP, 'needs 7-Zip')
    const posts = [{ path: 'info.txt', data: seededBytes(KB, 53) }]
    const files = [
      ...(await posted((run) =>
        run(SEVEN_ZIP!, ['a', '-mx0', 'Test.Release.7z', 'movie.mkv', 'info.txt'])
      )),
      { name: 'info.txt', data: posts[0].data }
    ]
    const server = await newsServer({ files })
    await useServer(plexo, server)

    const unpacked = [CONTENT[0], { path: 'info (2).txt', data: CONTENT[1].data }]
    await plexo.start(await nzbOnDisk(server), treeSha([...posts, ...unpacked]))
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess?.unpackedFiles?.sort()).toEqual(['info (2).txt', 'movie.mkv'])
  })

  test('a password-protected archive is left as posted, saying so', async ({ plexo }) => {
    test.skip(!SEVEN_ZIP, 'needs 7-Zip')
    const files = await posted((run) =>
      run(SEVEN_ZIP!, ['a', '-psecret', 'Test.Release.7z', 'movie.mkv', 'info.txt'])
    )
    const server = await newsServer({ files })
    await useServer(plexo, server)

    // 7-Zip writes what it can before it finds the password wrong: that goes again.
    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess?.unpacked).toBeUndefined()
    expect(done.postProcess?.note).toMatch(/Test\.Release\.7z is password-protected/)
  })

  test('an archive can’t write through a link another one left: neither is unpacked', async ({
    plexo
  }) => {
    test.skip(!SEVEN_ZIP, 'needs 7-Zip')
    test.skip(process.platform === 'win32', 'links need more rights on Windows')
    // Outside the download, a folder of the user's.
    const outside = join(folder, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'notes.txt'), 'mine')
    // The first archive leaves a link to it, the second writes through that link.
    const files = [
      { name: 'A.zip', data: zipOf([{ name: 'Sample', data: outside, link: true }]) },
      {
        name: 'B.zip',
        data: zipOf([
          { name: 'Sample/notes.txt', data: 'overwritten' },
          { name: 'Sample/new.txt', data: 'added' }
        ])
      }
    ]
    const server = await newsServer({ files })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess?.unpacked).toBeUndefined()
    expect(done.postProcess?.note).toMatch(/Plexo couldn’t unpack A\.zip/)
    expect(await readdir(outside)).toEqual(['notes.txt'])
    expect(await readFile(join(outside, 'notes.txt'), 'utf8')).toBe('mine')
  })
})

// RAR archives, made with RAR itself, which no runner has: see e2e/archives/README.md.
const RAR_CONTENT = [
  { path: 'movie.mkv', data: seededBytes(30 * KB + 5, 81) },
  { path: 'info.txt', data: seededBytes(KB, 82) }
]
// 7-Zip opens RAR where its build has the codec (the official one and Debian's do).
const OPENS_RAR = !!SEVEN_ZIP || installed('unrar')

async function archives(...names: string[]): Promise<NewsFile[]> {
  const dir = join(PROJECT_ROOT, 'e2e', 'archives')
  return Promise.all(names.map(async (name) => ({ name, data: await readFile(join(dir, name)) })))
}

/** .par2 files for `files`, as a poster makes them: small blocks, 30% to repair with. */
async function parityFor(files: NewsFile[]): Promise<NewsFile[]> {
  const dir = join(folder, 'parity')
  await mkdir(dir)
  for (const file of files) await writeFile(join(dir, file.name), file.data)
  const names = files.map((file) => file.name)
  execFileSync('par2', ['c', '-s4096', '-r30', '-n1', 'Release.par2', ...names], {
    cwd: dir,
    stdio: 'ignore'
  })
  const made = (await readdir(dir)).filter((name) => name.endsWith('.par2'))
  return Promise.all(made.map(async (name) => ({ name, data: await readFile(join(dir, name)) })))
}

test.describe('NZB repair and unpacking, RAR', () => {
  test('a RAR archive in volumes is unpacked from its first, its volumes tidied away', async ({
    plexo
  }) => {
    test.skip(!OPENS_RAR, 'needs 7-Zip or unrar')
    const files = await archives(
      'Multi.Release.part1.rar',
      'Multi.Release.part2.rar',
      'Multi.Release.part3.rar'
    )
    const server = await newsServer({ files })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), treeSha(RAR_CONTENT))
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess).toMatchObject({ unpacked: true })
    expect(done.postProcess?.unpackedFiles?.sort()).toEqual(['info.txt', 'movie.mkv'])
  })

  test('old-style volumes (.rar, .r00, .r01) with a gap are repaired, then unpacked', async ({
    plexo
  }) => {
    test.skip(!PAR2 || !OPENS_RAR, 'needs par2, and 7-Zip or unrar')
    const volumes = await archives('Old.Release.rar', 'Old.Release.r00', 'Old.Release.r01')
    const server = await newsServer({
      files: [...volumes, ...(await parityFor(volumes))],
      articleBytes: 4 * KB,
      // In the middle volume.
      missing: (article) => article.file === 1 && article.number === 2
    })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), treeSha(RAR_CONTENT))
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.nzbFiles.find((file) => file.name === 'Old.Release.r00')?.missing).toBe(1)
    expect(done.postProcess).toMatchObject({ repaired: true, unpacked: true })

    await plexo.page.getByText('Test.Release', { exact: true }).first().click()
    await expect(
      plexo.page.getByText('1 missing article repaired with the .par2 files, then unpacked.')
    ).toBeVisible()
  })

  for (const [name, what] of [
    ['Locked.rar', 'its files'],
    ['Hidden.rar', 'its file names too']
  ]) {
    test(`a RAR archive with a password on ${what} is left as posted, saying so`, async ({
      plexo
    }) => {
      test.skip(!OPENS_RAR, 'needs 7-Zip or unrar')
      const server = await newsServer({ files: await archives(name) })
      await useServer(plexo, server)

      await plexo.start(await nzbOnDisk(server), server.expectedSha())
      const done = await plexo.waitForNzbStatus('completed', 30_000)
      expect(done.postProcess?.unpacked).toBeUndefined()
      expect(done.postProcess?.note).toBe(
        `${name} is password-protected, which Plexo can’t unpack yet.`
      )
      expect((await readdir(done.destinationPath)).sort()).toEqual([name])

      await plexo.page.getByText('Test.Release', { exact: true }).first().click()
      await expect(plexo.page.getByText(/is password-protected, which Plexo can’t/)).toBeVisible()
    })
  }
})

test.describe('NZB repair and unpacking without the tools', () => {
  // Nowhere to find them: they may be installed outside PATH elsewhere (see findTool).
  test.use({ appEnv: { PATH: join(tmpdir(), 'plexo-no-tools') } })

  test('completes, saying which tool to install', async ({ plexo }) => {
    test.skip(process.platform !== 'linux', 'looks outside PATH on Windows and macOS')
    const server = await newsServer({
      files: [
        { name: 'Test.Release.7z', data: seededBytes(40 * KB, 61) },
        { name: 'Test.Release.par2', data: seededBytes(KB, 62) }
      ],
      missing: (article) => article.file === 0 && article.number === 1
    })
    await useServer(plexo, server)

    await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess?.note).toMatch(/Install par2/)
    await plexo.page.getByText('Test.Release', { exact: true }).first().click()
    await expect(
      plexo.page.getByText(/Install par2 \(par2cmdline\) and Plexo repairs downloads like this/)
    ).toBeVisible()
  })
})

/** Whether process `pid` is still running. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test.describe('NZB unpacking, cancelled', () => {
  // A 7-Zip that prints how far it got, then waits to be killed (e2e/tools/slow/7z).
  const pidFile = join(tmpdir(), `plexo-slow-7z-${process.pid}.pid`)
  test.use({
    appEnv: { PATH: join(PROJECT_ROOT, 'e2e', 'tools', 'slow'), PLEXO_E2E_SLOW_TOOL_PID: pidFile }
  })

  test('shows the stage, and cancelling kills the tool', async ({ plexo }) => {
    test.skip(process.platform === 'win32', 'the stand-in is a shell script')
    const server = await newsServer({
      files: [{ name: 'Test.Release.7z', data: seededBytes(40 * KB, 71) }]
    })
    await useServer(plexo, server)

    const id = await plexo.start(await nzbOnDisk(server), server.expectedSha())
    await plexo.waitUntil(
      (state) => state.kind === 'nzb' && state.postProcess?.percent === 12,
      30_000
    )
    await plexo.page.getByText('Test.Release', { exact: true }).first().click()
    await expect(plexo.page.getByText('Unpacking… 12%')).toBeVisible()
    const pid = Number(await readFile(pidFile, 'utf8'))
    expect(alive(pid)).toBe(true)

    await plexo.api.cancelDownload(id)
    await plexo.waitForNzbStatus('cancelled', 10_000)
    await expect.poll(() => alive(pid)).toBe(false)
    await rm(pidFile, { force: true })
  })
})

test.describe('NZB unpacking, stopped by a quit', () => {
  const pidFile = join(tmpdir(), `plexo-slow-7z-quit-${process.pid}.pid`)
  test.use({
    appEnv: { PATH: join(PROJECT_ROOT, 'e2e', 'tools', 'slow'), PLEXO_E2E_SLOW_TOOL_PID: pidFile }
  })

  test('the tool goes with Plexo, and the download unpacks on Resume', async ({ plexo }) => {
    test.skip(process.platform === 'win32' || !SEVEN_ZIP, 'needs 7-Zip and a shell')
    const files = await posted((run) =>
      run(SEVEN_ZIP!, ['a', '-mx0', 'Test.Release.7z', 'movie.mkv', 'info.txt'])
    )
    const server = await newsServer({ files })
    await useServer(plexo, server)

    const id = await plexo.start(await nzbOnDisk(server), treeSha(CONTENT))
    await plexo.waitUntil(
      (state) => state.kind === 'nzb' && state.postProcess?.percent === 12,
      30_000
    )
    const pid = Number(await readFile(pidFile, 'utf8'))
    await plexo.quit()
    expect(alive(pid)).toBe(false)
    await rm(pidFile, { force: true })

    // Not done, so not completed: it waits for Resume, with the real 7-Zip this time.
    await plexo.relaunch({ PATH: process.env.PATH ?? '' })
    const paused = await plexo.waitForNzbStatus('paused')
    expect(paused.postProcess?.stage).toBe('unpacking')
    await plexo.api.resumeDownload(id)
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess).toMatchObject({ unpacked: true })
  })

  test('stopped once unpacked, it only deletes the archives on Resume', async ({ plexo }) => {
    test.skip(process.platform === 'win32', 'the stand-in is a shell script')
    const server = await newsServer({
      files: [{ name: 'Test.Release.7z', data: seededBytes(40 * KB, 72) }]
    })
    await useServer(plexo, server)

    const id = await plexo.start(await nzbOnDisk(server), treeSha([CONTENT[0]]))
    const unpacking = await plexo.waitUntil(
      (state) => state.kind === 'nzb' && state.postProcess?.percent === 12,
      30_000
    )
    await plexo.quit()
    await rm(pidFile, { force: true })
    // As a quit right after the last move leaves it: unpacked and saved, the archive still there.
    const folder = unpacking.destinationPath
    for (const name of await readdir(folder)) {
      if (name.startsWith('.plexo-unpack-')) await rm(join(folder, name), { recursive: true })
    }
    await writeFile(join(folder, 'movie.mkv'), CONTENT[0].data)
    const manifestPath = join(plexo.dirs.userData, 'downloads', id, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'))
    Object.assign(manifest.state.postProcess, { unpacked: true, unpackedNames: ['movie.mkv'] })
    await writeFile(manifestPath, JSON.stringify(manifest))

    await plexo.relaunch()
    await plexo.waitForNzbStatus('paused')
    await plexo.api.resumeDownload(id)
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess?.unpacked).toBe(true)
    expect(await readdir(folder)).toEqual(['movie.mkv'])
  })

  test('an unpack cut short by a quit isn’t resumed while Usenet is off', async ({ plexo }) => {
    test.skip(process.platform === 'win32' || !SEVEN_ZIP, 'needs 7-Zip and a shell')
    const files = await posted((run) =>
      run(SEVEN_ZIP!, ['a', '-mx0', 'Test.Release.7z', 'movie.mkv', 'info.txt'])
    )
    const server = await newsServer({ files })
    await useServer(plexo, server)

    const id = await plexo.start(await nzbOnDisk(server), treeSha(CONTENT))
    await plexo.waitUntil(
      (state) => state.kind === 'nzb' && state.postProcess?.percent === 12,
      30_000
    )
    await plexo.quit()
    await rm(pidFile, { force: true })
    await plexo.relaunch({ PATH: process.env.PATH ?? '' })
    await plexo.waitForNzbStatus('paused')
    await useServer(plexo, server, { enabled: false })

    await plexo.api.resumeDownload(id)
    const failed = await plexo.waitForNzbStatus('error', 10_000)
    expect(failed.error).toMatch(/Usenet downloads are off/)
    expect(failed.resumable).toBe(true)
    expect(failed.postProcess).toMatchObject({ stage: 'unpacking' })
    expect(failed.postProcess?.unpacked).toBeFalsy()

    // Back on, it unpacks.
    await useServer(plexo, server, { enabled: true })
    await plexo.api.resumeDownload(id)
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess).toMatchObject({ unpacked: true })
  })

  /** Leaves `id` as a crash in the middle of unpacking would: its stage saved, a staging folder
   * with half a file in it, and one file already moved into the download's folder. */
  async function crashedWhileUnpacking(plexo: PlexoApp, id: string, folder: string): Promise<void> {
    await mkdir(join(folder, '.plexo-unpack-crash'))
    await writeFile(join(folder, '.plexo-unpack-crash', 'info.txt'), 'half')
    await writeFile(join(folder, 'movie.mkv'), 'moved before the crash')
    const manifestPath = join(plexo.dirs.userData, 'downloads', id, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'))
    expect(manifest.state.postProcess.stage).toBe('unpacking')
    manifest.state.postProcess.unpackedNames = ['movie.mkv']
    await writeFile(manifestPath, JSON.stringify(manifest))
  }

  test('after a crash mid-unpack, Resume clears what it left and unpacks again', async ({
    plexo
  }) => {
    test.skip(process.platform === 'win32' || !SEVEN_ZIP, 'needs 7-Zip and a shell')
    const files = await posted((run) =>
      run(SEVEN_ZIP!, ['a', '-mx0', 'Test.Release.7z', 'movie.mkv', 'info.txt'])
    )
    const server = await newsServer({ files })
    await useServer(plexo, server)

    const id = await plexo.start(await nzbOnDisk(server), treeSha(CONTENT))
    const unpacking = await plexo.waitUntil(
      (state) => state.kind === 'nzb' && state.postProcess?.percent === 12,
      30_000
    )
    await plexo.quit()
    await rm(pidFile, { force: true })
    await crashedWhileUnpacking(plexo, id, unpacking.destinationPath)

    await plexo.relaunch({ PATH: process.env.PATH ?? '' })
    await plexo.waitForNzbStatus('paused')
    await plexo.api.resumeDownload(id)
    const done = await plexo.waitForNzbStatus('completed', 30_000)
    expect(done.postProcess?.unpackedFiles?.sort()).toEqual(['info.txt', 'movie.mkv'])
    // The tree check: no staging folder, no "movie (2).mkv", the real movie.mkv.
  })

  test('cancelled after a crash mid-unpack, nothing of the download is left', async ({ plexo }) => {
    test.skip(process.platform === 'win32', 'the stand-in is a shell script')
    const server = await newsServer({
      files: [{ name: 'Test.Release.7z', data: seededBytes(40 * KB, 73) }]
    })
    await useServer(plexo, server)

    const id = await plexo.start(await nzbOnDisk(server), server.expectedSha())
    const unpacking = await plexo.waitUntil(
      (state) => state.kind === 'nzb' && state.postProcess?.percent === 12,
      30_000
    )
    await plexo.quit()
    await rm(pidFile, { force: true })
    await crashedWhileUnpacking(plexo, id, unpacking.destinationPath)

    await plexo.relaunch()
    await plexo.waitForNzbStatus('paused')
    await plexo.api.cancelDownload(id)
    await plexo.waitForNzbStatus('cancelled', 10_000)
    await expect(readdir(unpacking.destinationPath)).rejects.toThrow(/ENOENT/)
  })
})
