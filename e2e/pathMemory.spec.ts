import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  PathMemory,
  pathMemoryId,
  sizeBucket,
  type PathHint
} from '../src/main/download/pathMemory'

test.describe('path memory', () => {
  let dir: string
  let file: string

  test.beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plexo-path-memory-'))
    file = join(dir, 'paths-v1.json')
  })

  test.afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('ids hash origin × NICs × size bucket without storing the URL', () => {
    const a = pathMemoryId('https://cdn.example/a.bin?token=1', ['eth0', 'wifi'], 'eth0', 100 << 20)
    const b = pathMemoryId('https://cdn.example/b.bin?token=2', ['wifi', 'eth0'], 'eth0', 100 << 20)
    expect(a).toBe(b)
    expect(a).toMatch(/^[a-f0-9]{64}$/)
    expect(sizeBucket(10 << 20)).toBe(0)
    expect(sizeBucket(100 << 20)).toBe(1)
  })

  test('saves and reads a hint; rejects stale or invalid ones', () => {
    const memory = new PathMemory(file)
    const id = pathMemoryId('https://cdn.example/file', ['nic'], 'nic', 600 << 20)
    const hint: PathHint = {
      rate: 80e6,
      sustained: 90e6,
      streams: 12,
      gapMs: 40,
      at: new Date().toISOString()
    }
    memory.save(new Map([[id, hint]]))
    expect(memory.read(id)).toEqual(hint)
    expect(JSON.parse(readFileSync(file, 'utf8'))[id].streams).toBe(12)

    const stale: PathHint = {
      ...hint,
      at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
    }
    memory.save([['old', stale]])
    expect(memory.read('old')).toBeNull()
  })
})
