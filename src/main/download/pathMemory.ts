import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { MAX_STREAMS_PER_NETWORK } from './plan'

// Cross-session hints for HTTP source × NIC combinations (Personal Bond PathMemory).
// Keys are hashes: no raw URL is stored. Used only to warm-start Auto concurrency.

export interface PathHint {
  /** Useful bytes/sec observed on a prior run. */
  rate: number
  /** Peak sustained useful bytes/sec. */
  sustained: number
  /** Stream count that worked best. */
  streams: number
  /** Optional gap / stall signal in ms (reserved for future timeout tuning). */
  gapMs: number
  /** ISO timestamp when saved. */
  at: string
}

const MAX_HINTS = 128
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const MIB = 1024 * 1024

/** Size bucket so a tiny file and a multi-GB one from the same host don't share a hint. */
export function sizeBucket(totalBytes: number): number {
  if (totalBytes <= 32 * MIB) return 0
  if (totalBytes <= 256 * MIB) return 1
  if (totalBytes <= 2048 * MIB) return 2
  return 3
}

/** Stable id: origin + sorted NIC keys + this NIC + size bucket. */
export function pathMemoryId(
  url: string,
  networkKeys: readonly string[],
  networkId: string,
  totalBytes: number
): string {
  let origin = url
  try {
    origin = new URL(url).origin
  } catch {
    // Keep the raw string if it isn't a URL.
  }
  const group = [...networkKeys].sort().join(',')
  const key = `${origin}|${group}|${networkId}|${sizeBucket(totalBytes)}`
  return createHash('sha256').update(key).digest('hex')
}

function valid(hint: PathHint | null | undefined, now = Date.now()): hint is PathHint {
  if (!hint) return false
  if (!(hint.rate > 0 && hint.rate < 1e12)) return false
  if (!(hint.sustained >= 0 && hint.sustained < 1e12)) return false
  if (!(hint.streams >= 1 && hint.streams <= MAX_STREAMS_PER_NETWORK)) return false
  if (!(hint.gapMs >= 0 && hint.gapMs <= 2000)) return false
  const at = Date.parse(hint.at)
  if (Number.isNaN(at) || at > now || now - at > MAX_AGE_MS) return false
  return true
}

export class PathMemory {
  private hints: Map<string, PathHint> | null = null

  constructor(private readonly file: string) {}

  read(id: string): PathHint | null {
    const hint = this.load().get(id) ?? null
    return valid(hint) ? hint : null
  }

  save(updates: ReadonlyMap<string, PathHint> | Iterable<readonly [string, PathHint]>): void {
    const data = this.load()
    let changed = false
    for (const [id, hint] of updates) {
      if (!valid(hint)) continue
      data.set(id, hint)
      changed = true
    }
    if (!changed) return
    const kept = [...data.entries()]
      .filter(([, hint]) => valid(hint))
      .sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at))
      .slice(0, MAX_HINTS)
    this.hints = new Map(kept)
    const pending = `${this.file}.${process.pid}.${Date.now()}.tmp`
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(pending, JSON.stringify(Object.fromEntries(this.hints)))
      renameSync(pending, this.file)
    } catch {
      // Best-effort cache; a failed write must not affect the download.
    } finally {
      try {
        if (existsSync(pending)) unlinkSync(pending)
      } catch {
        // ignore
      }
    }
  }

  private load(): Map<string, PathHint> {
    if (this.hints) return this.hints
    try {
      if (existsSync(this.file)) {
        const raw = readFileSync(this.file, 'utf8')
        if (raw.length < 256 * 1024) {
          const parsed = JSON.parse(raw) as Record<string, PathHint>
          this.hints = new Map(Object.entries(parsed).filter(([, hint]) => valid(hint)))
          return this.hints
        }
      }
    } catch {
      // Corrupt or unreadable: start empty.
    }
    this.hints = new Map()
    return this.hints
  }
}

let shared: PathMemory | null = null

/** Process-wide PathMemory for the given store file (usually userData/paths-v1.json). */
export function pathMemory(file: string): PathMemory {
  if (!shared || sharedFile !== file) {
    shared = new PathMemory(file)
    sharedFile = file
  }
  return shared
}

let sharedFile = ''

/** For tests: replace or clear the shared instance. */
export function resetPathMemory(instance: PathMemory | null = null): void {
  shared = instance
  sharedFile = ''
}
