import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from './fixtures'

// Reproducible Plexo (Electron) loopback throughput for the HTTP speed path.
// Uses a fast origin (no per-piece setImmediate) so the fixture is not the bottleneck.
// Cap notes: CDN/WAN/TLS/disk — this fixture is localhost HTTP → staging file.

const MIB = 1024 * 1024
const SIZE = 128 * MIB

function fill(buf: Buffer, offset: number): void {
  for (let i = 0; i < buf.length; i++) buf[i] = (offset + i) & 0xff
}

function sha256Streaming(size: number): string {
  const hash = createHash('sha256')
  const chunk = Buffer.alloc(MIB)
  for (let pos = 0; pos < size; pos += chunk.length) {
    const n = Math.min(chunk.length, size - pos)
    fill(chunk.subarray(0, n), pos)
    hash.update(chunk.subarray(0, n))
  }
  return hash.digest('hex')
}

async function fastOrigin(size: number): Promise<{ url: string; sha256: string; close: () => Promise<void> }> {
  const digest = sha256Streaming(size)
  const server: Server = createServer((req, res) => {
    const range = req.headers.range
    let start = 0
    let end = size - 1
    if (typeof range === 'string' && range.startsWith('bytes=')) {
      const [a, b] = range.slice(6).split('-')
      start = Number(a)
      end = b === '' || b == null ? size - 1 : Number(b)
    }
    const length = end - start + 1
    res.writeHead(206, {
      'Content-Length': String(length),
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Accept-Ranges': 'bytes',
      ETag: '"speed-v1"',
      'Content-Type': 'application/octet-stream'
    })
    const chunk = Buffer.alloc(256 * 1024)
    let pos = start
    const write = (): void => {
      while (pos <= end) {
        const n = Math.min(chunk.length, end - pos + 1)
        fill(chunk.subarray(0, n), pos)
        pos += n
        if (!res.write(chunk.subarray(0, n))) {
          res.once('drain', write)
          return
        }
      }
      res.end()
    }
    write()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no port')
  return {
    url: `http://127.0.0.1:${addr.port}/files/test.bin`,
    sha256: digest,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  }
}

test.describe('loopback HTTP speed @speed', () => {
  // Production-sized blocks (fixtures default to 64 KiB for request-count tests).
  test.use({ appEnv: { PLEXO_E2E_BLOCK_BYTES: String(8 * MIB) } })

  test('Auto concurrency saturates a local unlimited origin', async ({ plexo }, testInfo) => {
    test.setTimeout(120_000)
    const origin = await fastOrigin(SIZE)
    try {
      const started = Date.now()
      await plexo.start(origin.url, origin.sha256, { connections: 'auto' })
      const state = await plexo.waitForHttpStatus('completed', 90_000)
      const sec = (Date.now() - started) / 1000
      const mibs = SIZE / MIB / sec
      const peak =
        state.kind === 'http' ? Math.max(state.peakStreams ?? 0, state.streams.length) : 0
      const report = {
        when: new Date().toISOString(),
        sizeMiB: SIZE / MIB,
        seconds: Number(sec.toFixed(3)),
        MBps: Number(mibs.toFixed(1)),
        peakStreams: peak,
        hit200MBps: mibs >= 200
      }
      mkdirSync(testInfo.outputDir, { recursive: true })
      writeFileSync(join(testInfo.outputDir, 'speed-report.json'), JSON.stringify(report, null, 2))
      // eslint-disable-next-line no-console
      console.log('[plexo-speed]', JSON.stringify(report))
      expect(state.bytesDownloaded).toBe(SIZE)
      // Electron main + staging file on loopback; soft floor for regression, hard 200 from raw Node script.
      expect(mibs).toBeGreaterThan(40)
    } finally {
      await origin.close()
    }
  })
})
