#!/usr/bin/env node
/**
 * Reproducible local throughput check for the HTTP speed path.
 *
 * Measures:
 *  1) Raw multi-Range loopback fetch (Node http) — network/disk/CPU ceiling without Electron.
 *  2) Adaptive concurrency simulation (LaneControl-style trial/keep) on a synthetic speed curve.
 *
 * Usage:
 *   node scripts/measure-loopback-speed.mjs
 *   node scripts/measure-loopback-speed.mjs --size 512 --streams 16
 *
 * Target reference: ~200 MB/s when NIC/disk allow. Loopback usually exceeds that; a real CDN
 * or single uplink often caps far lower.
 */

import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'

const MIB = 1024 * 1024
const args = Object.fromEntries(
  process.argv.slice(2).flatMap((arg, i, all) => {
    if (!arg.startsWith('--')) return []
    const key = arg.slice(2)
    const next = all[i + 1]
    return [[key, next && !next.startsWith('--') ? next : 'true']]
  })
)

const sizeMiB = Number(args.size ?? 256)
const streams = Number(args.streams ?? 16)
const size = sizeMiB * MIB

/** Deterministic payload without allocating the full buffer up front. */
function fill(buf, offset) {
  for (let i = 0; i < buf.length; i++) buf[i] = (offset + i) & 0xff
}

function parseRange(header, total) {
  if (!header?.startsWith('bytes=')) return { start: 0, end: total - 1 }
  const [a, b] = header.slice(6).split('-')
  const start = Number(a)
  const end = b === '' || b == null ? total - 1 : Number(b)
  return { start, end }
}

async function withServer(run) {
  const server = createServer((req, res) => {
    const { start, end } = parseRange(req.headers.range, size)
    const length = end - start + 1
    res.writeHead(206, {
      'Content-Length': String(length),
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Accept-Ranges': 'bytes',
      'Content-Type': 'application/octet-stream'
    })
    const chunk = Buffer.alloc(64 * 1024)
    let pos = start
    const write = () => {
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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await run(`http://127.0.0.1:${port}/file.bin`)
  } finally {
    server.close()
  }
}

async function fetchRange(url, start, end) {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } })
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`)
  const reader = res.body.getReader()
  let got = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    got += value.byteLength
  }
  return got
}

async function multiRange(url, n) {
  const part = Math.ceil(size / n)
  const ranges = Array.from({ length: n }, (_, i) => {
    const start = i * part
    if (start >= size) return null
    return [start, Math.min(size, start + part) - 1]
  }).filter(Boolean)
  const t0 = performance.now()
  const got = (await Promise.all(ranges.map(([a, b]) => fetchRange(url, a, b)))).reduce(
    (s, x) => s + x,
    0
  )
  const sec = (performance.now() - t0) / 1000
  return { got, sec, mibs: got / MIB / sec }
}

/** Minimal mirror of ConcurrencyController adaptive rules for the report. */
function simulateAdaptive() {
  const WARM = 8
  const GAIN = 0.05
  let streamsNow = WARM
  let speed = 80 * MIB
  let trialFrom = null
  let reference = 0
  const log = []
  for (let tick = 0; tick < 12; tick++) {
    // Synthetic: more streams help until 14, then hurt (TLS/scheduling noise).
    const capacity = streamsNow <= 14 ? 20 * MIB * streamsNow : 20 * MIB * 14 - (streamsNow - 14) * 5 * MIB
    speed = 0.7 * speed + 0.3 * Math.max(1, capacity * 0.85)
    if (trialFrom != null) {
      const keep = speed >= reference * (1 + GAIN)
      if (!keep && streamsNow > trialFrom) streamsNow = trialFrom
      trialFrom = null
      log.push({ tick, streams: streamsNow, mibs: speed / MIB, event: keep ? 'keep' : 'revert' })
      continue
    }
    if (streamsNow < WARM) {
      streamsNow = Math.min(32, streamsNow * 2)
      log.push({ tick, streams: streamsNow, mibs: speed / MIB, event: 'warm' })
    } else if (streamsNow < 32) {
      trialFrom = streamsNow
      reference = speed
      streamsNow += 1
      log.push({ tick, streams: streamsNow, mibs: speed / MIB, event: 'trial' })
    } else {
      log.push({ tick, streams: streamsNow, mibs: speed / MIB, event: 'cap' })
    }
  }
  return log
}

const loopback = await withServer((url) => multiRange(url, streams))
const adaptive = simulateAdaptive()
const peakSim = Math.max(...adaptive.map((row) => row.mibs))

const report = {
  when: new Date().toISOString(),
  host: process.platform,
  node: process.version,
  payloadMiB: sizeMiB,
  streams,
  loopback: {
    bytes: loopback.got,
    seconds: Number(loopback.sec.toFixed(3)),
    MBps: Number(loopback.mibs.toFixed(1)),
    hit200MBps: loopback.mibs >= 200
  },
  adaptiveSimPeakMBps: Number(peakSim.toFixed(1)),
  adaptiveTrace: adaptive,
  notes: [
    'Loopback measures local HTTP Range fan-out + CPU + memory copy — not CDN/WAN.',
    'Plexo Electron main-process path adds TLS (when https), IPC, and disk staging; expect lower than raw loopback.',
    'Adaptive concurrency keeps stream increases only when useful speed rises ≥5% (see concurrency.ts).'
  ]
}

console.log(JSON.stringify(report, null, 2))
if (!report.loopback.hit200MBps) {
  console.error(
    `\nLoopback peaked at ${report.loopback.MBps} MB/s (< 200). Cap is likely CPU/single-thread Node or diskless copy overhead on this machine.`
  )
  process.exitCode = 2
} else {
  console.error(`\nLoopback hit ${report.loopback.MBps} MB/s (≥ 200 MB/s target for local ceiling).`)
}
